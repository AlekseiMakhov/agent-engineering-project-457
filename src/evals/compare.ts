import { z } from "zod";
import { CodeError } from "../domain.ts";

const spent = z.number().nullish().default(null);
const rowSchema = z.object({
  caseId: z.string(),
  repeat: z.int().min(0),
  purpose: z.enum(["quality", "control"]).default("quality"),
  durationMs: spent,
  applicationSha: z.string().nullish().default(null),
  modelCalls: spent,
  inputTokens: spent,
  outputTokens: spent,
  costUsd: spent,
  run: z.object({ mode: z.enum(["mock", "live"]), stop: z.string(), durationMs: spent }),
  grade: z.object({
    success: z.boolean(),
    observations: z.array(z.object({ name: z.string(), passed: z.boolean() })).default([]),
  }),
});
export const comparedSchema = z.object({
  id: z.string().optional(),
  version: z.string().optional(),
  commit: z.string().nullish(),
  model: z.string().optional(),
  configHash: z.string().optional(),
  toolsHash: z.string().optional(),
  corpusHash: z.string().min(1),
  labelsHash: z.string().min(1),
  graderHash: z.string().min(1),
  budget: z.object({ concurrency: z.number().optional() }).optional(),
  running: z.array(z.unknown()).default([]),
  rows: z.array(rowSchema).min(1),
});
export const compareSchema = z.object({ left: comparedSchema, right: comparedSchema });
type Suite = z.output<typeof comparedSchema>;
type Row = z.output<typeof rowSchema>;

const SEED = 20_261_228;
const SAMPLES = 10_000;

/** Небольшой воспроизводимый генератор (mulberry32): одинаковый seed даёт тот же интервал. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d_2b_79_f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 2 ** 32;
  };
}

// Попытка не дошла до вывода: исчерпан лимит, отказала модель или среда.
const UNFINISHED =
  /_BUDGET$|^(MODEL_ERROR|EMPTY_MODEL_REPLY|ATTEMPT_FAILED|APPLICATION_SETUP_FAILED)$/;
const keyOf = (row: Row) => `${row.caseId}#${row.repeat}`;

function index({ rows, running }: Suite, side: string): Map<string, Row> {
  if (running.length > 0) throw new CodeError("UNFINISHED_SUITE", side);
  const result = new Map<string, Row>();
  for (const row of rows) {
    const key = keyOf(row);
    if (result.has(key)) throw new CodeError("DUPLICATE_PAIR", `${side}: ${key}`);
    result.set(key, row);
  }
  return result;
}

const sum = (values: (number | null)[]) =>
  values.reduce<number | null>(
    (total, value) => (total === null || value === null ? null : total + value),
    0,
  );

function describeSide(rows: Row[]) {
  return {
    successes: rows.filter((row) => row.grade.success).length,
    unfinished: rows.filter((row) => UNFINISHED.test(row.run.stop)).length,
    durationMs: sum(rows.map((row) => row.durationMs ?? row.run.durationMs)),
    modelCalls: sum(rows.map((row) => row.modelCalls)),
    inputTokens: sum(rows.map((row) => row.inputTokens)),
    outputTokens: sum(rows.map((row) => row.outputTokens)),
    costUsd: sum(rows.map((row) => row.costUsd)),
  };
}

const sideOf = (row: Row) => ({
  success: row.grade.success,
  stop: row.run.stop,
  durationMs: row.durationMs ?? row.run.durationMs,
  modelCalls: row.modelCalls,
  inputTokens: row.inputTokens,
  outputTokens: row.outputTokens,
  costUsd: row.costUsd,
  observations: row.grade.observations,
});

/** Парное сравнение двух полных отчётов раннера. Победа означает успех только у правого. */
export function compare(left: Suite, right: Suite) {
  // Другой корпус, разметка или грейдер меняют смысл чисел, такое сравнение недопустимо.
  if (left.corpusHash !== right.corpusHash) throw new CodeError("CORPUS_MISMATCH");
  if (left.labelsHash !== right.labelsHash) throw new CodeError("LABELS_MISMATCH");
  if (left.graderHash !== right.graderHash) throw new CodeError("GRADER_MISMATCH");
  const base = index(left, "left");
  const candidate = index(right, "right");
  const missing = [
    ...[...base.keys()].filter((key) => !candidate.has(key)),
    ...[...candidate.keys()].filter((key) => !base.has(key)),
  ];
  if (missing.length > 0) throw new CodeError("PAIR_MISSING", missing.join(", "));

  const matched = [...base].map(([key, row]) => ({ left: row, right: candidate.get(key)! }));
  const measured = matched.filter(({ left: one, right: other }) => {
    if (one.applicationSha && other.applicationSha && one.applicationSha !== other.applicationSha) {
      throw new CodeError("APPLICATION_MISMATCH", keyOf(one));
    }
    const live = one.run.mode === "live" && other.run.mode === "live";
    return live && one.purpose === "quality" && other.purpose === "quality";
  });
  // Подставная модель не является качеством, сравнивать в таком отчёте нечего.
  if (measured.length === 0) throw new CodeError("NO_LIVE_PAIRS");

  const pairs = measured.map(({ left: one, right: other }) => {
    const gain = Number(other.grade.success) - Number(one.grade.success);
    return {
      caseId: one.caseId,
      repeat: one.repeat,
      outcome: gain > 0 ? "win" : gain < 0 ? "regression" : "tie",
      left: sideOf(one),
      right: sideOf(other),
    };
  });
  const gains = new Map<string, number[]>();
  for (const { caseId, outcome } of pairs) {
    const gain = outcome === "win" ? 1 : outcome === "regression" ? -1 : 0;
    gains.set(caseId, [...(gains.get(caseId) ?? []), gain]);
  }
  // Повторы одного случая зависимы, поэтому выбирается случай целиком со всеми повторами.
  const clusters = [...gains.values()];
  const next = random(SEED);
  const deltas = Array.from({ length: SAMPLES }, () => {
    const sample = clusters.flatMap(() => clusters[Math.floor(next() * clusters.length)]!);
    return sample.reduce((total, gain) => total + gain, 0) / sample.length;
  }).toSorted((one, other) => one - other);
  const quantile = (share: number) => deltas[Math.round(share * (SAMPLES - 1))]!;

  const wins = pairs.filter((pair) => pair.outcome === "win").length;
  const regressions = pairs.filter((pair) => pair.outcome === "regression").length;
  const versionOf = ({ id, version, commit, model, configHash, toolsHash, budget }: Suite) => ({
    id,
    version,
    commit,
    model,
    configHash,
    toolsHash,
    concurrency: budget?.concurrency,
  });
  return {
    count: pairs.length,
    cases: clusters.length,
    wins,
    regressions,
    delta: (wins - regressions) / pairs.length,
    interval95: [quantile(0.025), quantile(0.975)] as [number, number],
    seed: SEED,
    /** Подставные и контрольные пары, не вошедшие в сравнение. */
    excluded: matched.length - pairs.length,
    corpusHash: left.corpusHash,
    labelsHash: left.labelsHash,
    graderHash: left.graderHash,
    left: { ...versionOf(left), ...describeSide(measured.map((pair) => pair.left)) },
    right: { ...versionOf(right), ...describeSide(measured.map((pair) => pair.right)) },
    pairs,
  };
}
export type Comparison = ReturnType<typeof compare>;
