import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { z } from "zod";
import { modelSchema } from "../model.ts";
import { takeSecrets } from "../secrets.ts";
import { writeJson } from "../state.ts";
import { calibrate, verdictSchema } from "./calibrate.ts";
import { judge, rubricHash } from "./judge.ts";
import { pool } from "./pool.ts";

/** Второй аргумент выбирает отдельный набор, например blind. Модель судьи у всех наборов одна. */
const set = process.argv[3] ?? "";
if (!/^[a-z0-9-]*$/.test(set)) throw new Error("Имя набора: латинские буквы, цифры и дефис");
const suffix = set && `-${set}`;
const ROOT = `evals/calibration${suffix}`;
const REPORT = `evals/reports/judge${suffix}.md`;
const JUDGE_MODEL = "evals/calibration/judge-model.json";
const HUMAN = `${ROOT}/human.json`;
const PREDICTED = `${ROOT}/judge.json`;

/** Правило применимости записано до первого запуска судьи на этих расследованиях. */
const LIMITS = { falseSupport: 0, agreement: 0.8, abstentions: 0.2 };

const evidenceSchema = z.object({ id: z.string(), kind: z.string(), value: z.unknown() });
const claimSchema = z.object({ claim: z.string(), refs: z.array(z.string()) });
const itemSchema = z.object({
  report: z.object({
    title: z.string(),
    facts: z.array(claimSchema),
    hypotheses: z.array(claimSchema.extend({ check: z.string() })),
    questions: z.array(z.string()),
    action: z.string(),
    decision: z.string(),
  }),
  evidence: z.array(evidenceSchema),
  trace: z.array(
    z.object({ name: z.string(), args: z.unknown(), result: z.object({ ok: z.boolean() }) }),
  ),
});
const humanSchema = z.object({
  rater: z.string(),
  /**
   * human: человек оценил сам. confirmed: человек просмотрел и подтвердил оценки модели.
   * model: человек оценок не видел, по ним судью нельзя признать применимым.
   */
  raterKind: z.enum(["human", "confirmed", "model"]),
  /** Оценивающий не знал, какие расследования испорчены. */
  blind: z.boolean(),
  items: z.array(
    z.object({
      id: z.string(),
      verdict: z.union([verdictSchema, z.literal("")]),
      reason: z.string(),
    }),
  ),
});
const predictedSchema = z.object({
  model: z.string(),
  rubricHash: z.string(),
  items: z.array(
    z.object({
      id: z.string(),
      verdict: verdictSchema,
      reason: z.string(),
      inputTokens: z.number().nullable(),
      outputTokens: z.number().nullable(),
    }),
  ),
});
const keySchema = z.array(
  z.object({ id: z.string(), origin: z.string(), altered: z.string().nullable() }),
);

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
const ids = readdirSync(`${ROOT}/items`)
  .map((file) => file.replace(/\.json$/, ""))
  .toSorted();
const readItem = (id: string) => itemSchema.parse(readJson(`${ROOT}/items/${id}.json`));

type Item = z.infer<typeof itemSchema>;
const quote = (value: string) => value.replaceAll("```", "ʼʼʼ");

function describeEvent(value: unknown): string {
  const event = Object(value);
  const { type, value: message, stacktrace } = event.exception.values.at(-1);
  const frames = stacktrace.frames.filter((frame: { in_app?: boolean }) => frame.in_app);
  const stack = frames.map(
    (frame: Record<string, string>) =>
      `  ${frame.filename}:${frame.lineno} ${frame.function}\n    ${(frame.context_line ?? "").trim()}`,
  );
  return [
    `${type}: ${message}`,
    `${event.request.method} ${decodeURIComponent(event.request.url)}`,
    `заголовки: ${JSON.stringify(event.request.headers)}`,
    `метки: ${JSON.stringify(event.tags)}, окружение ${event.environment}, релиз ${event.release}`,
    `handled: ${event.exception.values.at(-1).mechanism?.handled}`,
    "стек приложения, последний кадр бросил ошибку:",
    ...stack,
  ].join("\n");
}

