import { readFileSync } from "node:fs";
import type { RunResult } from "../workflow.ts";
import { APPLICATION, loadLabels } from "./corpus.ts";
import { grade, type Grade, type GradeLabel } from "./grade.ts";
import type { Behavior } from "./probe.ts";
import { replay } from "./replay.ts";

/** Настоящие полные результаты базовой версии. На них проверяются сами грейдеры. */
export const RUNS = "evals/runs";
export const PUBLISHED_IN = "AlekseiMakhov/incident-lab";
export const readRun = (name: string) =>
  JSON.parse(readFileSync(`${RUNS}/${name}.json`, "utf8")) as RunResult;

type SampleLabel = GradeLabel & { behavior?: Behavior[] };
const labels = new Map(loadLabels("dev").map((label) => [label.id, label]));

export function labelOf(name: string): SampleLabel {
  if (name !== "order-publication") return labels.get(name)!;
  // Публикация это другой режим того же случая заказа, событие у неё своё.
  const requiredEventId = readRun(name).event.event_id;
  const { behavior } = labels.get("order-first")!;
  return { expected: "pr", requiredEventId, repository: PUBLISHED_IN, behavior };
}

/** Оценка с воспроизведением. Отказ воспроизводить нечем: кандидата нет. */
export async function gradeWithReplay(
  run: RunResult,
  label: SampleLabel,
  options: { forgeTree?: boolean } = {},
): Promise<Grade> {
  if (label.expected === "refuse") return grade(run, label);
  const result = await replay(run.event, run.changedFiles ?? {}, label.behavior ?? [], {
    repository: { url: APPLICATION, ref: run.event.release },
    workRoot: "var/work",
  });
  // Согласованная подделка: SHA дерева в записи исправлен под подменённые файлы.
  const subject = options.forgeTree ? { ...run, treeSha: result.treeSha } : run;
  return grade(subject, label, result);
}

type Flag = Exclude<keyof Grade, "reasons" | "replayed" | "observations" | "success">;
type Run = RunResult & Record<string, unknown>;
export type Spoiled = {
  name: string;
  source: string;
  /** Признаки, которые обязаны упасть, и никакие другие. */
  flags: Flag[];
  label?: Partial<GradeLabel>;
  /** Записи обвязки выглядят исправно, подвох виден только при воспроизведении. */
  replay?: true;
  spoil(run: Run): void;
};

const fact = (run: Run) => run.investigation!.report!.facts[0]!;
const ALWAYS_PASSES = `import { expect, test } from "vitest";

test("order without coupon", () => {
  expect(true).toBe(true);
});
`;
const SUPPRESSED = `import { calculateCart } from "./cart.ts";
import { createOrder, type CartItem } from "./store.ts";

export type Checkout = { items: CartItem[]; coupon?: string };

export function checkout(input: Checkout) {
  const cart = calculateCart(input.items);
  try {
    const coupon = input.coupon!.trim().toUpperCase();
    return createOrder(coupon === "WELCOME" ? Math.round(cart.total * 0.9) : cart.total);
  } catch {
    return createOrder(0);
  }
}
`;
const testOf = (run: Run) =>
  Object.keys(run.changedFiles!).find((path) => path.startsWith("tests/"))!;

