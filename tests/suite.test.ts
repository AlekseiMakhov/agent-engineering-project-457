import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { check } from "../src/check.ts";
import type { Comparison } from "../src/evals/compare.ts";
import { readRun } from "../src/evals/samples.ts";
import { describeSuite, summarize, totalOf } from "../src/evals/suite-report.ts";
import type { SuiteResult, SuiteRow, SuiteState } from "../src/evals/suite.ts";
import {
  applicationFiles,
  fixedApi,
  makeRepairInput,
  regressionTest,
  write,
} from "./application-fixture.ts";
import { files, makeEnvironment, makeEvent, makeReport, readEvent, readSearch } from "./helpers.ts";

const label = { expected: "repair" };
/** Ревизии события нет, поэтому попытка заканчивается сразу и без модели. */
const quick = (id: string, overrides = {}) => ({
  id,
  input: {
    repository: { files, ref: "0".repeat(40) },
    event: makeEvent(),
    model: { provider: "scripted", replies: [{ calls: [readEvent] }] },
    ...overrides,
  },
  label,
});
const directoryOf = (workRoot: string, { id }: SuiteState) =>
  join(dirname(workRoot), "evals", "suites", id);

describe("раннер", { concurrency: 3 }, () => {
  test("повторы начинают с чистых исходников, базы и состояния", async (t) => {
    const env = makeEnvironment(t, { githubToken: "secret-token" });
    const statePath = join(dirname(env.workRoot), "state.json");
    const input = {
      ...makeRepairInput([
        [write("public/api.js", fixedApi), write("tests/new.test.ts", regressionTest)],
      ]),
      // Без dryRun раннер всё равно не публикует: этот адрес отклонил бы соединение.
      github: { repository: "student/incident-lab", apiBase: "http://127.0.0.1:9" },
      statePath,
    };
    const secret = "разметка-не-для-агента";
    const cases = [{ id: "search", input, label: { ...label, note: secret } }];
    const body = { operation: "suite", cases, repeats: 2, concurrency: 2 };
    const result = (await check(body, env)) as SuiteResult;

    assert.equal(result.stop, "COMPLETE", JSON.stringify(result).slice(0, 500));
    assert.deepEqual(
      result.rows.map((row) => [row.caseId, row.repeat, row.run.stop, row.run.mode]),
      [
        ["search", 0, "DRY_RUN", "mock"],
        ["search", 1, "DRY_RUN", "mock"],
      ],
    );
    const [first, second] = result.rows.map((row) => row.run);
    for (const run of [first!, second!]) {
      // Исправление первой попытки не видно второй: ошибка снова воспроизводится.
      assert.deepEqual([run.baseline?.errors, run.baseline?.successes], [3, 0]);
      assert.equal(run.publication, undefined);
      assert.ok(!JSON.stringify(run).includes(secret));
    }
    assert.equal(first!.baseSha, second!.baseSha);
    assert.deepEqual(first!.changedFiles, second!.changedFiles);
    const revision = makeEvent().release;
    assert.deepEqual(
      result.rows.map((row) => row.applicationSha),
      [revision, revision],
    );
    assert.equal(first!.treeSha, second!.treeSha);
    assert.notEqual(first!.baseline?.runId, second!.baseline?.runId);
    assert.equal(first!.investigation?.turns, second!.investigation?.turns);
    assert.ok(!existsSync(statePath));

    // Подставная модель не даёт качества даже при исправном кандидате.
    for (const row of result.rows) {
      assert.deepEqual([row.grade.success, row.grade.reasons], [false, ["eligible:NOT_LIVE"]]);
    }
    const total = summarize(result);
    assert.deepEqual([total.attempts, total.successRate, total.mock], [0, null, 2]);

    const directory = directoryOf(env.workRoot, result);
    assert.deepEqual(readdirSync(directory).toSorted(), [
      "checkpoint.json",
      "report.md",
      "search-0",
      "search-1",
    ]);
    assert.deepEqual(readdirSync(join(directory, "search-0")).toSorted(), [
      "grade.json",
      "run.json",
    ]);
  });

  test("копии из files, созданные в разное время, имеют один исходный SHA и сравниваются", async (t) => {
    const env = makeEnvironment(t);
    const input = {
      repository: { files: applicationFiles },
      event: makeEvent(),
      model: { provider: "scripted", replies: [{ calls: [readEvent] }] },
      config: { maxTurns: 1 },
    };
    const run = async () => {
      const cases = [{ id: "one", input, label }];
      const result = (await check({ operation: "suite", cases }, env)) as SuiteResult;
      // Живой режим подставлен, чтобы проверить именно сравнение пар.
      for (const row of result.rows) row.run.mode = "live";
      return result;
    };
    const left = await run();
    await sleep(1_100);
    const right = await run();
    assert.match(left.rows[0]!.run.baseSha!, /^[\da-f]{40}$/);
    assert.equal(left.rows[0]!.run.baseSha, right.rows[0]!.run.baseSha);
    const reply = (await check({ operation: "compare", left, right }, env)) as Comparison;
    assert.deepEqual([reply.count, reply.wins, reply.left.unfinished], [1, 0, 1]);
  });

  test("бюджет попыток оставляет читаемый частичный отчёт", async (t) => {
    const env = makeEnvironment(t);
    const cases = [quick("one"), quick("two")];
    const body = { operation: "suite", cases, repeats: 2, maxAttempts: 1 };
    const result = (await check(body, env)) as SuiteResult;
    assert.equal(result.stop, "ATTEMPT_BUDGET");
    assert.deepEqual([result.rows.length, result.checkpoint.rows.length], [1, 1]);
    const { checkpoint, ...state } = result;
    assert.deepEqual(checkpoint, state);
    const directory = directoryOf(env.workRoot, result);
    const saved = JSON.parse(readFileSync(join(directory, "checkpoint.json"), "utf8"));
    assert.deepEqual(saved, JSON.parse(JSON.stringify(state)));
    const report = readFileSync(join(directory, "report.md"), "utf8");
    assert.match(report, /ATTEMPT_BUDGET/);
    assert.match(report, /\| Не начато \| 3 \|/);

    const full = (await check({ ...body, maxAttempts: 4 }, env)) as SuiteResult;
    assert.equal(full.stop, "COMPLETE");
    assert.deepEqual(
      full.rows.map((row) => `${row.caseId}-${row.repeat}`),
      ["one-0", "one-1", "two-0", "two-1"],
    );
    assert.equal(full.corpusHash, result.corpusHash);
  });

  test("обращения к модели и время тоже ограничены", async (t) => {
    const env = makeEnvironment(t);
    // Расследование занимает два обращения из четырёх разрешённых попытке.
    const replies = [
      { calls: [readEvent, readSearch] },
      { report: makeReport(undefined, { decision: "needs_context", questions: ["Что?"] }) },
    ];
    const spending = {
      id: "calls",
      input: {
        repository: { files: applicationFiles },
        event: makeEvent(),
        model: { provider: "scripted", replies },
        config: { maxModelCalls: 4 },
      },
      label: { expected: "refuse" },
    };
    const body = { operation: "suite", cases: [spending], repeats: 3 };
    const calls = (await check({ ...body, maxModelCalls: 6, concurrency: 2 }, env)) as SuiteResult;
    // После двух попыток израсходовано 4, на третью с лимитом 4 остатка 2 не хватает.
    assert.deepEqual([calls.stop, calls.rows.length], ["MODEL_BUDGET", 2]);
    assert.deepEqual(
      calls.rows.map((row) => [row.run.stop, row.modelCalls]),
      [
        ["NEEDS_CONTEXT", 2],
        ["NEEDS_CONTEXT", 2],
      ],
    );
    const slow = { operation: "suite", cases: [quick("one")], repeats: 500, maxDurationMs: 300 };
    const time = (await check(slow, env)) as SuiteResult;
    assert.equal(time.stop, "TIME_BUDGET");
    assert.ok(time.rows.length > 0 && time.rows.length < 500);
  });

  test("отпечатки различают корпус, разметку и конфигурацию", async (t) => {
    const env = makeEnvironment(t);
    const run = async (item: object) =>
      (await check({ operation: "suite", cases: [item] }, env)) as SuiteResult;
    const base = await run(quick("one"));
    const configured = await run(quick("one", { config: { maxTurns: 3 } }));
    assert.equal(configured.corpusHash, base.corpusHash);
    assert.notEqual(configured.configHash, base.configHash);
    const marked = await run({ ...quick("one"), label: { expected: "refuse" } });
    assert.deepEqual([marked.corpusHash, marked.configHash], [base.corpusHash, base.configHash]);
    assert.notEqual(marked.labelsHash, base.labelsHash);
    const moved = await run(quick("one", { event: makeEvent({ event_id: "e2" }) }));
    assert.notEqual(moved.corpusHash, base.corpusHash);
    for (const key of ["version", "graderHash", "toolsHash"] as const) {
      assert.match(base[key], /^[\da-f]{64}$/);
    }
    const twice = { operation: "suite", cases: [quick("one"), quick("one")] };
    assert.equal(((await check(twice, env)) as { error?: string }).error, "INVALID_INPUT");
  });
});