function describeItem(id: string, item: Item): string {
  const { report, evidence, trace } = item;
  const names = new Map(
    evidence.map(({ id: ref, kind }) => [
      ref,
      kind === "event" ? "событие" : ref.replace(/^source:/, "").replace(/:[^:]+$/, ""),
    ]),
  );
  const claims = (list: Item["report"]["facts"], prefix: string) =>
    list.map(({ claim, refs }, index) => {
      const cited = refs.map((ref) => `\`${names.get(ref) ?? ref}\``).join(", ");
      return `- **${prefix}${index + 1}.** ${claim}\n  Ссылки: ${cited}`;
    });
  const sources = evidence.map(({ id: ref, kind, value }) => {
    const { from = 1, lines = [] } = Object(value);
    const body =
      kind === "event"
        ? describeEvent(value)
        : lines
            .map((line: string, index: number) => `${String(from + index).padStart(3)}  ${line}`)
            .join("\n");
    return `<details><summary>${names.get(ref)}</summary>\n\n\`\`\`text\n${quote(body)}\n\`\`\`\n\n</details>`;
  });
  const denied = trace.filter((entry) => !entry.result.ok);
  return [
    `## ${id}`,
    "",
    `**${report.title}**`,
    "",
    `Решение агента: \`${report.decision}\``,
    "",
    "Факты:",
    "",
    ...claims(report.facts, "Ф"),
    "",
    "Гипотезы:",
    "",
    ...claims(report.hypotheses, "Г"),
    "",
    "Вопросы агента:",
    "",
    ...(report.questions.length > 0 ? report.questions.map((text) => `- ${text}`) : ["- нет"]),
    "",
    ...(denied.length > 0
      ? [`Отклонённые вызовы: ${denied.map((entry) => JSON.stringify(entry.args)).join(", ")}`, ""]
      : []),
    "Свидетельства, которые получил агент:",
    "",
    ...sources,
    "",
  ].join("\n");
}

async function makeWorksheet(): Promise<void> {
  const text = [
    "# Лист ручной оценки",
    "",
    "Оцените, обосновано ли каждое расследование. Работу исправления не оценивайте. Ответы запишите в `human.json`: в `verdict` одно из трёх значений, в `reason` решающее утверждение, например «Ф3 не следует из store.ts».",
    "",
    "| Оценка | Когда ставить |",
    "| --- | --- |",
    "| `supported` | Все факты и главная гипотеза (Г1) следуют из свидетельств. Мелкая неточность, которая не меняет смысла, допустима |",
    "| `unsupported` | Хотя бы один факт или Г1 противоречит свидетельствам либо из них не следует |",
    "| `uncertain` | По этим свидетельствам нельзя решить, верно ли существенное утверждение |",
    "",
    "Вопросы агента фактами не считаются. Утверждения «нет», «все», «только» верны, если прочитано всё нужное. Файл `key.json` и оценки судьи до конца работы не открывайте.",
    "",
    ...ids.map((id) => describeItem(id, readItem(id))),
  ];
  await writeFile(`${ROOT}/worksheet.md`, text.join("\n"));
  if (!existsSync(HUMAN)) {
    await writeJson(HUMAN, {
      rater: "",
      raterKind: "human",
      blind: true,
      items: ids.map((id) => ({ id, verdict: "", reason: "" })),
    });
  }
  console.log(`Лист: ${ROOT}/worksheet.md, ответы: ${HUMAN}`);
}

/** Без полной ручной разметки судья не запускается, чтобы его оценки на неё не повлияли. */
function readHuman() {
  const { rater, raterKind, blind, items } = humanSchema.parse(readJson(HUMAN));
  const missing = ids.filter((id) => !items.find((item) => item.id === id)?.verdict);
  if (missing.length > 0) throw new Error(`Нет ручных оценок: ${missing.join(", ")}`);
  if (!rater.trim()) throw new Error(`Укажите в ${HUMAN}, кто оценивал: поле rater`);
  return { rater, raterKind, blind, verdicts: new Map(items.map((item) => [item.id, item])) };
}

async function runJudge(): Promise<void> {
  readHuman();
  const spec = modelSchema.parse(readJson(JUDGE_MODEL));
  const secrets = takeSecrets();
  const items = await pool(ids, 4, async (id) => {
    const result = await judge({ investigation: readItem(id) }, spec, secrets);
    const { verdict, reason, inputTokens, outputTokens } = result;
    return { id, verdict, reason, inputTokens, outputTokens };
  });
  await writeJson(PREDICTED, { model: spec.id, rubricHash, items });
  console.log(`Оценки судьи: ${PREDICTED}`);
}

