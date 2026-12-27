import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { readTestReport } from "../src/application.ts";
import { applicationEnvironment, runCommand } from "../src/process.ts";
import { temporaryDirectory } from "./helpers.ts";

const isAlive = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

test("команды приложения не видят ключей и личных настроек", async (t) => {
  const home = temporaryDirectory(t);
  process.env.OPENAI_API_KEY = "secret-key";
  process.env.GITHUB_TOKEN = "secret-token";
  t.after(() => {
    delete process.env.OPENAI_API_KEY;
    delete process.env.GITHUB_TOKEN;
  });
  const { code, output } = await runCommand("env", [], {
    cwd: home,
    env: applicationEnvironment(home),
  });
  assert.equal(code, 0);
  assert.ok(!output.includes("secret"));
  const names = output
    .trim()
    .split("\n")
    .map((line) => line.split("=")[0]);
  assert.deepEqual(names.toSorted(), ["CI", "HOME", "LANG", "NO_COLOR", "PATH", "TMPDIR"]);
});

test("по времени и при остановке этапа завершается вся группа процессов", async (t) => {
  const cwd = temporaryDirectory(t);
  // Оболочка игнорирует SIGTERM, а её потомок печатает свой pid и ждёт.
  const script = "trap '' TERM; sleep 60 & echo $!; wait; sleep 60";
  const options = { cwd, env: applicationEnvironment(cwd) };
  const started = Date.now();
  const results = await Promise.all([
    runCommand("sh", ["-c", script], { ...options, timeoutMs: 200 }),
    runCommand("sh", ["-c", script], { ...options, signal: AbortSignal.timeout(200) }),
  ]);
  assert.ok(Date.now() - started < 10_000);
  await sleep(100);
  for (const result of results) {
    assert.equal(result.stopped, true);
    assert.equal(isAlive(Number(result.output.trim())), false);
  }
});

test("процесс, оставленный завершившейся командой, тоже останавливается", async (t) => {
  const cwd = temporaryDirectory(t);
  const { code, output } = await runCommand("sh", ["-c", "sleep 60 & echo $!"], {
    cwd,
    env: applicationEnvironment(cwd),
  });
  await sleep(100);
  assert.equal(code, 0);
  assert.equal(isAlive(Number(output.trim())), false);
});

const suite = (assertions: object[], message = "") => ({
  testResults: [{ status: "failed", message, assertionResults: assertions }],
});
const failed = (message: string) => ({ status: "failed", failureMessages: [message] });

test("падением считается только выполненный тест с ненулевым кодом", () => {
  const behaviour = suite([failed("AssertionError: expected 500 to be 200")]);
  assert.equal(readTestReport(behaviour, 1).failedOnBase, true);
  assert.equal(readTestReport(behaviour, 0).failedOnBase, false);
  assert.equal(readTestReport(behaviour, null).failedOnBase, false);
  assert.equal(readTestReport(undefined, 1).failedOnBase, false);
  assert.equal(
    readTestReport({ ...behaviour, numRuntimeErrorTestSuites: 1 }, 1).failedOnBase,
    false,
  );
});

test("ошибка импорта и сбой подготовки не подтверждают дефект", () => {
  const cases = [
    suite([], "Cannot find module '../src/nope.ts'"),
    suite([failed("Error: Cannot find module '/src/nope.ts'")]),
    suite([failed("SyntaxError: module does not provide an export named 'x'")]),
    suite([{ status: "skipped", failureMessages: [] }], "Server startup timed out"),
  ];
  for (const report of cases) {
    const { failedOnBase, runtimeErrors } = readTestReport(report, 1);
    assert.deepEqual([failedOnBase, runtimeErrors], [false, 1]);
  }
});
