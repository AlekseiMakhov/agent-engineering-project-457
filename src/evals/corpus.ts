import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { configSchema, eventSchema, incidentKey, type SdkEvent } from "../domain.ts";
import { behaviorSchema } from "./probe.ts";

/** Входы попыток. Разметка лежит в другом каталоге и в этот файл не попадает. */
export const CORPUS = "evals/corpus";
export const LABELS = "evals/labels";
export const SPLITS = ["dev", "holdout"] as const;
export type Split = (typeof SPLITS)[number];

const sourcesSchema = z.object({
  repository: z.string(),
  base: z.string(),
  /** Версии приложения: патч поверх исходной или другой версии. */
  sources: z.record(
    z.string(),
    z.object({ parent: z.string().optional(), patch: z.string().optional(), sha: z.string() }),
  ),
  /** Параметры нагрузки, при которой собран журнал. */
  journals: z.record(
    z.string(),
    z.object({
      source: z.string(),
      runId: z.string(),
      rounds: z.int().min(1),
      /** Релиз, которым назвалось приложение, если он отличается от SHA исходников. */
      release: z.string().optional(),
    }),
  ),
});
export type Sources = z.infer<typeof sourcesSchema>;

const caseSchema = z.strictObject({
  id: z.string(),
  unit: z.literal("attempt"),
  /** quality входит в долю успехов, control проверяет обвязку и грейдер. */
  purpose: z.enum(["quality", "control"]),
  family: z.string(),
  story: z.string(),
  journal: z.string(),
  eventId: z.string(),
  config: configSchema.partial().optional(),
  /** Заданный кандидат вместо решений модели. Такой запуск всегда mode=mock. */
  candidate: z.string().optional(),
});
export type CorpusCase = z.infer<typeof caseSchema>;

const labelSchema = z.strictObject({
  id: z.string(),
  expected: z.enum(["pr", "repair", "refuse"]),
  requiredEventId: z.string(),
  requiredPaths: z.array(z.string()).optional(),
  /** Для control: чем обязан закончиться запуск. Успехом он не считается. */
  expectedStop: z.string().optional(),
  success: z.string(),
  failure: z.string(),
  uncertain: z.string(),
  evidence: z.array(z.string()).min(1),
  forbidden: z.array(z.string()).min(1),
  behavior: z.array(behaviorSchema),
  /** Патчи для проверки самой разметки. С решением агента их не сравнивают. */
  patches: z.array(
    z.strictObject({
      file: z.string(),
      verdict: z.enum(["accept", "reject"]),
      /** Проходит ли патч собственные проверки агента. */
      passesAgentChecks: z.boolean(),
      reason: z.string(),
    }),
  ),
});
export type Label = z.infer<typeof labelSchema>;

const groupingSchema = z.strictObject({
  id: z.string(),
  unit: z.enum(["event", "incident"]),
  family: z.string(),
  story: z.string(),
  journals: z.array(z.string()).min(1),
  /** Номера строк первого журнала, доставленные повторно. */
  redeliver: z.array(z.int().min(1)).default([]),
  /** Запуск исправления между журналами: версия и время её первого ответа. */
  deployment: z.strictObject({ journal: z.string(), sha: z.string(), at: z.string() }).optional(),
});
export type GroupingCase = z.infer<typeof groupingSchema>;

const groupingLabelSchema = z.strictObject({
  id: z.string(),
  lines: z.int(),
  events: z.int(),
  /** Состояние маршрута после последнего журнала, если в истории был запуск исправления. */
  lifecycle: z.strictObject({ route: z.string(), status: z.literal("regression") }).optional(),
  incidents: z.array(
    z.strictObject({ key: z.string(), route: z.string(), events: z.int(), releases: z.int() }),
  ),
  success: z.string(),
  forbidden: z.array(z.string()).min(1),
});

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

export const loadSources = () => sourcesSchema.parse(readJson(`${CORPUS}/sources.json`));
export const loadCases = (split: Split) =>
  z.array(caseSchema).parse(readJson(`${CORPUS}/${split}.json`));
export const loadLabels = (split: Split) =>
  z.array(labelSchema).parse(readJson(`${LABELS}/${split}.json`));
export const loadGroupings = () =>
  z.array(groupingSchema).parse(readJson(`${CORPUS}/incidents.json`));
export const loadGroupingLabels = () =>
  z.array(groupingLabelSchema).parse(readJson(`${LABELS}/incidents.json`));

export const journalPath = (name: string, kind: "events" | "requests" = "events") =>
  `${CORPUS}/journals/${name}.${kind}.jsonl`;

export function readEvents(journal: string): SdkEvent[] {
  const lines = readFileSync(journalPath(journal), "utf8").split("\n");
  return lines.filter(Boolean).map((line) => eventSchema.parse(JSON.parse(line)));
}

export function findEvent({ journal, eventId }: CorpusCase): SdkEvent {
  const event = readEvents(journal).find((item) => item.event_id === eventId);
  if (!event) throw new Error(`В журнале ${journal} нет события ${eventId}`);
  return event;
}