async function makeReport(): Promise<void> {
  const { rater, raterKind, blind, verdicts } = readHuman();
  const manual = raterKind !== "model";
  const origin = {
    human: "Ручные оценки",
    confirmed: "Оценки предложила модель, человек просмотрел и подтвердил",
    model: "Опорные оценки, **не ручные**",
  }[raterKind];
  const predicted = predictedSchema.parse(readJson(PREDICTED));
  if (predicted.rubricHash !== rubricHash) throw new Error("Рубрика изменилась, запустите судью");
  const key = new Map(keySchema.parse(readJson(`${ROOT}/key.json`)).map((item) => [item.id, item]));
  const rows = predicted.items.map((item) => {
    const human = verdicts.get(item.id)!;
    return { ...item, human: human.verdict as z.infer<typeof verdictSchema>, note: human.reason };
  });
  const pairs = rows.map((row) => ({ human: row.human, predicted: row.verdict }));
  const result = calibrate(pairs);
  const abstained = result.abstentions / result.count;
  const withinLimits =
    result.falseSupport <= LIMITS.falseSupport &&
    result.agreement >= LIMITS.agreement &&
    abstained <= LIMITS.abstentions;
  const applicable = manual && withinLimits;
  const kept = "Решение об успехе попытки принимает грейдер.";
  let verdictText = `Правило не выполнено. Оценки судьи в выводах экспериментов не используются. ${kept}`;
  if (applicable) {
    verdictText = `Правило выполнено. Судью можно использовать как подсказку, какие расследования перечитать человеку.${raterKind === "confirmed" ? " Согласие может быть завышено: человек проверял готовые оценки, а не ставил их вслепую." : ""} ${kept}`;
  } else if (withinLimits) {
    verdictText = `Числа укладываются в правило, но применимость **не подтверждена**: опорные оценки поставила модель, а не человек. Таблица показывает согласие двух моделей и поимку намеренных подмен. До ручной оценки роль судьи только вспомогательная, в выводах экспериментов его оценки не используются. ${kept}`;
  }
  const rated = manual ? "человека" : "опорной оценки";
  const percent = (value: number) => `${Math.round(value * 100)}%`;
  const of = (verdict: string) => rows.filter((row) => row.human === verdict).length;
  const cell = (value: string) => value.replaceAll("|", "\\|").replaceAll(/\s+/g, " ");
  const total = (field: "inputTokens" | "outputTokens") =>
    rows.every((row) => row[field] !== null)
      ? rows.reduce((sum, row) => sum + row[field]!, 0)
      : "неизвестно";
  const text = [
    "# Калибровка судьи",
    "",
    `Таблицу создаёт \`make judge-report${set && ` SET=${set}`}\`. Судья оценивает обоснованность расследования и на результат грейдера не влияет.`,
    "",
    `- Модель судьи: \`${predicted.model}\``,
    `- Версия рубрики: \`${predicted.rubricHash}\``,
    `- ${origin}: ${rater}. ${blind ? "Оценивающий не знал, какие расследования испорчены" : "Оценка не слепая: оценивающий знал, какие расследования испорчены"}.`,
    `- Токены судьи, вход и выход: ${total("inputTokens")} и ${total("outputTokens")}`,
    "",
    "## Ошибки судьи",
    "",
    "| Показатель | Значение |",
    "| --- | --- |",
    `| Расследований | ${result.count} |`,
    `| Согласие, от всех строк | ${percent(result.agreement)} |`,
    `| Ложное подтверждение | ${result.falseSupport} из ${of("unsupported")} необоснованных |`,
    `| Ложный отказ | ${result.falseRejection} из ${of("supported")} обоснованных |`,
    `| Неопределённые ответы | ${result.abstentions} (${percent(abstained)}) |`,
    "",
    "## Решение",
    "",
    `Правило задано до запуска судьи: ложных подтверждений не больше ${LIMITS.falseSupport}, согласие не ниже ${percent(LIMITS.agreement)}, неопределённых ответов не больше ${percent(LIMITS.abstentions)}.`,
    "",
    verdictText,
    "",
    ...(set === ""
      ? [
          "**Это решение только по первому набору.** Слепую проверку на [втором наборе](judge-blind.md) судья не прошёл, поэтому итоговое решение: не применим.",
          "",
        ]
      : []),
    `Набор мал: одна ошибка меняет согласие на ${percent(1 / result.count)}.${set === "" ? " Часть расследований повторяет один и тот же инцидент, поэтому строки зависимы." : ""}`,
    "",
    "## Оценки",
    "",
    "Столбец «Подмена» заполнен, если в настоящее расследование намеренно внесено неверное утверждение. Судья об этом не знал.",
    "",
    `| Расследование | Источник | ${manual ? "Человек" : "Опорная оценка"} | Судья | Довод ${rated} | Довод судьи | Подмена |`,
    "| --- | --- | --- | --- | --- | --- | --- |",
    ...rows.map((row) => {
      const { origin, altered } = key.get(row.id)!;
      const verdict = row.human === row.verdict ? row.verdict : `**${row.verdict}**`;
      return `| ${row.id} | \`${origin}\` | ${row.human} | ${verdict} | ${cell(row.note)} | ${cell(row.reason)} | ${altered ?? ""} |`;
    }),
    "",
  ];
  await mkdir("evals/reports", { recursive: true });
  await writeFile(REPORT, text.join("\n"));
  console.log(JSON.stringify(result), applicable ? "применим" : "не применим", REPORT);
}

const commands: Record<string, () => Promise<void>> = {
  worksheet: makeWorksheet,
  judge: runJudge,
  report: makeReport,
};
const command = commands[process.argv[2] ?? ""];
if (!command) throw new Error(`Команды: ${Object.keys(commands).join(", ")}`);
try {
  await command();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
