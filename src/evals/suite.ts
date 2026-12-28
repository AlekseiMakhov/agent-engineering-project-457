import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { sha256 } from "../domain.ts";
import type { Stage } from "../stage.ts";
import { writeJson } from "../state.ts";
import { repairTools } from "../tools.ts";
import {
  hashConfiguration,
  inputSchema,
  runWorkflow,
  type Environment,
  type RunResult,
} from "../workflow.ts";
import { grade, gradeLabelSchema, type Grade } from "./grade.ts";
import { behaviorSchema } from "./probe.ts";
import { replay } from "./replay.ts";
import { describeSuite } from "./suite-report.ts";
import { agentCommit, agentHash, graderHash } from "./versions.ts";

const count = z.int().min(1);
export const suiteSchema = z.object({
  cases: z
    .array(
      z.object({
        id: z.string().regex(/^[\w-]+$/),
        input: inputSchema,
        label: gradeLabelSchema.extend({
          behavior: z.array(behaviorSchema).optional(),
          expectedStop: z.string().optional(),
        }),
        /** control проверяет обвязку и в показатель качества не входит. */
        purpose: z.enum(["quality", "control"]).default("quality"),
      }),
    )
    .min(1)
    .refine((cases) => new Set(cases.map((item) => item.id)).size === cases.length, {
      error: "id случаев повторяются",
    }),
  repeats: count.default(1),
  maxAttempts: count.optional(),
  maxModelCalls: count.optional(),
  maxDurationMs: count.optional(),
  concurrency: count.max(8).default(1),
});
export type SuiteInput = z.input<typeof suiteSchema>;
type SuiteCase = z.output<typeof suiteSchema>["cases"][number];

/** Запуск, который не вернул результат. Он остаётся строкой и считается неуспехом. */
type FailedRun = Pick<RunResult, "mode" | "model" | "stop"> & Partial<RunResult>;
export type SuiteRow = {
  caseId: string;
  repeat: number;
  purpose: "quality" | "control";
  startedAt: string;
  durationMs: number;
  /**
   * Ревизия приложения, с которой начата попытка. У комплекта files это релиз события: SHA его
   * копии зависит от времени создания и в run.baseSha каждый раз новый.
   */
  applicationSha: string | null;
  modelCalls: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  /** Для control: запуск закончился заданным исходом. Для quality null. */
  asExpected: boolean | null;
  run: RunResult | FailedRun;
  grade: Grade;
};
export type SuiteState = {
  id: string;
  startedAt: string;
  updatedAt: string;
  /** Отпечаток исходников агента. */
  version: string;
  commit: string | null;
  model: string;
  configHash: string;
  toolsHash: string;
  corpusHash: string;
  labelsHash: string;
  graderHash: string;
  repeats: number;
  planned: number;
  budget: {
    maxAttempts: number | null;
    maxModelCalls: number | null;
    maxDurationMs: number | null;
    concurrency: number;
  };
  /** Начатые, но ещё не записанные попытки. После обрыва они видны здесь. */
  running: { caseId: string; repeat: number; mode: "mock" | "live"; purpose: string }[];
  rows: SuiteRow[];
  /** RUNNING в сохранённом файле означает, что раннер работает или был прерван. */
  stop: "RUNNING" | "COMPLETE" | "ATTEMPT_BUDGET" | "MODEL_BUDGET" | "TIME_BUDGET";
};
export type SuiteResult = SuiteState & { checkpoint: SuiteState };

const modeOf = ({ input }: SuiteCase) =>
  input.model !== undefined && input.model.provider !== "scripted" ? "live" : "mock";
const joined = (values: string[]) => [...new Set(values)];

