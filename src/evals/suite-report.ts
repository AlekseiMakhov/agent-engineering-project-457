import type { SuiteRow, SuiteState } from "./suite.ts";

const UNKNOWN = "неизвестно";
const STOPS: Record<SuiteState["stop"], string> = {
  RUNNING: "раннер ещё работает или был прерван",
  COMPLETE: "все запланированные попытки выполнены",
  ATTEMPT_BUDGET: "исчерпан бюджет попыток",
  MODEL_BUDGET: "остатка обращений к модели не хватает на ещё одну попытку",
  TIME_BUDGET: "исчерпано время",
};

type Field = "modelCalls" | "inputTokens" | "outputTokens" | "costUsd";

/** Сумма известна, только если известно каждое слагаемое. */
export function totalOf(rows: Pick<SuiteRow, Field>[], field: Field): number | null {
  return rows.reduce<number | null>((sum, row) => {
    const value = row[field];
    return sum === null || value === null ? null : sum + value;
  }, 0);
}

/**
 * Показатель качества: настоящая модель и случаи quality. Начатая и оборванная попытка
 * остаётся в знаменателе, не начатая в него не входит и показывается отдельно.
 */
export function summarize(state: Pick<SuiteState, "rows" | "running" | "planned">) {
  const measured = state.rows.filter((row) => row.run.mode === "live" && row.purpose === "quality");
  const interrupted = state.running.filter(
    (item) => item.mode === "live" && item.purpose === "quality",
  ).length;
  const attempts = measured.length + interrupted;
  const successes = measured.filter((row) => row.grade.success).length;
  return {
    attempts,
    successes,
    interrupted,
    successRate: attempts === 0 ? null : successes / attempts,
    cases: new Set(measured.map((row) => row.caseId)).size,
    mock: state.rows.filter((row) => row.run.mode === "mock").length,
    control: state.rows.filter((row) => row.purpose === "control").length,
    notStarted: state.planned - state.rows.length - state.running.length,
  };
}

const show = (value: number | null) =>
  value === null ? UNKNOWN : value.toLocaleString("ru-RU").replaceAll(/\s/g, " ");
const seconds = (value: number) => `${Math.round(value / 1000)} с`;

/** Отчёт строится по любому сохранённому состоянию, в том числе после обрыва. */
export function describeSuite(state: SuiteState): string {
  const { rows, running, budget } = state;
  const total = summarize(state);
  // У подставной модели расхода нет, она не должна делать неизвестным расход настоящей.
  const live = rows.filter((row) => row.run.mode === "live");
  const rate =
    total.successRate === null ? "нет данных" : `${Math.round(total.successRate * 100)}%`;
  const limit = (value: number | null, text = show(value)) => (value === null ? "нет" : text);
  const spent = (row: SuiteRow) =>
    [show(row.modelCalls), show(row.inputTokens), show(row.outputTokens), show(row.costUsd)].join(
      " | ",
    );
  return [
    "# Отчёт раннера",
    "",
    `Состояние: \`${state.stop}\`, ${STOPS[state.stop]}. Начало ${state.startedAt}, запись ${state.updatedAt}.`,
    "",
    "## Качество",
    "",
    `**Успешно ${total.successes} из ${total.attempts} попыток (${rate}), случаев: ${total.cases}.**`,
    "",
    "Считаются попытки настоящей модели на случаях quality. Попытки, которые начались и не дали результата, входят в знаменатель. Повторы одного случая зависимы.",
    "",
    "| Попытки | Число |",
    "| --- | --- |",
    `| Запланировано | ${state.planned} |`,
    `| Записано | ${rows.length} |`,
    `| Начато без результата | ${running.length} |`,
    `| Не начато | ${total.notStarted} |`,
    `| С подставной моделью, вне показателя | ${total.mock} |`,
    `| Контрольных, вне показателя | ${total.control} |`,
    "",
    "## Попытки",
    "",
    "| Случай | Повтор | Режим | Назначение | Исход | Успех | Как задано | Время | Обращения к модели | Токены, вход | Токены, выход | Стоимость, $ | Причины |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...rows.map((row) => {
      const reasons = row.grade.reasons.map((reason) => reason.replaceAll(/[|\s]+/g, " "));
      return `| \`${row.caseId}\` | ${row.repeat} | ${row.run.mode} | ${row.purpose} | \`${row.run.stop}\` | ${row.grade.success ? "да" : "нет"} | ${row.asExpected === null ? "" : row.asExpected ? "да" : "**нет**"} | ${seconds(row.durationMs)} | ${spent(row)} | ${reasons.join(", ")} |`;
    }),
    ...running.map(
      (item) =>
        `| \`${item.caseId}\` | ${item.repeat} | ${item.mode} | ${item.purpose} | начата, результата нет | нет |  | ${UNKNOWN} | ${UNKNOWN} | ${UNKNOWN} | ${UNKNOWN} | ${UNKNOWN} |  |`,
    ),
    "",
    "## Расход и бюджет",
    "",
    "| Показатель | Израсходовано | Бюджет |",
    "| --- | --- | --- |",
    `| Попытки | ${rows.length + running.length} | ${limit(budget.maxAttempts)} |`,
    `| Обращения к модели | ${show(totalOf(rows, "modelCalls"))} | ${limit(budget.maxModelCalls)} |`,
    `| Время раннера | ${seconds(Date.parse(state.updatedAt) - Date.parse(state.startedAt))} | ${limit(budget.maxDurationMs, seconds(budget.maxDurationMs ?? 0))} |`,
    `| Токены настоящей модели, вход | ${show(totalOf(live, "inputTokens"))} |  |`,
    `| Токены настоящей модели, выход | ${show(totalOf(live, "outputTokens"))} |  |`,
    `| Стоимость настоящей модели, $ | ${show(totalOf(live, "costUsd"))} |  |`,
    "",
    `Обращения, токены и стоимость сложены по записанным попыткам, расход оборванных неизвестен. Одновременно выполнялось попыток: до ${budget.concurrency}.`,
    "",
    "## Версии",
    "",
    "| Что | Значение |",
    "| --- | --- |",
    `| Модель | \`${state.model}\` |`,
    `| Агент, коммит | \`${state.commit ?? UNKNOWN}\` |`,
    `| Агент, исходники | \`${state.version}\` |`,
    `| Конфигурация | \`${state.configHash}\` |`,
    `| Инструменты | \`${state.toolsHash}\` |`,
    `| Корпус | \`${state.corpusHash}\` |`,
    `| Разметка | \`${state.labelsHash}\` |`,
    `| Грейдер | \`${state.graderHash}\` |`,
    `| Приложение | ${[...new Set(rows.map((row) => row.applicationSha).filter(Boolean))].map((sha) => `\`${sha}\``).join(", ") || UNKNOWN} |`,
    "",
  ].join("\n");
}
