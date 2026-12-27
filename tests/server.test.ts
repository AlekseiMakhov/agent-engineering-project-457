import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { githubSchema } from "../src/github.ts";
import { publishIssue } from "../src/issue.ts";
import { takeSecrets } from "../src/secrets.ts";
import { createApp } from "../src/server.ts";
import { incidentKey } from "../src/domain.ts";
import { files, makeEnvironment, makeEvent, makeReport } from "./helpers.ts";

async function listen(t: TestContext, server: ReturnType<typeof createServer>): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

test("HTTP: готовность, инструменты и отказы", async (t) => {
  const base = await listen(t, createApp(makeEnvironment(t)));
  assert.equal((await fetch(`${base}/health`)).status, 200);
  const post = async (body: string) =>
    (await fetch(`${base}/check`, { method: "POST", body })).json() as Promise<
      Record<string, unknown>
    >;

  const reply = await post(
    JSON.stringify({
      operation: "tools",
      repository: { files },
      event: { event_id: "e1", tags: { route: "/api/search" } },
      calls: [
        { id: "1", name: "read_file", arguments: { path: "public/api.js", from: 1, to: 2 } },
        { id: "2", name: "write_file", arguments: { path: ".github/x.yml", content: "" } },
      ],
    }),
  );
  const results = reply.results as { ok: boolean }[];
  assert.deepEqual(
    results.map((item) => item.ok),
    [true, false],
  );
  assert.deepEqual(reply.changedFiles, {});
  assert.match(String(reply.baseSha), /^[\da-f]{40}$/);

  assert.equal((await post('{"operation":"none"}')).error, "UNKNOWN_OPERATION");
  assert.equal((await post('{"operation":"tools"}')).error, "INVALID_INPUT");
  assert.equal((await post("{")).error, "INVALID_JSON");
  assert.equal((await post("x".repeat(4 * 1024 * 1024 + 1))).error, "INPUT_LIMIT");
});

test("пути из files не выходят за пределы копии", async (t) => {
  const base = await listen(t, createApp(makeEnvironment(t)));
  for (const path of ["../x", "/x", ".git/config", "src/.env", "node_modules/a.js"]) {
    const body = JSON.stringify({
      operation: "tools",
      repository: { files: { [path]: "" } },
      event: makeEvent(),
      calls: [],
    });
    const reply = await (await fetch(`${base}/check`, { method: "POST", body })).json();
    assert.deepEqual(reply, { error: "PATH_DENIED", detail: path });
  }
});

test("настоящий токен не уходит на подставной адрес", async (t) => {
  const seen: (string | undefined)[] = [];
  const server = createServer((request, response) => {
    seen.push(request.headers.authorization);
    const body = `<!-- incident-key:${incidentKey(makeEvent())} -->`;
    const issue = { number: 1, html_url: "http://issue", body };
    // До создания список пуст, после создания issue в нём видно.
    const list = seen.length === 1 ? [] : [issue];
    response.end(JSON.stringify(request.method === "GET" ? list : issue));
  });
  const apiBase = await listen(t, server);
  await publishIssue({
    report: makeReport(),
    evidence: [
      { id: "event:e1", kind: "event", value: makeEvent() },
      { id: "source:a", kind: "source", value: {} },
    ],
    incidentKey: incidentKey(makeEvent()),
    github: githubSchema.parse({ repository: "student/incident-lab", apiBase }),
    token: "secret-token",
  });
  assert.deepEqual(seen, [undefined, undefined, undefined]);
});

test("ключи забираются из окружения", () => {
  const env = { MODEL_API_KEY: "a", GITHUB_TOKEN: " b ", MODEL_BASE_URL: "", PATH: "/bin" };
  assert.deepEqual(takeSecrets(env), { modelKey: "a", modelBaseUrl: undefined, githubToken: "b" });
  assert.deepEqual(env, { PATH: "/bin" });
});