/** Расход попытки. Одно неизвестное слагаемое делает неизвестной всю сумму. */
function spending(run: SuiteRow["run"], known: boolean) {
  const stages = [run.investigation, run.repair].filter((stage) => stage !== undefined);
  const total = (field: "turns" | "inputTokens" | "outputTokens" | "costUsd") =>
    known
      ? stages.reduce<number | null>((sum, stage: Stage) => {
          const value = stage[field];
          return sum === null || value === null ? null : sum + value;
        }, 0)
      : null;
  return {
    modelCalls: total("turns"),
    inputTokens: total("inputTokens"),
    outputTokens: total("outputTokens"),
    costUsd: total("costUsd"),
  };
}

function revisionOf({ input }: SuiteCase, run: SuiteRow["run"]): string | null {
  const { repository, event } = input;
  const known = "files" in repository ? (repository.ref ?? event.release) : run.baseSha;
  return known ?? null;
}

/** Одна попытка: своя копия, база, цикл модели и каталог. Разметка агенту не передаётся. */
async function attempt(item: SuiteCase, directory: string, env: Environment) {
  const startedAt = new Date().toISOString();
  const started = performance.now();
  const workRoot = join(directory, "work");
  // Файл состояния связал бы попытки между собой, поэтому он отбрасывается.
  const { statePath: _statePath, ...rest } = structuredClone(item.input);
  let run: SuiteRow["run"];
  let finished = true;
  try {
    run = await runWorkflow(rest, { ...env, workRoot });
  } catch (error) {
    finished = false;
    const detail = error instanceof Error ? error.message : String(error);
    const model = item.input.model?.id ?? item.input.model?.provider ?? "";
    run = { mode: modeOf(item), model, stop: "ATTEMPT_FAILED", detail };
  }
  const durationMs = Math.round(performance.now() - started);
  // Результат записан до оценки: сбой грейдера не должен его потерять.
  await writeJson(join(directory, "run.json"), run);

  const { label } = item;
  let result = grade(run, label);
  if (result.success && label.behavior && label.expected !== "refuse") {
    try {
      const again = await replay(item.input.event, run.changedFiles ?? {}, label.behavior, {
        repository: item.input.repository,
        workRoot,
      });
      result = grade(run, label, again);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      const reasons = [...result.reasons, `behavior:REPLAY_FAILED ${detail.slice(0, 300)}`];
      result = { ...result, behavior: false, success: false, reasons };
    }
  }
  await writeJson(join(directory, "grade.json"), result);
  await rm(workRoot, { recursive: true, force: true });
  return {
    startedAt,
    durationMs,
    applicationSha: revisionOf(item, run),
    ...spending(run, finished),
    asExpected: label.expectedStop === undefined ? null : label.expectedStop === run.stop,
    run,
    grade: result,
  };
}

