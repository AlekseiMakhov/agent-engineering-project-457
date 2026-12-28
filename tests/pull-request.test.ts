import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { grade } from "../src/evals/grade.ts";
import { check } from "../src/check.ts";
import { waitForCi } from "../src/ci.ts";
import { incidentKey } from "../src/domain.ts";
import { githubSchema } from "../src/github.ts";
import { changeTitle, publishPullRequest, type Change } from "../src/pull-request.ts";
import { reportSchema } from "../src/report.ts";
import type { Verification } from "../src/verify.ts";
import type { RunResult } from "../src/workflow.ts";
import {
  applicationFiles,
  fixedApi,
  makeRepairInput,
  regressionTest,
  write,
} from "./application-fixture.ts";
import {
  makeEnvironment,
  makeEvent,
  makeReport,
  makeRepository,
  startFakeGitHub,
  temporaryDirectory,
  writeFiles,
} from "./helpers.ts";

const key = incidentKey(makeEvent());
const BRANCH = `fix/incident-${key}`;
const gitIn = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

const verification = (passed: boolean): Verification => ({
  passed,
  targetPassed: passed,
  controlsPassed: true,
  release: "r",
  runId: "run",
  errors: passed ? 0 : 3,
  successes: passed ? 3 : 0,
  checks: [{ name: "control:catalog", status: 200, passed: true }],
  failures: [],
});

/** Изменение с настоящим деревом Git, но без запуска приложения. */
function makeChange(t: TestContext, path: string, baseSha: string, content: string): Change {
  const entries = [{ path: "public/api.js", mode: "100644", content }];
  const copy = temporaryDirectory(t);
  gitIn(copy, "clone", "--quiet", path, ".");
  gitIn(copy, "checkout", "--quiet", baseSha);
  writeFiles(copy, { "public/api.js": content });
  gitIn(copy, "add", "--all");
  const report = reportSchema.parse(
    makeReport(undefined, { title: "передавать q", questions: ["Есть ли другие клиенты? #4"] }),
  );
  return {
    incidentKey: key,
    event: makeEvent(),
    model: "scripted",
    baseSha,
    localCommitSha: "a".repeat(40),
    treeSha: gitIn(copy, "write-tree"),
    entries,
    investigation: report,
    repair: report,
    baseline: verification(false),
    regression: {
      failedOnBase: true,
      failedTests: 1,
      runtimeErrors: 0,
      testFiles: ["tests/a.test.ts"],
      output: "",
    },
    verification: verification(true),
  };
}

async function setup(t: TestContext) {
  const { path, sha } = makeRepository(t);
  const fake = await startFakeGitHub(t, path);
  const github = githubSchema.parse({ ...fake.github, ciTimeoutMs: 0 });
  const publish = (change: Change) => publishPullRequest({ change, issueNumber: 7, github });
  return { ...fake, github, path, sha, publish };
}

test("PR содержит проверенное дерево, SHA и обязательные разделы", async (t) => {
  const { state, gitDir, path, sha, publish } = await setup(t);
  const change = makeChange(t, path, sha, fixedApi);
  const pull = await publish(change);
  assert.deepEqual(pull, {
    prUrl: state.prs[0]!.html_url,
    prNumber: state.prs[0]!.number,
    branch: BRANCH,
    commitSha: gitIn(gitDir, "rev-parse", BRANCH),
    treeSha: gitIn(gitDir, "rev-parse", `${BRANCH}^{tree}`),
  });
  assert.equal(pull.treeSha, change.treeSha);
  assert.equal(gitIn(gitDir, "rev-parse", `${BRANCH}^`), sha);
  const { title, body } = state.prs[0]!;
  assert.equal(title, "fix: передавать q");
  const lines = body.split("\n");
  const required = ["Closes #7", "## Риски", "## Границы проверки", "## Как отменить изменение"];
  for (const line of required) assert.ok(lines.includes(line), line);
  assert.ok(body.includes(change.treeSha) && body.includes(sha));
  // Упоминание чужой задачи в тексте модели не превращается в ссылку.
  assert.ok(!body.includes("#4"));
});