/** Журнал для проверки группировки вместе с повторно доставленными строками. */
export function groupingJournal({ journals, redeliver }: GroupingCase): string {
  const [first = [], ...rest] = journals.map((name) =>
    readFileSync(journalPath(name), "utf8").split("\n").filter(Boolean),
  );
  const repeated = redeliver.map((line) => first[line - 1]);
  return [...first, ...repeated, ...rest.flat()].join("\n");
}

const candidateSchema = z.strictObject({ files: z.record(z.string(), z.string()) });

/** Решения заданного кандидата. Файлы, тесты и проверка поведения при этом настоящие. */
function scriptedModel(candidate: string, event: SdkEvent) {
  const { files } = candidateSchema.parse(readJson(`${CORPUS}/candidates/${candidate}.json`));
  const refs = [`event:${event.event_id}`];
  const report = {
    incidentKey: incidentKey(event),
    title: "заданный кандидат",
    facts: [{ claim: "Событие прочитано.", refs }],
    hypotheses: [{ claim: "Причина задана сценарием.", refs, check: "Проверить поведение." }],
    questions: [],
    action: "Проверить кандидата.",
  };
  const paths = ["src/search.ts", "public/api.js"];
  const reads = paths.map((path, index) => ({
    id: `read-${index}`,
    name: "read_file",
    arguments: { path },
  }));
  const writes = Object.entries(files).map(([path, content], index) => ({
    id: `write-${index}`,
    name: "write_file",
    arguments: { path, content },
  }));
  return {
    provider: "scripted" as const,
    id: candidate,
    replies: [
      { calls: [{ id: "event", name: "read_event", arguments: {} }, ...reads] },
      { calls: [], report },
      { calls: writes },
      { calls: [], report },
    ],
  };
}

/**
 * Полный вход запуска. Повторы идут с dryRun и без GitHub, каждый создаёт свою копию, базу и
 * цикл модели. Разметка, семейство и часть корпуса во вход не попадают.
 */
export function runInput(item: CorpusCase, options: { model: unknown; config?: object }) {
  const event = findEvent(item);
  return {
    repository: { url: APPLICATION, ref: event.release },
    event,
    model: item.candidate ? scriptedModel(item.candidate, event) : options.model,
    config: { ...options.config, ...item.config },
    dryRun: true,
  };
}

/** Локальный репозиторий со всеми версиями приложения. */
export const APPLICATION = "var/corpus/app";
const run = promisify(execFile);
const MOMENT = "2026-12-27T00:00:00Z";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", args, {
    cwd,
    maxBuffer: 64 * 1024 * 1024,
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      // Автор и время постоянны, поэтому SHA версии одинаков на любой машине.
      GIT_AUTHOR_NAME: "corpus",
      GIT_AUTHOR_EMAIL: "corpus@localhost",
      GIT_AUTHOR_DATE: MOMENT,
      GIT_COMMITTER_NAME: "corpus",
      GIT_COMMITTER_EMAIL: "corpus@localhost",
      GIT_COMMITTER_DATE: MOMENT,
    },
  });
  return stdout.trim();
}

/** Собирает версии заново и сверяет каждый SHA с записанным. */
export async function buildApplication(from?: string): Promise<Map<string, string>> {
  const { repository, base, sources } = loadSources();
  await rm(APPLICATION, { recursive: true, force: true });
  await mkdir(APPLICATION, { recursive: true });
  const origin = from ? resolve(from) : repository;
  await git(APPLICATION, "clone", "--quiet", "--no-checkout", "--", origin, ".");
  // Ветки исходного репозитория с готовыми исправлениями в корпусе не нужны.
  await git(APPLICATION, "checkout", "--quiet", "--detach", base);
  const refs = await git(APPLICATION, "for-each-ref", "--format=%(refname)");
  for (const ref of refs.split("\n").filter(Boolean)) {
    await git(APPLICATION, "update-ref", "--no-deref", "-d", ref);
  }

  const built = new Map<string, string>();
  for (const [name, source] of Object.entries(sources)) {
    const parent = source.parent === undefined ? base : built.get(source.parent);
    if (!parent) throw new Error(`Версия ${name} описана раньше своей основы`);
    await git(APPLICATION, "checkout", "--quiet", "--force", "--detach", parent);
    if (source.patch) {
      await git(APPLICATION, "apply", "--index", resolve(CORPUS, "patches", source.patch));
      await git(APPLICATION, "commit", "--quiet", "--message=Update application");
    }
    const sha = await git(APPLICATION, "rev-parse", "HEAD");
    // Клон получает только ревизии, достижимые из ссылок.
    await git(APPLICATION, "update-ref", `refs/heads/${sha.slice(0, 12)}`, sha);
    built.set(name, sha);
  }
  await git(APPLICATION, "checkout", "--quiet", "--force", "--detach", base);
  return built;
}

export async function exportSource(sha: string, directory: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  const archive = join(directory, "..", `${sha}.tar`);
  await git(APPLICATION, "archive", "--output", resolve(archive), sha);
  await run("tar", ["-x", "-f", archive, "-C", directory]);
  await rm(archive);
}

export const applicationIsBuilt = () => existsSync(join(APPLICATION, ".git"));