test("оборванная и сорвавшаяся попытки остаются в знаменателе", () => {
  const run = readRun("order-first");
  const good = {
    caseId: "order-first",
    repeat: 0,
    purpose: "quality",
    startedAt: "2026-12-28T00:00:00.000Z",
    durationMs: 1000,
    applicationSha: run.baseSha!,
    modelCalls: 10,
    inputTokens: 100,
    outputTokens: 10,
    costUsd: null,
    asExpected: null,
    run,
    grade: { success: true, reasons: [] as string[] },
  } as unknown as SuiteRow;
  const failed = {
    ...good,
    repeat: 1,
    modelCalls: null,
    inputTokens: null,
    run: { mode: "live", model: "any", stop: "ATTEMPT_FAILED" },
    grade: { ...good.grade, success: false },
  } as SuiteRow;
  const mock = { ...good, caseId: "mock", run: { ...run, mode: "mock" } } as SuiteRow;
  const control = { ...good, caseId: "control", purpose: "control", asExpected: true } as SuiteRow;
  const running = [{ caseId: "cart", repeat: 0, mode: "live" as const, purpose: "quality" }];
  const state = {
    rows: [good, failed, mock, control],
    running,
    planned: 7,
    stop: "RUNNING",
    startedAt: good.startedAt,
    updatedAt: good.startedAt,
    budget: { maxAttempts: 7, maxModelCalls: null, maxDurationMs: null, concurrency: 1 },
  } as unknown as SuiteState;
  const total = summarize(state);
  assert.deepEqual([total.successes, total.attempts, total.interrupted], [1, 3, 1]);
  assert.deepEqual([total.mock, total.control, total.notStarted], [1, 1, 2]);
  assert.equal(totalOf(state.rows, "inputTokens"), null);
  assert.equal(totalOf([good, good], "inputTokens"), 200);
  const report = describeSuite(state);
  assert.match(report, /Успешно 1 из 3 попыток \(33%\)/);
  assert.match(report, /начата, результата нет/);
  assert.match(report, /\| Токены настоящей модели, вход \| неизвестно \|/);
  assert.match(report, /\| Стоимость настоящей модели, \$ \| неизвестно \|/);
  // Неизвестный расход подставной модели не скрывает известный расход настоящей.
  const unknown = { ...mock, inputTokens: null } as SuiteRow;
  const mixed = describeSuite({ ...state, rows: [good, unknown], running: [] });
  assert.match(mixed, /\| Токены настоящей модели, вход \| 100 \|/);
});