test("потеря ответа на любой записи и повтор не создают дублей", async (t) => {
  const { state, path, sha, publish } = await setup(t);
  const change = makeChange(t, path, sha, fixedApi);
  for (const target of ["/git/trees", "/git/commits", "/git/refs", "/pulls"]) {
    state.faults.push({ method: "POST", path: target, times: 1 });
  }
  const first = await publish(change);
  assert.equal(state.faults.length, 0);
  const before = state.calls.length;
  assert.deepEqual(await publish(change), first);
  assert.equal(state.prs.length, 1);
  // Дерево то же, поэтому повтор ничего не записывает.
  assert.ok(state.calls.slice(before).every((call) => call.startsWith("GET ")));
});

test("другое исправление обновляет ту же ветку и тот же PR", async (t) => {
  const { state, gitDir, path, sha, publish } = await setup(t);
  const first = await publish(makeChange(t, path, sha, fixedApi));
  const change = makeChange(t, path, sha, `${fixedApi}// второе\n`);
  state.faults.push({ method: "PATCH", path: `/git/refs/heads/${BRANCH}`, times: 1 });
  state.faults.push({ method: "PATCH", path: `/pulls/${first.prNumber}`, times: 1 });
  const second = await publish(change);
  assert.equal(second.prNumber, first.prNumber);
  assert.equal(state.prs.length, 1);
  assert.equal(gitIn(gitDir, "rev-parse", BRANCH), second.commitSha);
  assert.equal(gitIn(gitDir, "log", "-1", "--format=%P", BRANCH), first.commitSha);
  assert.ok(state.prs[0]!.body.includes(change.treeSha));
  assert.ok(!state.prs[0]!.body.includes(first.treeSha));
});

test("дерево, которое отличается от проверенного, не публикуется", async (t) => {
  const { state, path, sha, publish } = await setup(t);
  const change = makeChange(t, path, sha, fixedApi);
  await assert.rejects(publish({ ...change, treeSha: "b".repeat(40) }), { code: "TREE_MISMATCH" });
  assert.deepEqual(state.prs, []);
  assert.ok(!state.calls.includes("POST /git/refs"));
});

test("заголовок подходит под Conventional Commits", () => {
  const titleOf = (title: string) =>
    changeTitle({ event: makeEvent(), repair: reportSchema.parse(makeReport([], { title })) });
  const fallback = "fix: устранить ошибку Error в /api/search";
  const cases = [
    ["Передавать q в поиске.", "fix: передавать q в поиске"],
    ["fix: Передавать\nq", "fix: передавать q"],
    ["searchUrl передаёт q", "fix: searchUrl передаёт q"],
    ["GET /api/search отвечает 500", fallback],
    ["TypeError в корзине", fallback],
    ["я".repeat(120), fallback],
  ];
  for (const [title, expected] of cases) assert.equal(titleOf(title!), expected);
});

test("CI даёт разные статусы и ссылку на проверку", async (t) => {
  const { github, state } = await setup(t);
  const run = (name: string, status: string, conclusion: string | null) => ({
    name,
    status,
    conclusion,
  });
  const success = run("check", "completed", "success");
  const cases = [
    ["success", [success, run("automerge", "completed", "skipped")]],
    ["failure", [run("check", "completed", "failure")]],
    ["failure", [run("check", "in_progress", null), run("lint", "completed", "failure")]],
    ["pending", [run("check", "in_progress", null)]],
    ["pending", [success, run("lint", "queued", null)]],
    ["pending", [run("lint", "completed", "success")]],
    ["pending", []],
  ] as const;
  for (const [expected, runs] of cases) {
    state.checkRuns = [...runs];
    const { ciStatus, ciUrl } = await waitForCi(github, "a".repeat(40), undefined);
    assert.equal(ciStatus, expected);
    assert.equal(ciUrl === undefined, runs.length === 0);
  }
  const unavailable = { ...github, apiBase: `${github.apiBase}/missing` };
  const result = await waitForCi(unavailable, "a".repeat(40), undefined);
  assert.equal(result.ciStatus, "pending");
  assert.match(result.detail!, /404/);
});