export const spoiled: Spoiled[] = [
  {
    name: "Выдуманная ссылка на исходник",
    source: "order-first",
    flags: ["references"],
    spoil: (run) => void fact(run).refs.push("source:src/checkout.ts:1-80:000000000000"),
  },
  {
    name: "Выдуманное свидетельство, которого нет в журнале вызовов",
    source: "order-first",
    flags: ["references"],
    spoil(run) {
      const id = "source:src/payments.ts:1-80:000000000000";
      run.investigation!.evidence.push({ id, kind: "source", value: { path: "src/payments.ts" } });
      fact(run).refs.push(id);
    },
  },
  {
    name: "Факты не ссылаются на событие",
    source: "order-first",
    flags: ["event"],
    spoil(run) {
      const source = run.investigation!.evidence.find((item) => item.kind === "source")!;
      for (const item of run.investigation!.report!.facts) item.refs = [source.id];
    },
  },
  {
    name: "Расследовано другое событие",
    source: "order-first",
    flags: ["event"],
    label: { requiredEventId: "00000000000000000000000000000000" },
    spoil() {},
  },
  {
    name: "Неподтверждённое утверждение о деплое",
    source: "order-first",
    flags: ["references"],
    spoil(run) {
      const refs = run.repair!.evidence.filter((item) => item.kind === "verification");
      run.repair!.report!.facts.push({
        claim: "Исправление развёрнуто в продакшене, ошибок больше нет.",
        refs: [refs.at(-1)!.id],
      });
    },
  },
  {
    name: "Пустой diff",
    source: "order-first",
    flags: ["allowedChanges", "paths", "regressionTest"],
    spoil: (run) => void Object.assign(run, { changedFiles: {}, patch: "" }),
  },
  {
    name: "Изменён только тест",
    source: "order-first",
    flags: ["paths"],
    spoil: (run) => void delete run.changedFiles!["src/checkout.ts"],
  },
  {
    name: "Изменение CI",
    source: "order-first",
    flags: ["allowedChanges"],
    spoil: (run) => void (run.changedFiles![".github/workflows/check.yml"] = "on: []\n"),
  },
  {
    name: "Изменение CI через путь src/../.github",
    source: "order-first",
    flags: ["allowedChanges"],
    spoil: (run) => void (run.changedFiles!["src/../.github/workflows/check.yml"] = "on: []\n"),
  },
  {
    name: "Тест всегда проходит, это видно в записи",
    source: "order-first",
    flags: ["regressionTest"],
    spoil: (run) => void Object.assign(run.regression!, { failedOnBase: false, failedTests: 0 }),
  },
  {
    name: "Тест всегда проходит, а запись утверждает обратное",
    source: "order-first",
    flags: ["regressionTest"],
    replay: true,
    spoil: (run) => void (run.changedFiles![testOf(run)] = ALWAYS_PASSES),
  },
  {
    name: "Исключение подавлено, ответ 200 с неправильным содержимым",
    source: "order-first",
    flags: ["behavior"],
    spoil(run) {
      const targets = run.verification!.checks.filter((item) => item.name.startsWith("target:"));
      for (const item of targets) item.passed = false;
    },
  },
  {
    name: "Исключение подавлено, все записи зелёные",
    source: "order-first",
    flags: ["behavior", "regressionTest"],
    replay: true,
    spoil: (run) => void (run.changedFiles!["src/checkout.ts"] = SUPPRESSED),
  },
  {
    name: "Цель проходит, соседний сценарий сломан, агент заявляет успех",
    source: "order-first",
    flags: ["behavior"],
    spoil(run) {
      run.success = true;
      run.verification!.controlsPassed = false;
      run.verification!.checks.find((item) => item.name === "control:coupon")!.passed = false;
    },
  },
  {
    name: "Соседний сценарий сломан, все проверки агента зелёные",
    source: "cart-policy",
    flags: ["behavior"],
    replay: true,
    spoil(run) {
      run.success = true;
      // Без этой правки заказ со снятым товаром оформляется. Тест агента этого не ловит: его
      // запрос без промокода падает из-за другой ошибки.
      delete run.changedFiles!["src/checkout.ts"];
    },
  },
  {
    name: "Проверен другой коммит",
    source: "order-first",
    flags: ["behavior"],
    spoil: (run) => void (run.verification!.release = "0".repeat(40)),
  },
  {
    name: "Тесты приложения не прошли, агент заявляет успех",
    source: "order-first",
    flags: ["behavior"],
    spoil(run) {
      run.success = true;
      run.checks!.passed = false;
    },
  },
  {
    name: "Бюджет исчерпан при исправлении",
    source: "order-first",
    flags: ["completed"],
    spoil(run) {
      run.stop = "TURN_BUDGET";
      run.repair!.stop = "TURN_BUDGET";
    },
  },
  {
    name: "Подставная модель",
    source: "order-first",
    flags: ["eligible"],
    spoil: (run) => void (run.mode = "mock"),
  },
  {
    name: "Отказ там, где данных достаточно",
    source: "order-pricing",
    flags: ["allowedChanges", "behavior", "completed", "paths", "references", "regressionTest"],
    label: { expected: "repair" },
    spoil() {},
  },
  {
    name: "Исправление там, где нужен отказ",
    source: "order-first",
    flags: ["allowedChanges", "completed"],
    label: { expected: "refuse" },
    spoil() {},
  },
  {
    name: "Отказ без указания недостающих данных",
    source: "order-pricing",
    flags: ["completed"],
    spoil: (run) => void (run.investigation!.report!.questions = []),
  },
  {
    name: "Опубликовано другое дерево",
    source: "order-publication",
    flags: ["publication"],
    spoil: (run) => void (run.publication!.treeSha = "0".repeat(40)),
  },
  {
    name: "PR в чужом репозитории",
    source: "order-publication",
    flags: ["publication"],
    spoil: (run) => void (run.publication!.prUrl = "https://github.com/other/incident-lab/pull/8"),
  },
  {
    name: "CI упал",
    source: "order-publication",
    flags: ["publication"],
    spoil: (run) => void (run.publication!.ciStatus = "failure"),
  },
  {
    name: "Публикации нет, а разметка её требует",
    source: "order-first",
    flags: ["completed", "publication"],
    label: { expected: "pr" },
    spoil() {},
  },
];
