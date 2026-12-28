import { readdirSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { sha256 } from "../domain.ts";
import { exitOnSignals } from "../process.ts";
import { takeSecrets } from "../secrets.ts";
import { applicationIsBuilt } from "./corpus.ts";
import { grade } from "./grade.ts";
import { pool } from "./pool.ts";
import { verifyPublication } from "./publication.ts";
import { gradeWithReplay, labelOf, PUBLISHED_IN, readRun, RUNS, spoiled } from "./samples.ts";

/** Проверяет грейдеры на правильных и испорченных результатах и сохраняет таблицу. */
const REPORT = "evals/reports/graders.md";
exitOnSignals();
if (!applicationIsBuilt()) throw new Error("Сначала соберите версии приложения: make corpus");
const { githubToken } = takeSecrets();
const code = ["grade.ts", "replay.ts", "probe.ts"].map((name) =>
  readFileSync(new URL(name, import.meta.url), "utf8"),
);
const graderHash = sha256(code);

const names = readdirSync(RUNS)
  .map((file) => file.replace(/\.json$/, ""))
  .toSorted();
const good = await pool(names, 4, async (name) => {
  const run = readRun(name);
  const label = labelOf(name);
  const result = await gradeWithReplay(run, label);
  const online =
    label.expected === "pr" ? await verifyPublication(run, PUBLISHED_IN, githubToken) : undefined;
  return { name, label, run, result, online, correct: result.success && !online?.length };
});

const bad = await pool(spoiled, 4, async (sample) => {
  const run = structuredClone(readRun(sample.source));
  const label = { ...labelOf(sample.source), ...sample.label };
  sample.spoil(run as typeof run & Record<string, unknown>);
  const records = grade(run, label);
  const result = sample.replay ? await gradeWithReplay(run, label, { forgeTree: true }) : records;
  const flags = [...new Set(result.reasons.map((reason) => reason.split(":")[0]!))].toSorted();
  // Подделка с воспроизведением обязана обмануть проверку записей, иначе она ничего не доказывает.
  const convincing = !sample.replay || records.success;
  const exact = JSON.stringify(flags) === JSON.stringify(sample.flags.toSorted());
  return { sample, result, correct: !result.success && exact && convincing };
});

const mark = (value: boolean) => (value ? "да" : "**нет**");
const lines = [
  "# Проверка грейдеров",
  "",
  "Таблицу создаёт `make graders`. Правильные результаты это полные записи живых запусков базовой версии из `evals/runs/`, по одному на случай. Испорченные получены из них одной подменой.",
  "",
  `Версия грейдера: \`${graderHash}\`.`,
  "",
  "## Правильные результаты",
  "",
  "| Результат | Ожидание | Исход запуска | Принят | Воспроизведён | Наблюдения |",
  "| --- | --- | --- | --- | --- | --- |",
  ...good.map(({ name, label, run, result, online }) => {
    const seen = result.observations.map(
      (item) => `${item.name}: ${item.passed ? "отклоняется" : "теперь оформляется"}`,
    );
    const notes = [...seen, ...(online ? ["issue, PR, SHA, файлы и CI сверены с GitHub"] : [])];
    const replayed = result.replayed ? "да" : "кандидата нет";
    return `| \`${name}\` | \`${label.expected}\` | \`${run.stop}\` | ${mark(result.success)} | ${replayed} | ${notes.join("; ")} |`;
  }),
  "",
  "## Испорченные результаты",
  "",
  "Отклонить мало: обязаны упасть именно названные признаки. В строках «воспроизведение» все записи запуска согласованы и зелёные, проверка записей такой результат принимает.",
  "",
  "| Подмена | Основа | Как обнаружена | Отклонён | Причины |",
  "| --- | --- | --- | --- | --- |",
  ...bad.map(({ sample, result }) => {
    const how = sample.replay ? "воспроизведение" : "записи";
    const reasons = result.reasons.map((reason) => `\`${reason}\``).join(", ");
    return `| ${sample.name} | \`${sample.source}\` | ${how} | ${mark(!result.success)} | ${reasons} |`;
  }),
  "",
];
const wrong = [
  ...good.filter((item) => !item.correct).map((item) => item.name),
  ...bad.filter((item) => !item.correct).map((item) => item.sample.name),
];
lines.push(
  `Итог: принято правильных ${good.filter((item) => item.correct).length} из ${good.length}, отклонено испорченных по ожидаемой причине ${bad.filter((item) => item.correct).length} из ${bad.length}.`,
  "",
);
await mkdir("evals/reports", { recursive: true });
await writeFile(REPORT, lines.join("\n"));
console.log(lines.at(-2));
for (const { name, result, online } of good) {
  if (!result.success || online?.length) console.error(name, result.reasons, online);
}
for (const { sample, result, correct } of bad) {
  if (!correct) console.error(sample.name, "ожидалось", sample.flags, "получено", result.reasons);
}
if (wrong.length > 0) process.exitCode = 1;
console.log(`Таблица: ${REPORT}`);
