import { readFile } from "node:fs/promises";
import { z } from "zod";
import { exitOnSignals } from "../process.ts";
import { takeSecrets } from "../secrets.ts";
import { writeJson } from "../state.ts";
import { runWorkflow } from "../workflow.ts";
import { applicationIsBuilt, loadCases, loadLabels, runInput, type Split } from "./corpus.ts";
import { pool } from "./pool.ts";

/** Одна попытка на каждый указанный случай из части dev. Отложенная часть здесь закрыта. */
const SPLIT: Split = "dev";

exitOnSignals();
const [inputPath = "", ...ids] = process.argv.slice(2);
if (!applicationIsBuilt()) throw new Error("Сначала соберите версии приложения: make corpus");
const { model } = z
  .object({ model: z.unknown() })
  .parse(JSON.parse(await readFile(inputPath, "utf8")));
const cases = loadCases(SPLIT).filter((item) => ids.includes(item.id));
const unknown = ids.filter((id) => !cases.some((item) => item.id === id));
if (ids.length === 0 || unknown.length > 0) {
  throw new Error(`Нет таких случаев в ${SPLIT}: ${unknown.join(", ") || "укажите CASE"}`);
}
const labels = new Map(loadLabels(SPLIT).map((label) => [label.id, label]));
const environment = { secrets: takeSecrets(), workRoot: "var/work" };
await pool(cases, 3, async (item) => {
  const result = await runWorkflow(runInput(item, { model }), environment);
  await writeJson(`var/evals/attempts/${item.id}.json`, result);
  const { expectedStop } = labels.get(item.id)!;
  const matched = expectedStop === undefined || expectedStop === result.stop;
  const note = expectedStop ? `ожидалось ${expectedStop}` : "оценку ставит грейдер";
  console.log(`${item.id}  ${result.mode}  ${result.stop}  (${note})  ${result.durationMs} мс`);
  if (!matched) process.exitCode = 1;
});
