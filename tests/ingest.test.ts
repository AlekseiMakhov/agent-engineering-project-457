import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { check } from "../src/check.ts";
import { incidentKey } from "../src/domain.ts";
import { ingest, latestEvent } from "../src/ingest.ts";
import { makeEnvironment, makeEvent } from "./helpers.ts";

const jsonl = (...events: unknown[]) => events.map((event) => JSON.stringify(event)).join("\n");

test("ответ совпадает с примером из контракта", async (t) => {
  const contract = readFileSync(new URL("../docs/contracts.md", import.meta.url), "utf8");
  const [request, response] = [...contract.matchAll(/```json\n(.*?)```/gs)].map((match) =>
    JSON.parse(match[1]!),
  );
  assert.equal(request.operation, "ingest");
  assert.deepEqual(await check(request, makeEnvironment(t)), response);
});

test("повторы одной ошибки объединяются, один event_id учитывается один раз", () => {
  const second = makeEvent({ event_id: "e2", release: "f".repeat(40) });
  const { incidents, rejected } = ingest(jsonl(makeEvent(), second, makeEvent()));
  assert.equal(incidents.length, 1);
  assert.deepEqual(
    incidents[0]!.events.map((event) => event.event_id),
    ["e1", "e2"],
  );
  assert.deepEqual(rejected, []);
});

test("разные места и маршруты дают разные инциденты", () => {
  const cart = makeEvent({ event_id: "e2", tags: { route: "/api/cart" } });
  const { incidents } = ingest(jsonl(makeEvent(), cart));
  assert.deepEqual(
    incidents.map((incident) => incident.route),
    ["/api/search", "/api/cart"],
  );
});

test("повреждённые строки видны по номерам и не мешают остальным", () => {
  const text = [
    '{"event_id": "обрыв',
    JSON.stringify(makeEvent()),
    "",
    '{"event_id":"e3","tags":{"route":"/x"}}',
    "null",
    JSON.stringify(makeEvent({ event_id: "e2" })),
  ].join("\r\n");
  const { incidents, rejected } = ingest(text);
  assert.equal(incidents[0]!.events.length, 2);
  assert.deepEqual(rejected, [
    { line: 1, error: "INVALID_JSON" },
    { line: 4, error: "INVALID_EVENT" },
    { line: 5, error: "INVALID_EVENT" },
  ]);
});

test("события отбираются по запуску и релизу", () => {
  const release = "f".repeat(40);
  const tags = { route: "/api/search", run_id: "second" };
  const text = jsonl(
    makeEvent(),
    makeEvent({ event_id: "e2", tags }),
    makeEvent({ event_id: "e3", tags, release }),
  );
  const idsOf = (filters: object) =>
    ingest(text, filters).incidents.flatMap((item) => item.events.map((event) => event.event_id));
  assert.deepEqual(idsOf({ runId: "second" }), ["e2", "e3"]);
  assert.deepEqual(idsOf({ runId: "second", release }), ["e3"]);
  assert.deepEqual(idsOf({ runId: "none" }), []);
});

test("последнее событие выбирается при любом формате времени", () => {
  const text = jsonl(
    makeEvent({ event_id: "new", timestamp: "2026-12-27T00:00:00Z" }),
    makeEvent({ event_id: "old", timestamp: 1_793_000_000 }),
  );
  const [incident] = ingest(text).incidents;
  assert.equal(latestEvent(incident!).event_id, "new");
  assert.equal(incident!.key, incidentKey(makeEvent()));
});
