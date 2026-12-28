import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { z } from "zod";
import { exitOnSignals } from "../process.ts";
import { takeSecrets } from "../secrets.ts";
import { applicationIsBuilt, loadCases, loadLabels, runInput } from "./corpus.ts";
import { summarize } from "./suite-report.ts";
import { runSuite } from "./suite.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    input: { type: "string", default: "var/run-input.json" },
    repeats: { type: "string", default: "1" },
    "max-attempts": { type: "string" },
    "max-model-calls": { type: "string" },
    "max-minutes": { type: "string" },
    concurrency: { type: "string", default: "3" },
    /** Только quality, для сравнения версий. */
    quality: { type: "boolean", default: false },
    /** Отложенная часть: один раз, на уже выбранной версии. */
    final: { type: "boolean", default: false },
  },
});
const SPLIT = values.final ? "holdout" : "dev";
const number = (value: string | undefined) => (value === undefined ? undefined : Number(value));

exitOnSignals();
try {
  if (!applicationIsBuilt()) throw new Error("Сначала соберите версии приложения: make corpus");
  const { model, config } = z
    .object({ model: z.unknown(), config: z.looseObject({}).optional() })
    .parse(JSON.parse(await readFile(values.input, "utf8")));
  const all = loadCases(SPLIT);
  const unknown = positionals.filter((id) => !all.some((item) => item.id === id));
  if (unknown.length > 0) throw new Error(`Нет случаев в ${SPLIT}: ${unknown.join(", ")}`);
  const labels = new Map(loadLabels(SPLIT).map((label) => [label.id, label]));
  const cases = all
    .filter((item) => positionals.length === 0 || positionals.includes(item.id))
    .filter((item) => !values.quality || item.purpose === "quality")
    .map((item) => {
      const { expected, requiredEventId, requiredPaths, behavior, expectedStop } = labels.get(
        item.id,
      )!;
      return {
        id: item.id,
        purpose: item.purpose,
        input: runInput(item, { model, ...(config ? { config } : {}) }),
        label: { expected, requiredEventId, requiredPaths, behavior, expectedStop },
      };
    });
  const minutes = number(values["max-minutes"]);
  const result = await runSuite(
    {
      cases,
      repeats: number(values.repeats),
      maxAttempts: number(values["max-attempts"]),
      maxModelCalls: number(values["max-model-calls"]),
      maxDurationMs: minutes === undefined ? undefined : Math.round(minutes * 60_000),
      concurrency: number(values.concurrency),
    },
    { secrets: takeSecrets(), workRoot: "var/work" },
  );
  for (const row of result.rows) {
    const verdict = (row.asExpected ?? row.grade.success) ? "да" : "нет";
    console.log(`${row.caseId} #${row.repeat}  ${row.run.mode}  ${row.run.stop}  ${verdict}`);
  }
  const total = summarize(result);
  console.log(`Итог: ${result.stop}, успешно ${total.successes} из ${total.attempts}`);
  console.log(`Отчёт: var/evals/suites/${result.id}/report.md`);
} catch (error) {
  if (error instanceof z.ZodError) console.error(z.prettifyError(error));
  else console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
