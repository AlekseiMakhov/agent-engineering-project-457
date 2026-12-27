import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { check } from "../src/check.ts";
import { incidentKey } from "../src/domain.ts";
import { repositoryName } from "../src/repository.ts";
import { StateFile } from "../src/state.ts";
import type { RunResult } from "../src/workflow.ts";
import { makeRepairInput } from "./application-fixture.ts";
import {
  files,
  makeEnvironment,
  makeEvent,
  makeReport,
  makeRepository,
  readEvent,
  readSearch,
  startFakeGitHub,
  temporaryDirectory,
} from "./helpers.ts";

const script = [{ calls: [readEvent, readSearch] }, { report: makeReport() }];
const makeInput = (overrides = {}) => ({
  phase: "investigate",
  repository: { files },
  event: makeEvent(),
  model: { provider: "scripted", replies: script },
  ...overrides,
});
const readJson = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const identity = { repository: "student/incident-lab", incidentKey: "k", release: "r" };
const issue = { issueUrl: "http://issue/1", issueNumber: 1 };

test("файл хранит только идентичность, стадию и ссылки", async (t) => {
  const directory = temporaryDirectory(t);
  const path = join(directory, "deep/state.json");
  const state = await StateFile.open(path, identity);
  await state.save("INVESTIGATING", "sha");
  assert.equal(readJson(path).stage, "INVESTIGATING");
  const response = { ...issue, token: "secret", headers: { authorization: "secret" } };
  await state.save("ISSUE_OPENED", "sha", response);
  const { updatedAt, ...saved } = readJson(path);
  assert.ok(Date.parse(updatedAt) > 0);
  assert.deepEqual(saved, {
    ...identity,
    stage: "ISSUE_OPENED",
    baseSha: "sha",
    publication: issue,
  });
  assert.deepEqual(readdirSync(join(directory, "deep")), ["state.json"]);
});

test("новый запуск без публикации не теряет прежнюю ссылку", async (t) => {
  const path = join(temporaryDirectory(t), "state.json");
  await (await StateFile.open(path, identity)).save("ISSUE_OPENED", "sha", issue);
  const next = await StateFile.open(path, { ...identity, repository: "Student/Incident-Lab" });
  assert.deepEqual(next.publication, issue);
  await next.save("INVESTIGATED", "sha");
  assert.deepEqual(readJson(path).publication, issue);
});

test("чужое и повреждённое состояние не используется и не перезаписывается", async (t) => {
  const path = join(temporaryDirectory(t), "state.json");
  await (await StateFile.open(path, identity)).save("ISSUE_OPENED", "sha", issue);
  const before = readFileSync(path, "utf8");
  for (const field of ["repository", "incidentKey", "release"]) {
    const other = StateFile.open(path, { ...identity, [field]: "other" });
    await assert.rejects(other, { code: "STATE_INPUT_MISMATCH" });
  }
  assert.equal(readFileSync(path, "utf8"), before);

  writeFileSync(path, '{"stage":');
  const input = makeInput({ statePath: path });
  const result = (await check({ operation: "run", input }, makeEnvironment(t))) as RunResult;
  assert.equal(result.stop, "STATE_INVALID");
  assert.equal(result.investigation, undefined);
  assert.equal(readFileSync(path, "utf8"), '{"stage":');
});

test("адрес GitHub и имя репозитория дают одно состояние", () => {
  for (const suffix of ["", ".git", "/"]) {
    const url = `https://github.com/student/incident-lab${suffix}`;
    assert.equal(repositoryName({ url }), "student/incident-lab");
  }
  assert.equal(repositoryName({ url: "/tmp/app" }), "/tmp/app");
});

test("неудачный повтор сохраняет ссылку, dryRun не трогает файл", async (t) => {
  const { path } = makeRepository(t);
  const { github, state } = await startFakeGitHub(t, path);
  const statePath = join(temporaryDirectory(t), "state.json");
  const env = makeEnvironment(t);
  const run = async (overrides: object) =>
    (await check(
      { operation: "run", input: makeInput({ github, statePath, ...overrides }) },
      env,
    )) as RunResult;
  await run({});
  const loop = { provider: "scripted", replies: [{ calls: [readEvent] }] };
  assert.equal((await run({ model: loop, config: { maxTurns: 1 } })).stop, "TURN_BUDGET");
  const saved = readJson(statePath);
  assert.deepEqual([saved.stage, saved.publication.issueNumber], ["INVESTIGATING", 1]);

  const before = readFileSync(statePath, "utf8");
  const calls = state.calls.length;
  const dry = await run({ dryRun: true });
  assert.equal(dry.stop, "DRY_RUN");
  assert.equal(dry.investigation?.report?.incidentKey, incidentKey(makeEvent()));
  assert.equal(readFileSync(statePath, "utf8"), before);
  assert.equal(state.calls.length, calls);
});

async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return port;
}

/** Запускает агента отдельным процессом, как это делает `make start`. */
async function startAgent(t: TestContext, cwd: string, store = "") {
  const port = await freePort();
  const main = new URL("../src/main.ts", import.meta.url).pathname;
  const agent = spawn(process.execPath, [main], {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOST: "127.0.0.1",
      PORT: String(port),
      ...(store ? { APP_PNPM_STORE: store } : {}),
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => agent.kill("SIGKILL"));
  await once(agent.stdout, "data");
  return {
    async run(input: object): Promise<RunResult> {
      const body = JSON.stringify({ operation: "run", input });
      const response = await fetch(`http://127.0.0.1:${port}/check`, { method: "POST", body });
      return (await response.json()) as RunResult;
    },
    async stop() {
      agent.kill("SIGTERM");
      await once(agent, "exit");
    },
  };
}

test("потеря ответа, повтор и перезапуск программы оставляют одно issue", async (t) => {
  const { path } = makeRepository(t);
  const { github, state } = await startFakeGitHub(t, path);
  const directory = temporaryDirectory(t);
  const statePath = join(directory, "state.json");
  const input = makeInput({ github, statePath });
  state.faults.push({ method: "POST", path: "/issues", times: 1 });

  const first = await startAgent(t, directory);
  const lost = await first.run(input);
  const repeated = await first.run(input);
  await first.stop();
  const second = await startAgent(t, directory);
  const restarted = await second.run(input);
  await second.stop();

  assert.deepEqual(
    [lost, repeated, restarted].map(({ stop, publication }) => [stop, publication?.issueNumber]),
    Array.from({ length: 3 }, () => ["ISSUE_OPENED", 1]),
  );
  assert.equal(state.issues.length, 1);
  assert.equal(readJson(statePath).publication.issueUrl, lost.publication?.issueUrl);
});

test("прерванный агент не оставляет рабочую копию", async (t) => {
  const directory = temporaryDirectory(t);
  const work = join(directory, "var/work");
  const copies = () => (existsSync(work) ? readdirSync(work) : []);
  const store = resolve(process.env.APP_PNPM_STORE ?? "var/pnpm-store");
  const agent = await startAgent(t, directory, store);
  const interrupted = assert.rejects(agent.run(makeRepairInput([])));
  while (copies().length === 0) await sleep(10);
  await sleep(300);
  await agent.stop();
  await interrupted;
  assert.deepEqual(copies(), []);
});
