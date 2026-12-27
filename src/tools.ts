import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { APPLICATION_DIRECTORIES, isReadable, isWritable, READABLE_FILES } from "./access.ts";
import type { Application } from "./application.ts";
import { CodeError, sha256, type Evidence, type SdkEvent } from "./domain.ts";

export type ToolResult =
  | { ok: true; data: unknown; evidence?: Evidence[] }
  | { ok: false; error: string; truncated?: true };

const MAX_LINES = 80;
const MAX_FILE_BYTES = 128_000;
export type ToolDefinition = {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, { type: string | string[] }>;
    required: string[];
    additionalProperties: false;
  };
};

/** Описания инструментов, которые видит модель. От них считается `toolsHash`. */
export const investigationTools: ToolDefinition[] = [
  {
    name: "read_event",
    description: "Возвращает событие ошибки, выбранное для расследования, и его свидетельство.",
    parameters: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "list_files",
    description: "Возвращает пути всех файлов приложения, доступных для чтения через read_file.",
    parameters: {
      type: "object",
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: "read_file",
    description:
      `Читает строки файла приложения и возвращает свидетельство. Доступны каталоги ${APPLICATION_DIRECTORIES.join(", ")} ` +
      `и файлы ${READABLE_FILES.join(", ")}. Путь указывается от корня приложения, например src/server.ts. ` +
      `Границы from и to входят в диапазон, не больше ${MAX_LINES} строк за вызов. При null читаются строки 1-${MAX_LINES}.`,
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        from: { type: ["integer", "null"] },
        to: { type: ["integer", "null"] },
      },
      required: ["path", "from", "to"],
      additionalProperties: false,
    },
  },
];

/** При исправлении к чтению добавляются запись и проверки. */
export const repairTools: ToolDefinition[] = [
  ...investigationTools,
  {
    name: "write_file",
    description:
      `Записывает файл целиком в каталог ${APPLICATION_DIRECTORIES.join(", ")}. Каталоги создаются сами. ` +
      `Нельзя менять src/telemetry.ts и тесты, которые уже есть в приложении. Новые тесты создаются в tests/.`,
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "run_checks",
    description:
      "Форматирует изменённые файлы, запускает все тесты приложения, а если они прошли, проверку типов и линтер. " +
      "Возвращает passed и вывод до первой неудачи.",
    parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
  },
  {
    name: "verify_app",
    description:
      "Поднимает приложение из рабочей копии на пустой базе и независимо от тестов повторяет действие пользователя " +
      "и контрольные функции. Возвращает результат каждого запроса и причины неудач в failures.",
    parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
  },
];

const writeFileArguments = z.object({ path: z.string(), content: z.string() });
const readFileArguments = z.object({
  path: z.string(),
  from: z.int().min(1).nullish(),
  to: z.int().min(1).nullish(),
});

const failure = (error: string): ToolResult => ({ ok: false, error });

type Options = {
  root: string;
  event: SdkEvent;
  outputBytes: number;
  /** Без этого раздела доступно только чтение. */
  repair?: { application: Application; baseTests: ReadonlySet<string>; baseSha: string };
};

/** Инструменты одного этапа: работают только с выбранным событием и рабочей копией. */
export class Toolbox {
  readonly #root: string;
  readonly #event: SdkEvent;
  readonly #outputBytes: number;
  readonly #repair: Options["repair"];
  readonly definitions: ToolDefinition[];

  constructor(options: Options) {
    this.#root = realpathSync(options.root);
    this.#event = options.event;
    this.#outputBytes = options.outputBytes;
    this.#repair = options.repair;
    this.definitions = options.repair ? repairTools : investigationTools;
  }

  async call(name: string, args: unknown, signal?: AbortSignal): Promise<ToolResult> {
    const result = await this.#dispatch(name, args, signal);
    if (Buffer.byteLength(JSON.stringify(result)) > this.#outputBytes) {
      return { ok: false, error: "OUTPUT_LIMIT: request a narrower range", truncated: true };
    }
    return result;
  }