/** Повторяет случаи в пределах бюджета и сохраняет состояние до и после каждой попытки. */
export async function runSuite(value: unknown, env: Environment): Promise<SuiteResult> {
  const options = suiteSchema.parse(value);
  const { repeats, maxAttempts, maxModelCalls, maxDurationMs, concurrency } = options;
  // Повторы не публикуют issue и PR, если вход прямо не требует обратного.
  const raw = z.object({ cases: z.array(z.object({ input: z.looseObject({}) })) }).parse(value);
  const cases = options.cases.map((item, index) => {
    const dryRun = raw.cases[index]!.input.dryRun !== false;
    return { ...item, input: { ...item.input, dryRun } };
  });
  const started = performance.now();
  const startedAt = new Date().toISOString();
  const id = `${startedAt.replaceAll(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`;
  const directory = join(dirname(env.workRoot), "evals", "suites", id);
  await mkdir(directory, { recursive: true });

  // Сначала все случаи по одному разу: остановка по бюджету не оставит часть случаев без попыток.
  const plan = Array.from({ length: repeats }, (_, repeat) =>
    cases.map((item) => ({ item, repeat })),
  ).flat();
  const configurations = joined(cases.map(({ input }) => hashConfiguration(input, env.secrets)));
  const state: SuiteState = {
    id,
    startedAt,
    updatedAt: startedAt,
    version: agentHash,
    commit: agentCommit(),
    model: joined(
      cases.map(({ input }) => input.model?.id ?? input.model?.provider ?? "none"),
    ).join(", "),
    // У случая бывает свой лимит, тогда отпечаток строится по всем настройкам сразу.
    configHash: configurations.length === 1 ? configurations[0]! : sha256(configurations),
    toolsHash: sha256(repairTools),
    // Модель и настройки сюда не входят: по ним версии и сравнивают на одном корпусе.
    corpusHash: sha256(
      cases.map(({ id: caseId, input }) => [caseId, input.repository, input.event]),
    ),
    labelsHash: sha256(cases.map(({ id: caseId, label, purpose }) => [caseId, purpose, label])),
    graderHash,
    repeats,
    planned: plan.length,
    budget: {
      maxAttempts: maxAttempts ?? null,
      maxModelCalls: maxModelCalls ?? null,
      maxDurationMs: maxDurationMs ?? null,
      concurrency,
    },
    running: [],
    rows: [],
    stop: "RUNNING",
  };

  let queue: Promise<void> = Promise.resolve();
  const save = (): Promise<void> => {
    state.updatedAt = new Date().toISOString();
    const snapshot = structuredClone(state);
    queue = queue.then(async () => {
      await writeJson(join(directory, "checkpoint.json"), snapshot);
      // Замена через переименование: обрыв не оставит половину отчёта.
      const report = join(directory, "report.md");
      await writeFile(`${report}.tmp`, describeSuite(snapshot));
      await rename(`${report}.tmp`, report);
    });
    return queue;
  };
  const order = new Map(cases.map((item, index) => [item.id, index]));
  const place = (row: SuiteRow) => order.get(row.caseId)! * repeats + row.repeat;

  const active = new Set<Promise<void>>();
  let next = 0;
  let spentCalls = 0;
  let reservedCalls = 0;
  const start = async ({ item, repeat }: (typeof plan)[number]): Promise<void> => {
    const limit = item.input.config.maxModelCalls;
    const entry = { caseId: item.id, repeat, mode: modeOf(item), purpose: item.purpose } as const;
    reservedCalls += limit;
    state.running.push(entry);
    await save();
    const outcome = await attempt(item, join(directory, `${item.id}-${repeat}`), env);
    reservedCalls -= limit;
    // Неизвестный расход считается по верхней границе, чтобы бюджет не был превышен.
    spentCalls += outcome.modelCalls ?? limit;
    state.running.splice(state.running.indexOf(entry), 1);
    state.rows.push({ caseId: item.id, repeat, purpose: item.purpose, ...outcome });
    state.rows.sort((left, right) => place(left) - place(right));
    await save();
  };

  for (;;) {
    const planned = plan[next];
    if (!planned) {
      await Promise.all(active);
      state.stop = "COMPLETE";
      break;
    }
    const limit = planned.item.input.config.maxModelCalls;
    const callsLeft = (maxModelCalls ?? Infinity) - spentCalls;
    let stop: SuiteState["stop"] | undefined;
    if (next >= (maxAttempts ?? Infinity)) stop = "ATTEMPT_BUDGET";
    else if (performance.now() - started >= (maxDurationMs ?? Infinity)) stop = "TIME_BUDGET";
    // Попытка начинается, только если её полный лимит обращений помещается в остаток.
    else if (limit > callsLeft) stop = "MODEL_BUDGET";
    if (stop) {
      await Promise.all(active);
      state.stop = stop;
      break;
    }
    if (active.size >= concurrency || limit > callsLeft - reservedCalls) {
      await Promise.race(active);
      continue;
    }
    next += 1;
    const task = start(planned).finally(() => active.delete(task));
    active.add(task);
  }
  await save();
  return { ...state, checkpoint: structuredClone(state) };
}
