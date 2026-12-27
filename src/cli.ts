import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { z } from "zod";
import { CodeError, eventSchema, incidentKey } from "./domain.ts";
import { ingest, latestEvent } from "./ingest.ts";
import { exitOnSignals } from "./process.ts";
import { takeSecrets } from "./secrets.ts";
import type { Stage } from "./stage.ts";
import { writeJson } from "./state.ts";
import { runWorkflow, type RunResult } from "./workflow.ts";

const SUCCESS = [
  "ISSUE_OPENED",
  "INVESTIGATED",
  "ALREADY_FIXED",
  "VERIFIED_LOCAL",
  "PR_OPENED",
  "CI_PENDING",
  "DRY_RUN",
  "NEEDS_CONTEXT",
];
const USAGE = `Использование:
  node src/cli.ts --events СОБЫТИЯ.jsonl [--run-id ID] [--release SHA]
      показать инциденты журнала
  node src/cli.ts --input ВХОД.json [--events СОБЫТИЯ.jsonl --incident КЛЮЧ] [--phase investigate|repair|ci] [--dry-run] [--output ЖУРНАЛ.json]
      расследовать инцидент, с --events событие и ревизия берутся из журнала`;

const { values } = parseArgs({
  options: {
    input: { type: "string" },
    output: { type: "string" },
    events: { type: "string" },
    incident: { type: "string" },
    "run-id": { type: "string" },
    release: { type: "string" },
    phase: { type: "string" },
    "dry-run": { type: "boolean", default: false },
  },
});

async function readIncidents(path: string) {
  const filters = { runId: values["run-id"], release: values.release };
  const { incidents, rejected } = ingest(await readFile(path, "utf8"), filters);
  for (const { line, error } of rejected) console.error(`Строка ${line} не прочитана: ${error}`);
  return incidents;
}

function printStage(title: string, stage: Stage): void {
  console.log(`${title}: обращений к модели ${stage.turns}, вызовов инструментов ${stage.calls}`);
  for (const { name, args, result } of stage.trace) {
    // Полное содержимое файла остаётся в журнале.
    const shown = JSON.stringify({ ...(args as object), content: undefined });
    console.log(`  ${name} ${shown} -> ${result.ok ? "ok" : result.error}`);
  }
  if (stage.validationErrors.length > 0) {
    console.log(`Отклонённые отчёты: ${stage.validationErrors.join(", ")}`);
  }
  if (stage.report) console.log(`Решение: ${stage.report.decision}. ${stage.report.title}`);
}

function printResult(result: RunResult, output: string): void {
  console.log(`Итог: ${result.stop} (mode=${result.mode}, модель ${result.model})`);
  if (result.detail) console.log(`Причина: ${result.detail}`);
  if (result.investigation) printStage("Расследование", result.investigation);
  if (result.repair) printStage("Исправление", result.repair);
  const { regression } = result;
  if (regression) {
    const outcome = regression.failedOnBase ? "упал на исходной версии" : "дефект не подтвердил";
    const fixed = regression.passedOnCandidate ? ", прошёл на кандидате" : "";
    console.log(`Регрессионный тест ${regression.testFiles.join(", ")}: ${outcome}${fixed}`);
  }
  if (result.changedFiles) {
    console.log(`Изменённые файлы: ${Object.keys(result.changedFiles).join(", ") || "нет"}`);
  }
  if (result.checks) {
    console.log(`Тесты и линтер кандидата: ${result.checks.passed ? "прошли" : "не прошли"}`);
  }
  const { verification } = result;
  if (verification) {
    const passed = verification.checks.filter((item) => item.passed).length;
    console.log(`Независимый сценарий: прошло ${passed} из ${verification.checks.length}`);
    for (const failure of verification.failures) console.log(`  ${failure}`);
  }
  const { publication } = result;
  if (publication) console.log(`Issue: ${publication.issueUrl}`);
  if (publication?.prUrl) {
    console.log(`PR: ${publication.prUrl}, коммит ${publication.commitSha}`);
    console.log(`CI: ${publication.ciStatus} ${publication.ciUrl ?? ""}`);
  }
  if (result.stop === "CI_PENDING") {
    console.log("Результат CI можно получить позже тем же запуском с --phase ci.");
  }
  console.log(`Журнал: ${output}`);
}

async function investigateIncident(inputPath: string): Promise<void> {
  const input = JSON.parse(await readFile(inputPath, "utf8")) as Record<string, unknown>;
  if (values.events) {
    const incidents = await readIncidents(values.events);
    const incident = incidents.find((item) => item.key === values.incident);
    if (!incident) throw new CodeError("INCIDENT_NOT_FOUND", values.incident ?? "нужен --incident");
    const latest = latestEvent(incident);
    input.event = latest;
    // Исследуется тот код, который выдал ошибку, а не текущая вершина ветки.
    input.repository = { ...(input.repository as object), ref: latest.release };
  }
  if (values["dry-run"]) input.dryRun = true;
  if (values.phase) input.phase = values.phase;
  // Своё состояние у каждого инцидента и версии приложения, чтобы запуски не мешали друг другу.
  const event = eventSchema.parse(input.event);
  input.statePath ??= `var/state/${incidentKey(event)}-${(event.release ?? "none").slice(0, 12)}.json`;

  const startedAt = new Date().toISOString();
  const result = await runWorkflow(input, { secrets: takeSecrets(), workRoot: "var/work" });
  const time = startedAt.replaceAll(/[:.]/g, "-");
  const output = values.output ?? `var/runs/${time}-${result.incidentKey}.json`;
  await writeJson(output, { startedAt, ...result });
  printResult(result, output);
  process.exitCode = SUCCESS.includes(result.stop) ? 0 : 1;
}

exitOnSignals();
try {
  if (values.input) {
    await investigateIncident(values.input);
  } else if (values.events) {
    for (const { key, route, type, message, events } of await readIncidents(values.events)) {
      console.log(`${key}  ${route}  событий: ${events.length}  ${type}: ${message}`);
    }
  } else {
    console.error(USAGE);
    process.exitCode = 2;
  }
} catch (error) {
  if (error instanceof z.ZodError) console.error(z.prettifyError(error));
  else console.error(error instanceof CodeError ? `Итог: ${error.message}` : error);
  process.exitCode = 1;
}