  async #dispatch(name: string, args: unknown, signal?: AbortSignal): Promise<ToolResult> {
    if (name === "read_event") return this.#readEvent();
    if (name === "list_files") return this.#listFiles();
    if (name === "read_file") return this.#readFile(args);
    if (this.#repair && name === "write_file") return this.#writeFile(args, this.#repair.baseTests);
    if (this.#repair && name === "run_checks") {
      const { application } = this.#repair;
      return this.#runApplication(async () => ({ data: await application.runChecks(signal) }));
    }
    if (this.#repair && name === "verify_app") {
      const { application, baseSha } = this.#repair;
      return this.#runApplication(async () => {
        const data = await application.verify(this.#event.tags.route, baseSha, signal);
        const id = `verification:${data.runId}`;
        return { data, evidence: [{ id, kind: "verification", value: data }] };
      });
    }
    return failure("TOOL_DENIED");
  }

  #writeFile(args: unknown, baseTests: ReadonlySet<string>): ToolResult {
    const parsed = writeFileArguments.safeParse(args);
    if (!parsed.success) return failure("INVALID_ARGUMENTS");
    const { path, content } = parsed.data;
    if (!isWritable(path, baseTests)) return failure("PATH_DENIED");
    if (Buffer.byteLength(content) > MAX_FILE_BYTES) return failure("FILE_LIMIT");

    // Каждый существующий отрезок пути должен быть обычным каталогом, а не ссылкой наружу.
    const parts = path.split("/");
    for (let depth = 1; depth <= parts.length; depth += 1) {
      const target = join(this.#root, ...parts.slice(0, depth));
      const info = lstatSync(target, { throwIfNoEntry: false });
      const expected = depth === parts.length ? info?.isFile() : info?.isDirectory();
      if (info && !expected) return failure("PATH_DENIED");
    }
    const target = join(this.#root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
    return { ok: true, data: { written: path } };
  }

  async #runApplication(
    action: () => Promise<{ data: unknown; evidence?: Evidence[] }>,
  ): Promise<ToolResult> {
    try {
      return { ok: true, ...(await action()) };
    } catch (error) {
      if (error instanceof CodeError) return failure(error.code);
      throw error;
    }
  }

  #readEvent(): ToolResult {
    const id = `event:${this.#event.event_id}`;
    return {
      ok: true,
      data: this.#event,
      evidence: [{ id, kind: "event", value: this.#event }],
    };
  }

  #listFiles(): ToolResult {
    const paths = READABLE_FILES.filter((path) =>
      lstatSync(join(this.#root, path), { throwIfNoEntry: false })?.isFile(),
    );
    const visit = (directory: string) => {
      const info = lstatSync(join(this.#root, directory), { throwIfNoEntry: false });
      if (!info?.isDirectory()) return;
      for (const entry of readdirSync(join(this.#root, directory), { withFileTypes: true })) {
        const path = `${directory}/${entry.name}`;
        // Ссылка здесь не каталог и не файл, поэтому обход за неё не выходит.
        if (!isReadable(path)) continue;
        if (entry.isDirectory()) visit(path);
        else if (entry.isFile()) paths.push(path);
      }
    };
    for (const directory of APPLICATION_DIRECTORIES) visit(directory);
    return { ok: true, data: paths.toSorted() };
  }

  #readFile(args: unknown): ToolResult {
    const parsed = readFileArguments.safeParse(args);
    if (!parsed.success) return failure("INVALID_ARGUMENTS");
    const { path } = parsed.data;
    const from = parsed.data.from ?? 1;
    const to = parsed.data.to ?? from + MAX_LINES - 1;
    if (!isReadable(path)) return failure("PATH_DENIED");
    if (to < from) return failure("INVALID_ARGUMENTS");
    if (to - from >= MAX_LINES) return failure("LINE_LIMIT");

    const target = join(this.#root, path);
    const info = lstatSync(target, { throwIfNoEntry: false });
    if (!info) return failure("FILE_NOT_FOUND");
    // Совпадение с realpath исключает символические ссылки на любом уровне пути.
    if (!info.isFile() || realpathSync(target) !== target) return failure("PATH_DENIED");
    if (info.size > MAX_FILE_BYTES) return failure("FILE_LIMIT");

    const content = readFileSync(target, "utf8");
    const data = { path, from, lines: content.split("\n").slice(from - 1, to) };
    const id = `source:${path}:${from}-${to}:${sha256(content).slice(0, 12)}`;
    return { ok: true, data, evidence: [{ id, kind: "source", value: data }] };
  }
}
