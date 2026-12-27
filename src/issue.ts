import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { CodeError, describeFailure, eventSchema, type Evidence } from "./domain.ts";
import {
  assertTarget,
  ATTEMPTS,
  createClient,
  NotFoundError,
  plain,
  retry,
  UncertainError,
  type Client,
  type GitHubTarget,
} from "./github.ts";
import { validateReport, type Report } from "./report.ts";

/** Новое issue появляется в списке GitHub с задержкой в несколько секунд. */
const VISIBILITY_MS = 30_000;
const POLL_MS = 1_000;

export type Issue = { issueUrl: string; issueNumber: number };

const issueSchema = z.object({
  number: z.int(),
  html_url: z.string(),
  body: z.string().nullish(),
  state: z.string().optional(),
  pull_request: z.unknown().optional(),
});

const marker = (key: string) => `<!-- incident-key:${key} -->`;

/** Ищет issue по ключу. При нескольких совпадениях берёт открытое с меньшим номером. */
async function findIssue(request: Client, key: string): Promise<Issue | undefined> {
  const matches: z.infer<typeof issueSchema>[] = [];
  for (let page = 1; ; page += 1) {
    const path = `/issues?state=all&per_page=100&page=${page}`;
    const items = z.array(issueSchema).parse(await retry(() => request("GET", path)));
    matches.push(...items.filter((item) => !item.pull_request && item.body?.includes(marker(key))));
    if (items.length < 100) break;
  }
  const closed = (item: { state?: string | undefined }) => (item.state === "closed" ? 1 : 0);
  const [found] = matches.toSorted((a, b) => closed(a) - closed(b) || a.number - b.number);
  return found && { issueUrl: found.html_url, issueNumber: found.number };
}

/**
 * Проверяет сохранённую ссылку напрямую: этот запрос видит issue раньше списка.
 * Номер из файла не принимается на веру, в issue должен стоять тот же ключ.
 */
async function readKnownIssue(
  request: Client,
  key: string,
  number: number,
): Promise<Issue | undefined> {
  try {
    const item = issueSchema.parse(await retry(() => request("GET", `/issues/${number}`)));
    if (item.pull_request || !item.body?.includes(marker(key))) return undefined;
    return { issueUrl: item.html_url, issueNumber: item.number };
  } catch (error) {
    if (error instanceof NotFoundError) return undefined;
    throw error;
  }
}

/** Ждёт, пока созданное issue станет видно в списке. */
async function waitForIssue(request: Client, key: string): Promise<Issue | undefined> {
  const deadline = Date.now() + VISIBILITY_MS;
  for (;;) {
    const found = await findIssue(request, key);
    if (found || Date.now() >= deadline) return found;
    await sleep(POLL_MS);
  }
}

const sourceSchema = z.object({ path: z.string(), from: z.number(), lines: z.array(z.string()) });

function renderIssue(report: Report, evidence: Evidence[], github: GitHubTarget): string {
  const event = eventSchema.parse(evidence.find((item) => item.kind === "event")?.value);
  const byId = new Map(evidence.map((item) => [item.id, item]));
  const failure = describeFailure(event);

  const link = (id: string): string => {
    const source = sourceSchema.safeParse(byId.get(id)?.value);
    const released = /^[\da-f]{40}$/.test(event.release ?? "");
    if (byId.get(id)?.kind !== "source" || !source.success || !released) return `\`${id}\``;
    const { path, from, lines } = source.data;
    const range = `L${from}-L${from + Math.max(lines.length, 1) - 1}`;
    const url = `https://github.com/${github.repository}/blob/${event.release}/${path}#${range}`;
    return `[\`${id}\`](${url})`;
  };
  const claims = (items: Report["facts"]) =>
    items.map((item) => `- ${plain(item.claim)}\n  - Основания: ${item.refs.map(link).join(", ")}`);
  const section = (title: string, lines: string[]) =>
    lines.length > 0 ? [`## ${title}`, "", ...lines, ""] : [];

  const incomplete = report.decision === "needs_context";
  return [
    ...(incomplete
      ? ["> Данных для вывода о причине не хватило, нужны ответы на вопросы.", ""]
      : []),
    ...section("Событие", [
      `- Событие: \`event:${event.event_id}\``,
      `- Маршрут: \`${failure.route}\``,
      `- Ошибка: \`${failure.type}: ${failure.message.replaceAll("`", "'")}\``,
      `- Место: \`${failure.file}\`, функция \`${failure.function}\``,
      `- Релиз: \`${event.release ?? "неизвестен"}\``,
      `- Запрос: \`${event.tags.request_id ?? "неизвестен"}\`, запуск \`${event.tags.run_id ?? "неизвестен"}\``,
    ]),
    ...section("Факты", claims(report.facts)),
    ...section(
      "Гипотезы",
      report.hypotheses.flatMap((item) => [
        ...claims([item]),
        `  - Проверка: ${plain(item.check)}`,
      ]),
    ),
    ...section(
      "Открытые вопросы",
      report.questions.map((question) => `- ${plain(question)}`),
    ),
    ...section("Предлагаемое действие", [plain(report.action)]),
    // Раздел собирает код, поэтому ссылка на исходники есть, даже если модель её не привела.
    ...section(
      "Прочитанный код",
      evidence.filter((item) => item.kind === "source").map((item) => `- ${link(item.id)}`),
    ),
    "---",
    "",
    `Ключ инцидента: \`${report.incidentKey}\`. Issue создано агентом, выводы нужно проверить.`,
    marker(report.incidentKey),
  ].join("\n");
}

/** Создаёт issue по проверенному отчёту либо возвращает прежнее с тем же ключом. */
export async function publishIssue(options: {
  report: unknown;
  evidence: Evidence[];
  incidentKey: string;
  github: GitHubTarget;
  token?: string | undefined;
  /** Номер issue из прошлого запуска. */
  knownNumber?: number | undefined;
}): Promise<Issue> {
  const { evidence, incidentKey, github, token } = options;
  assertTarget(github, token);
  const verdict = validateReport(options.report, { incidentKey, evidence });
  if (!verdict.ok) throw new CodeError(verdict.code);

  const request = createClient(github, token);
  const body = renderIssue(verdict.report, evidence, github);
  const title = plain(verdict.report.title.replace(/\s+/g, " "));
  const { knownNumber } = options;
  const existing =
    (await findIssue(request, incidentKey)) ??
    (knownNumber && (await readKnownIssue(request, incidentKey, knownNumber)));
  if (existing) return existing;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const created = issueSchema.parse(await request("POST", "/issues", { title, body }));
      // Пока issue не видно в списке, следующий запуск создал бы дубль. Сбой ожидания
      // не отменяет уже созданное issue.
      await waitForIssue(request, incidentKey).catch(() => undefined);
      return { issueUrl: created.html_url, issueNumber: created.number };
    } catch (error) {
      if (!(error instanceof UncertainError)) throw error;
      const saved = await waitForIssue(request, incidentKey);
      if (saved) return saved;
      if (attempt === ATTEMPTS) throw new CodeError("GITHUB_ERROR", error.message);
    }
  }
}
