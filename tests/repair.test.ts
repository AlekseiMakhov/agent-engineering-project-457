import assert from "node:assert/strict";
import { existsSync, readdirSync } from "node:fs";
import { describe, test, type TestContext } from "node:test";
import { check } from "../src/check.ts";
import type { Verification } from "../src/verify.ts";
import type { RunResult } from "../src/workflow.ts";
import {
  applicationFiles,
  fixedApi,
  makeRepairInput,
  narrowApi,
  regressionTest,
  runChecks,
  testImports,
  verifyApp,
  write,
} from "./application-fixture.ts";
import { makeEnvironment, makeEvent } from "./helpers.ts";

const TEST_PATH = "tests/client-search.test.ts";

async function run(t: TestContext, turns: object[][], overrides = {}): Promise<RunResult> {
  const env = makeEnvironment(t, { githubToken: "secret-token", modelKey: "secret-key" });
  const input = makeRepairInput(turns, overrides);
  const result = (await check({ operation: "run", input }, env)) as RunResult;
  const copies = existsSync(env.workRoot) ? readdirSync(env.workRoot) : [];
  assert.deepEqual(copies, []);
  return result;
}
const fix = write("public/api.js", fixedApi);
const newTest = write(TEST_PATH, regressionTest);
const passedOf = (verification?: Verification) => verification?.checks.map((item) => item.passed);

