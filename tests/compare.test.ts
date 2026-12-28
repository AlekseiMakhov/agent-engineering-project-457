import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { check } from "../src/check.ts";
import type { Comparison } from "../src/evals/compare.ts";
import { countKept, countReads } from "../src/evals/experiment.ts";
import type { SuiteRow } from "../src/evals/suite.ts";
import { makeEnvironment } from "./helpers.ts";

type Outcome = [caseId: string, repeat: number, success: boolean, overrides?: object];
const suite = (outcomes: Outcome[], overrides = {}) => ({
  corpusHash: "corpus",
  labelsHash: "labels",
  graderHash: "grader",
  rows: outcomes.map(([caseId, repeat, success, extra]) => ({
    caseId,
    repeat,
    durationMs: 1000,
    inputTokens: 100,
    outputTokens: 10,
    modelCalls: 5,
    costUsd: null,
    run: { mode: "live", stop: "DRY_RUN" },
    grade: { success },
    ...extra,
  })),
  ...overrides,
});
const send = async (t: TestContext, left: object, right: object) =>
  (await check({ operation: "compare", left, right }, makeEnvironment(t))) as Comparison & {
    error?: string;
  };
const base: Outcome[] = [
  ["a", 0, true],
  ["a", 1, false],
  ["b", 0, true],
  ["b", 1, true],
];

test("сравнение считает победы, регрессии и расход по парам", async (t) => {
  const candidate: Outcome[] = [
    ["b", 1, false, { run: { mode: "live", stop: "TURN_BUDGET" }, inputTokens: null }],
    ["b", 0, false],
    ["a", 1, true],
    ["a", 0, true],
  ];
  const result = await send(t, suite(base), suite(candidate));
  const { count, cases, wins, regressions, delta, seed } = result;
  assert.deepEqual([count, cases, wins, regressions, delta], [4, 2, 1, 2, -0.25]);
  assert.deepEqual(
    result.pairs.map((pair) => [pair.caseId, pair.repeat, pair.outcome]),
    [
      ["a", 0, "tie"],
      ["a", 1, "win"],
      ["b", 0, "regression"],
      ["b", 1, "regression"],
    ],
  );
  // При выборе случаев целиком крайние варианты это только «a» и только «b».
  assert.deepEqual(result.interval95, [-1, 0.5]);
  assert.deepEqual([result.left.inputTokens, result.right.inputTokens], [400, null]);
  assert.deepEqual([result.left.unfinished, result.right.unfinished], [0, 1]);
  assert.equal(result.pairs[3]!.right.inputTokens, null);
  assert.equal(result.left.costUsd, null);
  const again = await send(t, suite(base), suite(candidate));
  assert.deepEqual([again.seed, again.interval95], [seed, result.interval95]);
});

test("другой корпус, разметка или грейдер делают сравнение недопустимым", async (t) => {
  const changes = {
    corpusHash: "CORPUS_MISMATCH",
    labelsHash: "LABELS_MISMATCH",
    graderHash: "GRADER_MISMATCH",
  };
  for (const [key, error] of Object.entries(changes)) {
    const reply = await send(t, suite(base), suite(base, { [key]: "other" }));
    assert.equal(reply.error, error);
  }
  const moved = base.map(([id, repeat, success]): Outcome => [
    id,
    repeat,
    success,
    { applicationSha: `sha-${id}` },
  ]);
  const [first, ...rest] = moved;
  const other: Outcome[] = [[first![0], first![1], true, { applicationSha: "sha-x" }], ...rest];
  assert.equal((await send(t, suite(moved), suite(other))).error, "APPLICATION_MISMATCH");
});

test("пропущенная, лишняя и повторная пара отклоняются", async (t) => {
  const short = suite(base.slice(1));
  assert.equal((await send(t, suite(base), short)).error, "PAIR_MISSING");
  assert.equal((await send(t, short, suite(base))).error, "PAIR_MISSING");
  const twice = suite([...base, base[0]!]);
  assert.equal((await send(t, twice, suite(base))).error, "DUPLICATE_PAIR");
  const running = suite(base, { running: [{ caseId: "a", repeat: 2 }] });
  assert.equal((await send(t, running, suite(base))).error, "UNFINISHED_SUITE");
});

test("подставные и контрольные попытки не входят в качество", async (t) => {
  const mock = { run: { mode: "mock", stop: "DRY_RUN" } };
  const extra = (success: boolean): Outcome[] => [
    ...base,
    ["m", 0, success, mock],
    ["c", 0, success, { purpose: "control" }],
  ];
  const result = await send(t, suite(extra(false)), suite(extra(true)));
  assert.deepEqual([result.count, result.cases, result.wins, result.excluded], [4, 2, 0, 2]);
  const only = suite([["m", 0, true, mock]]);
  assert.equal((await send(t, only, only)).error, "NO_LIVE_PAIRS");
});

test("повторным считается чтение внутри уже прочитанного диапазона", () => {
  const read = (path: string, from?: number, to?: number, ok = true) => ({
    name: "read_file",
    args: { path, from, to },
    result: { ok },
  });
  const run = {
    investigation: { trace: [read("a.ts"), read("b.ts", 81, 160), read("c.ts", 1, 80, false)] },
    repair: {
      trace: [
        read("a.ts", 1, 10),
        read("a.ts", 70, 90),
        read("b.ts", 81, 160),
        read("b.ts"),
        read("c.ts"),
        read("a.ts", 1, 80, false),
        { name: "list_files", args: {}, result: { ok: true } },
      ],
    },
  };
  const row = { run } as unknown as SuiteRow;
  assert.deepEqual(countReads([row, row]), { total: 10, repeated: 4 });
  const observed = (passed: boolean) =>
    ({ grade: { observations: [{ name: "заказ", passed }] } }) as unknown as SuiteRow;
  assert.deepEqual(countKept([observed(true), observed(false)]), { total: 2, kept: 1 });
});
