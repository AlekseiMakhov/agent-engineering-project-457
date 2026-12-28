import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { TraceEntry } from "../stage.ts";
import { compare, comparedSchema } from "./compare.ts";
import { describeSuite } from "./suite-report.ts";
import type { SuiteRow, SuiteState } from "./suite.ts";

/** Полные результаты экспериментов хранятся в репозитории сжатыми, вместе с траекториями. */
const ROOT = "evals/experiments";

export async function saveSuite(directory: string, name: string): Promise<void> {
  const text = await readFile(join(directory, "checkpoint.json"));
  const state = JSON.parse(text.toString("utf8")) as SuiteState;
  if (state.stop === "RUNNING") throw new Error(`${directory}: раннер не закончил работу`);
  await mkdir(join(ROOT, name), { recursive: true });
  await writeFile(join(ROOT, name, "checkpoint.json.gz"), gzipSync(text, { level: 9 }));
  await writeFile(join(ROOT, name, "report.md"), describeSuite(state));
}

export async function loadSuite(name: string): Promise<SuiteState> {
  const packed = await readFile(join(ROOT, name, "checkpoint.json.gz"));
  return JSON.parse(gunzipSync(packed).toString("utf8")) as SuiteState;
}

type Range = { path: string; from: number; to: number };
function rangesOf(trace: TraceEntry[]): Range[] {
  return trace.flatMap(({ name, args, result }) => {
    if (name !== "read_file" || !result.ok) return [];
    const { path, from, to } = args as { path: string; from?: number | null; to?: number | null };
    return [{ path, from: from ?? 1, to: to ?? 80 }];
  });
}

/** Чтения при исправлении и сколько из них повторяют прочитанное при расследовании. */
export function countReads(rows: Pick<SuiteRow, "run">[]): { total: number; repeated: number } {
  let total = 0;
  let repeated = 0;
  for (const { run } of rows) {
    const known = rangesOf(run.investigation?.trace ?? []);
    for (const range of rangesOf(run.repair?.trace ?? [])) {
      total += 1;
      const covered = known.some(
        (item) => item.path === range.path && item.from <= range.from && item.to >= range.to,
      );
      if (covered) repeated += 1;
    }
  }
  return { total, repeated };
}

/** Сколько раз соседнее поведение, отмеченное наблюдением, осталось прежним. */
export function countKept(rows: Pick<SuiteRow, "grade">[]): { total: number; kept: number } {
  const seen = rows.flatMap((row) => row.grade.observations);
  return { total: seen.length, kept: seen.filter((item) => item.passed).length };
}

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  try {
    if (command === "save" && args.length === 2) {
      await saveSuite(args[0]!, args[1]!);
    } else if (command === "compare" && args.length === 2) {
      const [left, right] = await Promise.all(args.map(loadSuite));
      const result = compare(comparedSchema.parse(left), comparedSchema.parse(right));
      const extra = [left!, right!].map(({ rows }) => ({
        reads: countReads(rows),
        observations: countKept(rows),
      }));
      const { pairs, ...summary } = result;
      const path = join(ROOT, `${args[0]}-vs-${args[1]}.json`);
      const text = JSON.stringify({ ...summary, metrics: extra, pairs }, null, 2);
      await writeFile(path, `${text}\n`);
      console.log(JSON.stringify({ ...summary, metrics: extra }, null, 2));
    } else {
      throw new Error("Команды: save КАТАЛОГ ИМЯ, compare БАЗА КАНДИДАТ");
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