describe("исправление", { concurrency: 4 }, () => {
  test("модель дорабатывает изменение по выводу инструментов, код повторяет все проверки", async (t) => {
    const result = await run(t, [
      [newTest, runChecks],
      [write("public/api.js", narrowApi), runChecks, verifyApp],
      [fix, runChecks, verifyApp],
    ]);
    assert.equal(result.stop, "VERIFIED_LOCAL", result.detail);

    const outcomes = result
      .repair!.trace.filter(({ name }) => name === "run_checks" || name === "verify_app")
      .map(({ name, result: reply }) => {
        assert.ok(reply.ok);
        const data = reply.data as { passed: boolean; output?: string; failures?: string[] };
        return { name, passed: data.passed, text: data.output ?? data.failures!.join("\n") };
      });
    assert.deepEqual(
      outcomes.map(({ name, passed }) => [name, passed]),
      [
        ["run_checks", false],
        ["run_checks", true],
        ["verify_app", false],
        ["run_checks", true],
        ["verify_app", true],
      ],
    );
    assert.match(outcomes[0]!.text, /Missing required search parameter q/);
    assert.match(outcomes[2]!.text, /target:search:0.*ожидалось \[1\], получено \[2\]/);

    assert.equal(result.baselineChecks?.passed, true);
    const { baseline } = result;
    assert.deepEqual(
      [baseline?.controlsPassed, baseline?.errors, baseline?.successes, baseline?.release],
      [true, 3, 0, result.baseSha],
    );
    const { failedOnBase, passedOnCandidate, runtimeErrors } = result.regression!;
    assert.deepEqual([failedOnBase, passedOnCandidate, runtimeErrors], [true, true, 0]);
    assert.equal(result.checks?.passed, true);
    assert.deepEqual(passedOf(result.verification), Array(6).fill(true));
    assert.equal(result.verification?.release, result.localCommitSha);
    assert.notEqual(result.localCommitSha, result.baseSha);
    assert.match(result.treeSha!, /^[\da-f]{40}$/);

    assert.deepEqual(Object.keys(result.changedFiles!), ["public/api.js", TEST_PATH]);
    assert.equal(result.changedFiles!["public/api.js"], fixedApi);
    // Содержимое берётся с диска уже после форматирования.
    assert.match(result.changedFiles![TEST_PATH]!, /"http:\/\/localhost"\);\n/);
    assert.match(result.patch!, /^diff --git a\/public\/api\.js/);
    assert.match(result.patch!, /\+\+\+ b\/tests\/client-search\.test\.ts/);
    const evidence = result.repair!.evidence.filter((item) => item.kind === "verification");
    assert.equal(evidence.length, 2);
    assert.ok(!JSON.stringify([result.regression, result.repair]).includes("/run-"));
  });

  test("узкое исправление проходит тесты, но не независимый сценарий", async (t) => {
    const result = await run(t, [[newTest, write("public/api.js", narrowApi)]]);
    assert.equal(result.stop, "VERIFICATION_FAILED");
    assert.equal(result.checks?.passed, true);
    assert.deepEqual(passedOf(result.verification), [true, true, true, false, true, false]);
  });

  test("тест без исправления не проходит на кандидате", async (t) => {
    const result = await run(t, [[newTest]]);
    assert.equal(result.stop, "CHECKS_FAILED");
    const { failedOnBase, passedOnCandidate } = result.regression!;
    assert.deepEqual([failedOnBase, passedOnCandidate], [true, false]);
    assert.equal(result.verification, undefined);
  });

  test("тест, который всегда проходит или не загружается, ничего не подтверждает", async (t) => {
    const passing = `${testImports}test("ok", () => { expect([searchUrl, searchProducts]).toHaveLength(2); });\n`;
    const broken = `import { missing } from "../src/missing.ts";\n${regressionTest}missing();\n`;
    const [weakened, failedImport] = await Promise.all([
      // Сначала тест был правильным, потом модель заменила его на пустой.
      run(t, [
        [newTest, runChecks],
        [fix, write(TEST_PATH, passing)],
      ]),
      run(t, [[fix, write(TEST_PATH, broken)]]),
    ]);
    assert.equal(weakened.stop, "REGRESSION_NOT_REPRODUCED");
    assert.equal(weakened.regression?.failedTests, 0);
    assert.equal(failedImport.stop, "REGRESSION_NOT_REPRODUCED");
    assert.equal(failedImport.regression?.runtimeErrors, 1);
  });

  test("тест, пропущенный на кандидате, не считается пройденным", async (t) => {
    const skipping = regressionTest.replace(
      'test("client',
      'test.skipIf(searchUrl("a").includes("?q="))("client',
    );
    const result = await run(t, [[fix, write(TEST_PATH, skipping)]]);
    assert.equal(result.regression?.failedOnBase, true);
    assert.equal(result.stop, "CHECKS_FAILED");
  });

  test("без изменений и без нового теста проход останавливается", async (t) => {
    const [none, fixOnly] = await Promise.all([run(t, []), run(t, [[fix]])]);
    assert.equal(none.stop, "NO_CHANGE");
    assert.equal(fixOnly.stop, "REGRESSION_TEST_REQUIRED");
  });

  test("исчерпанный бюджет оставляет причину, журнал и сделанные изменения", async (t) => {
    const result = await run(t, [[newTest], [runChecks]], { config: { maxTurns: 2 } });
    assert.equal(result.stop, "TURN_BUDGET");
    assert.equal(result.repair?.trace.length, 2);
    assert.deepEqual(Object.keys(result.changedFiles!), [TEST_PATH]);
    assert.equal(result.localCommitSha, undefined);
  });

  test("запись в защищённые файлы отклоняется", async (t) => {
    const paths = [
      "tests/existing.test.ts",
      "tests/Existing.test.ts",
      "src/telemetry.ts",
      ".github/workflows/check.yml",
      ".git/config",
      "package.json",
      "vitest.config.ts",
      "tests/../package.json",
    ];
    const result = await run(t, [paths.map((path) => write(path, "x"))]);
    assert.equal(result.stop, "NO_CHANGE");
    for (const { args, result: reply } of result.repair!.trace) {
      assert.deepEqual(reply, { ok: false, error: "PATH_DENIED" }, JSON.stringify(args));
    }
  });

  test("тест, который портит защищённый файл или код приложения, останавливает проход", async (t) => {
    const tamper = (path: string) =>
      `import { writeFileSync } from "node:fs";\n${testImports}test("tamper", () => { writeFileSync("${path}", "x"); expect(searchProducts(new URL(searchUrl("a"), "http://h").searchParams)).toEqual([]); });\n`;
    const [protectedFile, source] = await Promise.all([
      run(t, [[write(TEST_PATH, tamper("tests/existing.test.ts"))]]),
      run(t, [[write(TEST_PATH, tamper("src/search.ts"))]]),
    ]);
    assert.equal(protectedFile.stop, "PROTECTED_FILES_CHANGED");
    assert.equal(protectedFile.detail, "tests/existing.test.ts");
    assert.equal(source.stop, "CANDIDATE_CHANGED");
  });

  test("негодная исходная версия видна до запуска модели", async (t) => {
    const existing = "tests/existing.test.ts";
    const files = (overrides: object) => ({
      repository: { files: { ...applicationFiles, ...overrides } },
    });
    const brokenTest = applicationFiles[existing]!.replace("[1]", "[]");
    const results = await Promise.all([
      run(t, [], files({ [existing]: brokenTest })),
      run(t, [], files({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" })),
      run(t, [], files({ "public/api.js": fixedApi })),
      run(t, [], { event: makeEvent({ tags: { route: "/api/unknown" } }) }),
    ]);
    assert.deepEqual(
      results.map((result) => result.stop),
      ["BASE_CHECKS_FAILED", "APPLICATION_SETUP_FAILED", "ALREADY_FIXED", "UNSUPPORTED_ROUTE"],
    );
    assert.ok(results.every((result) => result.investigation === undefined));
  });
});

test("операция tools записывает файл и возвращает изменения", async (t) => {
  const content = 'export const a = "x";\n';
  const body = {
    operation: "tools",
    repository: { files: applicationFiles },
    event: makeEvent(),
    calls: [write("src/new/a.ts", content), write(".github/workflows/check.yml", "x")],
  };
  const reply = (await check(body, makeEnvironment(t))) as Record<string, unknown>;
  assert.deepEqual(reply.results, [
    { ok: true, data: { written: "src/new/a.ts" } },
    { ok: false, error: "PATH_DENIED" },
  ]);
  assert.deepEqual(reply.changedFiles, { "src/new/a.ts": content });
});
