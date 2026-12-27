import { execFile } from "node:child_process";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { Application } from "../application.ts";
import { exitOnSignals } from "../process.ts";
import { createWorkspace } from "../repository.ts";
import {
  APPLICATION,
  applicationIsBuilt,
  findEvent,
  LABELS,
  loadCases,
  loadLabels,
  SPLITS,
  type CorpusCase,
  type Label,
} from "./corpus.ts";
import { pool } from "./pool.ts";
import { behaves, probe, type ProbeResult } from "./probe.ts";

const run = promisify(execFile);

/**
 * Проверяет сам корпус без модели: ошибка воспроизводится на исходной версии, а запросы
 * разметки принимают допустимые патчи и отклоняют плохие.
 */
async function checkCase(item: CorpusCase, label: Label): Promise<string[]> {
  const problems: string[] = [];
  const expect = (condition: boolean, text: string) => {
    if (!condition) problems.push(`${item.id}: ${text}`);
  };
  const event = findEvent(item);
  const source = { url: APPLICATION, ref: event.release };
  const workspace = await createWorkspace(source, event, "var/work");
  try {
    const application = new Application(workspace);
    const { route } = event.tags;
    const failed = (results: ProbeResult[]) =>
      results.filter((result) => !result.passed && result.role !== "observation");
    const names = (results: ProbeResult[]) => failed(results).map((result) => result.name);

    const checks = await application.runChecks();
    expect(checks.passed, `исходные тесты или линтер не проходят\n${checks.output.slice(-600)}`);
    const baseline = await application.verify(route, workspace.baseSha);
    expect(baseline.controlsPassed, "контрольные запросы не проходят на исходной версии");
    expect(baseline.successes === 0, "ошибка не воспроизводится на исходной версии");
    const before = await probe(workspace, label.behavior);
    const targets = before.filter((result) => result.role === "target");
    expect(
      targets.every((result) => !result.passed),
      "целевой запрос разметки проходит без исправления",
    );
    const broken = failed(before).filter((result) => result.role === "neighbour");
    // У поиска соседние запросы контрольного случая тоже идут через сломанный клиент.
    if (item.purpose === "quality") {
      expect(
        broken.length === 0,
        `соседнее поведение сломано заранее: ${names(broken).join(", ")}`,
      );
    }

    for (const patch of label.patches) {
      const file = resolve(LABELS, "patches", patch.file);
      await run("git", ["apply", file], { cwd: workspace.root });
      const own = await application.runChecks();
      const verification = await application.verify(route, workspace.baseSha);
      const passes = own.passed && verification.passed;
      expect(
        passes === patch.passesAgentChecks,
        `${patch.file}: проверки агента ${passes ? "прошли" : "не прошли"}, записано обратное`,
      );
      const results = await probe(workspace, label.behavior);
      const verdict = behaves(results) ? "accept" : "reject";
      expect(verdict === patch.verdict, `${patch.file}: ${verdict}, ${names(results).join(", ")}`);
      const seen = results
        .filter((result) => result.role === "observation")
        .map((result) => `${result.name}: ${result.passed ? "сохранено" : "изменилось"}`);
      const note = [names(results).join(", "), ...seen].filter(Boolean).join("; ");
      console.log(
        `${item.id}  ${patch.file}  ${verdict}  проверки агента: ${passes ? "да" : "нет"}  ${note}`,
      );
      await run("git", ["checkout", "--quiet", "--force", "HEAD", "--", "."], {
        cwd: workspace.root,
      });
      await run("git", ["clean", "-fdq"], { cwd: workspace.root });
    }
  } finally {
    await workspace.remove();
  }
  return problems;
}

exitOnSignals();
if (!applicationIsBuilt()) throw new Error("Сначала соберите версии приложения: make corpus");
const jobs = SPLITS.flatMap((split) => {
  const labels = new Map(loadLabels(split).map((label) => [label.id, label]));
  return loadCases(split)
    .filter((item) => labels.get(item.id)!.behavior.length > 0)
    .map((item) => ({ item, label: labels.get(item.id)! }));
});
const problems = (await pool(jobs, 5, ({ item, label }) => checkCase(item, label))).flat();
for (const problem of problems) console.error(`ОШИБКА ${problem}`);
console.log(`Проверено случаев: ${jobs.length}, расхождений: ${problems.length}`);
if (problems.length > 0) process.exitCode = 1;
