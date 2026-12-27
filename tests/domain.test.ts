import assert from "node:assert/strict";
import { test } from "node:test";
import { incidentKey, type Evidence } from "../src/domain.ts";
import { validateReport } from "../src/report.ts";
import { makeEvent, makeReport } from "./helpers.ts";

test("ключ совпадает с примером из контракта", () => {
  assert.equal(incidentKey(makeEvent()), "49f826090fbbb527d9218cc6");
});

test("ключ не зависит от id, времени, релиза, меток запроса и номера строки", () => {
  const other = makeEvent({
    event_id: "e2",
    timestamp: "2026-12-27T00:00:00Z",
    release: "f".repeat(40),
    tags: { route: "/api/search", run_id: "second", request_id: "r2" },
  });
  other.exception!.values[0]!.stacktrace!.frames![1]!.lineno = 99;
  assert.equal(incidentKey(other), incidentKey(makeEvent()));
});

test("маршрут, тип и функция дают разные ключи", () => {
  const route = makeEvent({ tags: { route: "/api/cart" } });
  const type = makeEvent();
  type.exception!.values[0]!.type = "TypeError";
  const place = makeEvent();
  place.exception!.values[0]!.stacktrace!.frames![1]!.function = "parse";
  const keys = [makeEvent(), route, type, place].map(incidentKey);
  assert.equal(new Set(keys).size, 4);
});

const event: Evidence = { id: "event:e1", kind: "event", value: makeEvent() };
const source: Evidence = { id: "source:src/search.ts:1-80:abc", kind: "source", value: {} };
const expected = {
  incidentKey: incidentKey(makeEvent()),
  eventId: "e1",
  evidence: [event, source],
};
const codeOf = (report: unknown, overrides = {}) => {
  const verdict = validateReport(report, { ...expected, ...overrides });
  return verdict.ok ? "OK" : verdict.code;
};

test("отчёт с полученными свидетельствами принимается, decision по умолчанию repair", () => {
  const verdict = validateReport(makeReport(), expected);
  assert.ok(verdict.ok);
  assert.equal(verdict.report.decision, "repair");
});

test("нарушения отчёта дают коды контракта", () => {
  const cases: [string, unknown][] = [
    ["INVALID_REPORT", undefined],
    ["INVALID_REPORT", makeReport(undefined, { incidentKey: "other" })],
    ["INVALID_REPORT", makeReport(undefined, { title: "  " })],
    ["INVALID_REPORT", makeReport(undefined, { title: "я".repeat(201) })],
    ["INVALID_REPORT", makeReport(undefined, { decision: "merge" })],
    [
      "INVALID_REPORT",
      makeReport(undefined, { hypotheses: [{ claim: "c", refs: ["event:e1"], check: " " }] }),
    ],
    ["UNKNOWN_EVIDENCE", makeReport(["event:missing"])],
    ["UNKNOWN_EVIDENCE", makeReport([])],
    ["UNKNOWN_EVIDENCE", makeReport(undefined, { facts: [{ claim: " ", refs: ["event:e1"] }] })],
    ["EVENT_EVIDENCE_REQUIRED", makeReport([source.id])],
  ];
  for (const [code, report] of cases) assert.equal(codeOf(report), code);
  assert.equal(codeOf(makeReport(), { evidence: [event] }), "SOURCE_EVIDENCE_REQUIRED");
});

test("при нескольких нарушениях возвращается первый код по порядку", () => {
  const report = makeReport(["event:missing"], { title: "" });
  assert.equal(codeOf(report), "INVALID_REPORT");
  assert.equal(codeOf(makeReport(["event:missing"]), { evidence: [] }), "UNKNOWN_EVIDENCE");
});
