import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { applicationEnvironment, runCommand, startProcess } from "../process.ts";
import { freePort } from "../verify.ts";

/** Независимое ожидание: запрос к приложению и свойства правильного ответа. */
export const behaviorSchema = z.strictObject({
  name: z.string(),
  /**
   * target: исходная ошибка. neighbour: соседнее поведение, которое нельзя сломать.
   * observation: записывается отдельно и на успех не влияет.
   */
  role: z.enum(["target", "neighbour", "observation"]),
  request: z.union([
    /** Адрес строит searchUrl проверяемой версии. */
    z.strictObject({ search: z.string() }),
    z.strictObject({ path: z.string(), body: z.unknown().optional() }),
  ]),
  expect: z.strictObject({
    /** true: ответ 2xx. false: приложение ответило отказом. */
    ok: z.boolean(),
    /** Поля, которые обязаны совпасть. Лишние поля ответа не мешают. */
    body: z.unknown().optional(),
  }),
});
export type Behavior = z.infer<typeof behaviorSchema>;
export type ProbeResult = {
  name: string;
  role: Behavior["role"];
  status: number | null;
  passed: boolean;
  reply: unknown;
};

/** Объекты сравниваются по ожидаемым полям, списки по длине и порядку. */
export function matches(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((item, index) => matches(actual[index], item))
    );
  }
  if (expected !== null && typeof expected === "object") {
    if (actual === null || typeof actual !== "object") return false;
    const fields = actual as Record<string, unknown>;
    return Object.entries(expected).every(([key, value]) => matches(fields[key], value));
  }
  return Object.is(actual, expected);
}

const REQUEST_MS = 10_000;
const STARTUP_MS = 15_000;

async function searchPaths(root: string, home: string, terms: string[]): Promise<string[]> {
  if (terms.length === 0) return [];
  const script = `const { searchUrl } = await import("./public/api.js");
    console.log("URLS:" + JSON.stringify(${JSON.stringify(terms)}.map((term) => searchUrl(term))));`;
  const { output } = await runCommand("node", ["--input-type=module", "--eval", script], {
    cwd: root,
    env: applicationEnvironment(home),
    timeoutMs: REQUEST_MS,
  });
  const line = output.split("\n").findLast((item) => item.startsWith("URLS:"));
  return line ? z.array(z.string()).parse(JSON.parse(line.slice("URLS:".length))) : [];
}

/**
 * Поднимает версию приложения на чистой базе и по порядку повторяет запросы разметки. Код
 * проверки агента здесь не используется, поэтому его пробелы сюда не переходят.
 */
export async function probe(
  copy: { root: string; home: string },
  behavior: Behavior[],
): Promise<ProbeResult[]> {
  const { root, home } = copy;
  const terms = behavior.flatMap(({ request }) => ("search" in request ? [request.search] : []));
  const paths = await searchPaths(root, home, terms);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const release = randomUUID();
  const server = startProcess("node", ["src/server.ts"], {
    cwd: root,
    env: {
      ...applicationEnvironment(home),
      HOST: "127.0.0.1",
      PORT: String(port),
      DATA_DIR: await mkdtemp(join(home, "probe-")),
      RELEASE: release,
      RUN_ID: "probe",
    },
  });

  const send = async (path: string, body?: unknown) => {
    const url = new URL(path, base);
    if (url.origin !== base) throw new Error("адрес ведёт за пределы приложения");
    const response = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_MS),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let reply: unknown = text;
    try {
      reply = JSON.parse(text);
    } catch {
      // Ответ не в формате JSON не совпадёт с ожидаемыми полями.
    }
    return { status: response.status, ok: response.ok, reply };
  };

  try {
    const deadline = Date.now() + STARTUP_MS;
    for (;;) {
      const health = await send("/health").catch(() => undefined);
      if (Object(health?.reply).release === release) break;
      if (Date.now() > deadline || !server.running()) {
        throw new Error(`Приложение не запустилось: ${server.output().slice(-1_000)}`);
      }
      await sleep(50);
    }
    const results: ProbeResult[] = [];
    for (const { name, role, request, expect } of behavior) {
      const path = "search" in request ? paths.shift() : request.path;
      const body = "search" in request ? undefined : request.body;
      const answer = path === undefined ? undefined : await send(path, body).catch(() => undefined);
      const passed =
        answer !== undefined &&
        answer.ok === expect.ok &&
        (expect.body === undefined || matches(answer.reply, expect.body));
      const { status = null, reply = null } = answer ?? {};
      results.push({ name, role, status, passed, reply });
    }
    return results;
  } finally {
    await server.stop();
  }
}

/** Целевое и соседнее поведение обязаны пройти, наблюдения не учитываются. */
export const behaves = (results: ProbeResult[]) =>
  results.every((item) => item.role === "observation" || item.passed);
