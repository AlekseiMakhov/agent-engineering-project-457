import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { incidentKey } from "../src/domain.ts";
import { githubSchema } from "../src/github.ts";
import { publishIssue } from "../src/issue.ts";
import { makeEvent, makeReport } from "./helpers.ts";

type Item = { number: number; html_url: string; body: string; state: string; visibleAt: number };

/** GitHub показывает новое issue в списке не сразу, поэтому сервер скрывает его на `lagMs`. */
async function startLaggingGitHub(t: TestContext, options: { lagMs: number; lost?: number }) {
  const issues: Item[] = [];
  let lost = options.lost ?? 0;
  const server = createServer(async (request, response) => {
    const direct = /\/issues\/(\d+)$/.exec(request.url ?? "");
    if (direct) {
      // Прямой запрос видит issue сразу, в отличие от списка.
      const item = issues.find(({ number }) => number === Number(direct[1]));
      response.statusCode = item ? 200 : 404;
      return response.end(JSON.stringify(item ?? { message: "Not Found" }));
    }
    if (request.method === "GET") {
      const visible = issues.filter((item) => item.visibleAt <= Date.now());
      return response.end(JSON.stringify(visible.toReversed()));
    }
    const chunks: Buffer[] = [];
    for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk);
    const { body } = JSON.parse(Buffer.concat(chunks).toString()) as { body: string };
    const number = issues.length + 1;
    const visibleAt = Date.now() + options.lagMs;
    issues.push({ number, html_url: `http://issue/${number}`, body, state: "open", visibleAt });
    if (lost > 0) {
      lost -= 1;
      response.statusCode = 502;
    }
    return response.end(JSON.stringify(issues.at(-1)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const publish = (knownNumber?: number) =>
    publishIssue({
      knownNumber,
      report: makeReport(),
      evidence: [
        { id: "event:e1", kind: "event", value: makeEvent() },
        { id: "source:a", kind: "source", value: {} },
      ],
      incidentKey: incidentKey(makeEvent()),
      github: githubSchema.parse({ repository: "student/incident-lab", apiBase }),
    });
  return { issues, publish };
}

test("повтор сразу после создания находит прежнее issue, хотя список отстаёт", async (t) => {
  const { issues, publish } = await startLaggingGitHub(t, { lagMs: 1500 });
  const first = await publish();
  assert.deepEqual(await publish(), first);
  assert.equal(issues.length, 1);
});

test("потерянный ответ при отстающем списке не создаёт дубль", async (t) => {
  const { issues, publish } = await startLaggingGitHub(t, { lagMs: 1500, lost: 1 });
  assert.equal((await publish()).issueNumber, 1);
  assert.equal(issues.length, 1);
});

test("из нескольких issue с ключом выбирается открытое с меньшим номером", async (t) => {
  const { issues, publish } = await startLaggingGitHub(t, { lagMs: 0 });
  await publish();
  const [item] = issues as [Item];
  item.state = "closed";
  issues.push({ ...item, number: 2, state: "open" }, { ...item, number: 3, state: "open" });
  assert.equal((await publish()).issueNumber, 2);
});

test("сохранённый номер находит issue, которого ещё нет в списке", async (t) => {
  const { issues, publish } = await startLaggingGitHub(t, { lagMs: 0 });
  await publish();
  issues[0]!.visibleAt = Infinity;
  assert.equal((await publish(1)).issueNumber, 1);
  assert.equal(issues.length, 1);
});

test("сохранённый номер чужого или удалённого issue не используется", async (t) => {
  const { issues, publish } = await startLaggingGitHub(t, { lagMs: 0 });
  issues.push({ number: 1, html_url: "", body: "другая задача", state: "open", visibleAt: 0 });
  assert.equal((await publish(1)).issueNumber, 2);
  issues.length = 0;
  assert.equal((await publish(2)).issueNumber, 1);
});