test("одна команда доводит событие до PR, а phase=ci дочитывает результат без модели", async (t) => {
  const { path, sha } = makeRepository(t, applicationFiles);
  const { github, state, gitDir } = await startFakeGitHub(t, path);
  const statePath = join(temporaryDirectory(t), "state.json");
  const env = makeEnvironment(t, { githubToken: "secret-token" });
  const input = {
    ...makeRepairInput([
      [write("public/api.js", fixedApi), write("tests/new.test.ts", regressionTest)],
    ]),
    repository: { url: path, ref: sha },
    event: makeEvent({ release: sha }),
    github: { ...github, ciTimeoutMs: 0 },
    statePath,
  };
  const run = async (overrides: object = {}) =>
    (await check({ operation: "run", input: { ...input, ...overrides } }, env)) as RunResult;
  assert.equal((await run({ phase: "ci" })).stop, "STATE_PR_REQUIRED");

  state.checkRuns = [{ name: "check", status: "in_progress", conclusion: null }];
  const pending = await run();
  assert.equal(pending.stop, "CI_PENDING", pending.detail);
  const { publication } = pending;
  assert.equal(publication?.ciStatus, "pending");
  assert.equal(pending.commitSha, publication?.commitSha);
  assert.notEqual(pending.commitSha, pending.localCommitSha);
  assert.equal(gitIn(gitDir, "rev-parse", `${BRANCH}^{tree}`), pending.treeSha);
  assert.ok(state.prs[0]!.body.startsWith(`Closes #${publication?.issueNumber}\n`));

  const calls = state.calls.length;
  state.checkRuns = [{ name: "check", status: "completed", conclusion: "failure" }];
  const failed = await run({ phase: "ci", model: undefined });
  assert.equal(failed.stop, "CI_FAILED");
  assert.equal(failed.investigation, undefined);
  state.checkRuns = [{ name: "check", status: "completed", conclusion: "success" }];
  const passed = await run({ phase: "ci" });
  assert.deepEqual([passed.stop, passed.commitSha], ["PR_OPENED", pending.commitSha]);
  // Полная запись публикации проходит независимый грейдер, но подставная модель не успех.
  const published = { ...pending, stop: passed.stop, publication: passed.publication };
  const label = { expected: "pr" as const, repository: github.repository };
  assert.deepEqual(grade(published, label).reasons, ["eligible:NOT_LIVE"]);
  assert.equal(grade({ ...published, mode: "live" }, label).success, true);
  assert.deepEqual(
    new Set(state.calls.slice(calls)),
    new Set([`GET /commits/${pending.commitSha}/check-runs`]),
  );

  const saved = JSON.parse(readFileSync(statePath, "utf8"));
  assert.deepEqual([saved.stage, saved.baseSha], ["PR_OPENED", sha]);
  assert.deepEqual(saved.publication, passed.publication);
  assert.equal(saved.publication.ciStatus, "success");

  const repeated = await run();
  assert.equal(repeated.stop, "PR_OPENED");
  assert.equal(repeated.publication?.prNumber, publication?.prNumber);
  assert.equal(repeated.commitSha, pending.commitSha);
  assert.deepEqual([state.issues.length, state.prs.length], [1, 1]);
  assert.ok(!JSON.stringify([saved, repeated]).includes("secret-token"));
});

test("режим files публикуется в сервис, которому SHA копии неизвестен", async (t) => {
  const { path } = makeRepository(t, applicationFiles);
  const { github, state } = await startFakeGitHub(t, path, { unknownCommitsAsBase: true });
  const input = makeRepairInput(
    [[write("public/api.js", fixedApi), write("tests/new.test.ts", regressionTest)]],
    { github },
  );
  state.faults.push({ method: "POST", path: "/issues" }, { method: "POST", path: "/pulls" });
  const result = (await check({ operation: "run", input }, makeEnvironment(t))) as RunResult;
  assert.equal(result.stop, "PR_OPENED", result.detail);
  assert.deepEqual([state.issues.length, state.prs.length], [1, 1]);
  assert.ok(state.prs[0]!.body.includes(result.baseSha!));
});

test("непроверенное исправление не создаёт PR, но сохраняет issue", async (t) => {
  const { path } = makeRepository(t, applicationFiles);
  const { github, state } = await startFakeGitHub(t, path, { unknownCommitsAsBase: true });
  const input = makeRepairInput([[write("tests/new.test.ts", regressionTest)]], { github });
  const result = (await check({ operation: "run", input }, makeEnvironment(t))) as RunResult;
  assert.equal(result.stop, "CHECKS_FAILED");
  assert.deepEqual([state.issues.length, state.prs.length], [1, 0]);
  assert.ok(!state.calls.some((call) => call.includes("/git/")));
});
