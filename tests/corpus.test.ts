import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { incidentKey } from "../src/domain.ts";
import {
  CORPUS,
  findEvent,
  groupingJournal,
  journalPath,
  LABELS,
  loadCases,
  loadGroupingLabels,
  loadGroupings,
  loadLabels,
  loadSources,
  readEvents,
  runInput,
  SPLITS,
} from "../src/evals/corpus.ts";
import { behaves, matches, type ProbeResult } from "../src/evals/probe.ts";
import { ingest } from "../src/ingest.ts";
import { inputSchema } from "../src/workflow.ts";

const { sources, journals } = loadSources();
const model = { provider: "openai", id: "any" };
const listFiles = (root: string) =>
  readdirSync(root, { recursive: true, encoding: "utf8" })
    .map((path) => join(root, path))
    .filter((path) => statSync(path).isFile());

describe("корпус", () => {
  test("родственные случаи не попадают в обе части", () => {
    const [dev, holdout] = SPLITS.map((split) => {
      const cases = loadCases(split);
      return {
        families: cases.map((item) => item.family),
        stories: cases.map((item) => item.story),
        sources: cases.map((item) => journals[item.journal]!.source),
        incidents: cases.map((item) => incidentKey(findEvent(item))),
        events: cases.map((item) => item.eventId),
      };
    });
    for (const kind of ["families", "stories", "sources", "incidents", "events"] as const) {
      const shared = dev![kind].filter((value) => holdout![kind].includes(value));
      assert.deepEqual(shared, [], kind);
    }
    const groups = loadGroupings();
    for (const { family, story, journals: used } of groups) {
      assert.ok(!holdout!.families.includes(family));
      assert.ok(!holdout!.stories.includes(story));
      assert.ok(used.every((name) => !holdout!.sources.includes(journals[name]!.source)));
    }
  });

  test("у каждого случая есть своя разметка", () => {
    const ids: string[] = [];
    for (const split of SPLITS) {
      const cases = loadCases(split);
      const labels = loadLabels(split);
      assert.deepEqual(
        cases.map((item) => item.id),
        labels.map((label) => label.id),
      );
      for (const [index, item] of cases.entries()) {
        const label = labels[index]!;
        assert.equal(label.requiredEventId, item.eventId);
        // Контрольный случай задаёт точный исход, обычный требует независимого поведения.
        assert.equal(label.expectedStop !== undefined, item.purpose === "control", item.id);
        if (item.purpose === "quality") {
          assert.ok(label.behavior.some((behavior) => behavior.role === "neighbour"));
          assert.equal(
            label.behavior.some((behavior) => behavior.role === "target"),
            label.expected !== "refuse",
          );
        }
      }
      ids.push(...cases.map((item) => item.id));
    }
    assert.equal(new Set(ids).size, ids.length);
  });

  test("события записаны при указанной нагрузке на указанной версии", () => {
    for (const [name, { source, runId, rounds, release }] of Object.entries(journals)) {
      const expected = release ?? sources[source]!.sha;
      const events = readEvents(name);
      assert.ok(events.length > 0);
      for (const event of events) {
        assert.deepEqual([event.release, event.tags.run_id], [expected, runId]);
      }
      const requests = readFileSync(journalPath(name, "requests"), "utf8").trim().split("\n");
      assert.equal(requests.length, rounds * 5, name);
    }
  });

  test("вход попытки не содержит разметки и сведений о корпусе", () => {
    for (const split of SPLITS) {
      const labels = loadLabels(split);
      for (const [index, item] of loadCases(split).entries()) {
        const input = runInput(item, { model });
        const keys = ["config", "dryRun", "event", "model", "repository"];
        assert.deepEqual(Object.keys(input).toSorted(), keys);
        assert.equal(inputSchema.parse(input).dryRun, true);
        const { model: chosen, ...rest } = input;
        assert.equal((chosen as typeof model).provider === "scripted", Boolean(item.candidate));
        const text = JSON.stringify(rest);
        const { success, failure, behavior } = labels[index]!;
        const hidden = [success, failure, LABELS, CORPUS, item.id, "holdout"];
        for (const value of [...hidden, ...behavior.map((entry) => entry.name)]) {
          assert.ok(!text.includes(value), `${item.id}: ${value}`);
        }
      }
    }
  });

  test("повтор события и регрессия не создают новых инцидентов", () => {
    const labels = new Map(loadGroupingLabels().map((label) => [label.id, label]));
    const groups = loadGroupings();
    assert.equal(groups.length, labels.size);
    for (const group of groups) {
      const label = labels.get(group.id)!;
      const text = groupingJournal(group);
      const { incidents, rejected } = ingest(text);
      assert.deepEqual(rejected, []);
      assert.equal(text.split("\n").length, label.lines);
      const events = incidents.flatMap((incident) => incident.events);
      assert.equal(events.length, label.events);
      assert.deepEqual(
        incidents.map(({ key, route, events: own }) => ({
          key,
          route,
          events: own.length,
          releases: new Set(own.map((event) => event.release)).size,
        })),
        label.incidents,
      );
    }
  });

  test("ошибка вернулась после запуска исправления и успешных запросов", () => {
    const group = loadGroupings().find((item) => item.deployment)!;
    const { lifecycle } = loadGroupingLabels().find((item) => item.id === group.id)!;
    const { sha, at, journal } = group.deployment!;
    const requests = group.journals.map((name) =>
      readFileSync(journalPath(name, "requests"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
        .filter((record) => record.path === lifecycle!.route),
    );
    const moment = Date.parse(at);
    const [before, fixed, after] = requests;
    assert.equal(journal, group.journals[1]);
    assert.ok(before!.every((item) => item.status === 500 && Date.parse(item.timestamp) < moment));
    assert.ok(fixed!.every((item) => item.status === 200 && item.release === sha));
    const last = Date.parse(fixed!.at(-1).timestamp);
    assert.ok(after!.every((item) => item.status === 500 && Date.parse(item.timestamp) > last));
  });

  for (const set of ["calibration", "calibration-blind"]) {
    test(`набор ${set} полон, а подмены записаны отдельно от листа`, () => {
      const read = (name: string) => readFileSync(`evals/${set}/${name}`, "utf8");
      const key = JSON.parse(read("key.json")) as { id: string; altered: string | null }[];
      const items = readdirSync(`evals/${set}/items`).map((name) => name.slice(0, -5));
      assert.deepEqual(items.toSorted(), key.map((item) => item.id).toSorted());
      const sheet = read("worksheet.md");
      for (const { id, altered } of key) {
        // Сообщение не называет расследование: журнал тестов не должен раскрывать ответы.
        assert.ok(sheet.includes(`## ${id}\n`), "в листе нет расследования");
        assert.ok(altered === null || !sheet.includes(altered), "лист раскрывает подмену");
      }
    });
  }

  test("в файлах корпуса нет путей компьютера", () => {
    for (const path of listFiles("evals")) {
      assert.doesNotMatch(readFileSync(path, "utf8"), /\/Users\/|\/home\/[a-z]/, path);
    }
  });
});

test("ответ сравнивается по ожидаемым полям, а список целиком", () => {
  assert.ok(matches({ total: 5, id: 1 }, { total: 5 }));
  assert.ok(matches({ products: [{ id: 1, name: "a" }] }, { products: [{ id: 1 }] }));
  assert.ok(!matches({ products: [{ id: 1 }, { id: 2 }] }, { products: [{ id: 1 }] }));
  assert.ok(!matches({ products: [{ id: 1 }] }, { products: [] }));
  assert.ok(!matches("текст", { total: 5 }));
  assert.ok(!matches(null, { total: 5 }));
});

test("наблюдение не влияет на вывод о поведении", () => {
  const result = (role: ProbeResult["role"], passed: boolean) => ({
    name: role,
    role,
    passed,
    status: 200,
    reply: null,
  });
  assert.ok(behaves([result("target", true), result("observation", false)]));
  assert.ok(!behaves([result("target", true), result("neighbour", false)]));
});
