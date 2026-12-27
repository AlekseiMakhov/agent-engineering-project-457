import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { Regression } from "./application.ts";
import { CodeError, describeFailure, type SdkEvent } from "./domain.ts";
import {
  ConflictError,
  createClient,
  NotFoundError,
  plain,
  retry,
  UncertainError,
  type Client,
  type GitHubTarget,
} from "./github.ts";
import type { Report } from "./report.ts";
import type { TreeEntry } from "./repository.ts";
import type { Verification } from "./verify.ts";

const MAX_TITLE = 100;
const PULL_ATTEMPTS = 10;

const commitSchema = z.object({
  sha: z.string(),
  tree: z.object({ sha: z.string() }),
  message: z.string().default(""),
});
const refSchema = z.object({ object: z.object({ sha: z.string() }) });
const pullSchema = z.object({
  number: z.int(),
  html_url: z.string(),
  title: z.string(),
  body: z.string().nullish(),
  head: z.object({ ref: z.string() }),
});

export type PullRequest = {
  prUrl: string;
  prNumber: number;
  branch: string;
  commitSha: string;
  treeSha: string;
};

export type Change = {
  incidentKey: string;
  event: SdkEvent;
  model: string;
  baseSha: string;
  localCommitSha: string;
  treeSha: string;
  entries: TreeEntry[];
  investigation: Report;
  repair: Report;
  baseline: Verification;
  regression: Regression;
  verification: Verification;
};

/**
 * Заголовок коммита и PR в формате Conventional Commits. CI приложения отклоняет прописную
 * первую букву и строку длиннее ста символов, поэтому неподходящий текст модели заменяется.
 */
export function changeTitle(change: Pick<Change, "event" | "repair">): string {
  const text = plain(change.repair.title.replace(/\s+/g, " "))
    .replace(/^(?:fix|feat)(?:\([^)]*\))?:\s*/i, "")
    .replace(/[.\s]+$/, "");
  const title = `fix: ${text.charAt(0).toLowerCase()}${text.slice(1)}`;
  // Слова вроде GET или TypeError нельзя начать со строчной буквы без потери смысла.
  const fits = !/^\p{Lu}/u.test(text) || /^\p{Lu}\p{Ll}*(?:[\s,:;-]|$)/u.test(text);
  if (text !== "" && fits && title.length <= MAX_TITLE) return title;
  const { type, route } = describeFailure(change.event);
  return `fix: устранить ошибку ${type} в ${route}`.slice(0, MAX_TITLE);
}

export const branchName = (incidentKey: string) => `fix/incident-${incidentKey}`;

const baseTrailer = (baseSha: string) => `Base: ${baseSha}`;
export function commitMessage(
  change: Pick<Change, "event" | "repair" | "incidentKey" | "baseSha">,
) {
  const trailers = [`Incident: ${change.incidentKey}`, baseTrailer(change.baseSha)];
  return `${changeTitle(change)}\n\n${trailers.join("\n")}`;
}

function renderPullRequest(change: Change, issueNumber: number): string {
  const { baseline, regression, verification, investigation, repair, event } = change;
  const paths = change.entries.map((entry) => `\`${entry.path}\``);
  const files = regression.testFiles.map((path) => `\`${path}\``).join(", ");
  const failure = describeFailure(event);
  const list = (items: string[]) => items.map((item) => `- ${plain(item)}`);
  const passed = verification.checks.filter((item) => item.passed).length;
  return [
    `Closes #${issueNumber}`,
    "",
    "## Причина",
    "",
    `Запрос к \`${failure.route}\` завершался ошибкой \`${failure.type}: ${failure.message.replaceAll("`", "'")}\`.`,
    "",
    // Главная гипотеза стоит первой, остальные есть в issue.
    ...investigation.hypotheses.slice(0, 1).map((item) => plain(item.claim)),
    "",
    "## Изменение поведения",
    "",
    ...list(repair.facts.map((item) => item.claim)),
    "",
    `Изменённые файлы: ${paths.join(", ")}.`,
    "",
    "## Воспроизведение на исходной версии",
    "",
    `- Исходный SHA: \`${change.baseSha}\``,
    `- Сценарий пользователя: провалено ${baseline.errors} из ${baseline.errors + baseline.successes} запросов`,
    `- Новый тест ${files}: упало случаев ${regression.failedTests}`,
    "",
    "## Проверки исправления",
    "",
    "- Новый тест проходит на исправленной версии",
    "- Все тесты и линтер приложения проходят",
    `- Независимый сценарий на пустой базе: прошло ${passed} из ${verification.checks.length} запросов`,
    `- Проверенный локальный коммит: \`${change.localCommitSha}\``,
    `- Проверенное дерево: \`${change.treeSha}\`, опубликовано без изменений`,
    "",
    "Это локальные проверки. Результат CI этого PR смотрите в его проверках.",
    "",
    "## Риски",
    "",
    `Затронуто поведение \`${failure.route}\` и кода, который использует изменённые файлы. Модель отметила:`,
    "",
    ...(repair.questions.length > 0
      ? list(repair.questions)
      : ["- Дополнительных рисков не названо."]),
    "",
    "## Границы проверки",
    "",
    "- Проверка шла локально на начальных данных, без браузера, нагрузки и рабочих данных.",
    "- Сценарий повторяет только маршрут ошибки, каталог, корзину и заказ с промокодом.",
    "- PR не означает выкладку. Поведение после неё нужно наблюдать отдельно.",
    `- Изменение подготовила модель \`${change.model}\`, перед слиянием его должен прочитать человек.`,
    "",
    "## Как отменить изменение",
    "",
    "Создайте PR с `git revert` коммита, которым это изменение попало в `main`, и выложите прежнюю версию.",
    "Возврат версии не отменяет изменения данных: записи, созданные исправленной версией, останутся в базе.",
    "Перед возвратом проверьте, нужно ли их исправлять.",
    "",
    "---",
    "",
    `Ключ инцидента: \`${change.incidentKey}\`, событие \`${event.event_id}\`.`,
  ].join("\n");
}

const readCommit = async (request: Client, sha: string) =>
  commitSchema.parse(await retry(() => request("GET", `/git/commits/${sha}`)));

async function readBranch(request: Client, branch: string): Promise<string | undefined> {
  try {
    const ref = await retry(() => request("GET", `/git/ref/heads/${branch}`));
    return refSchema.parse(ref).object.sha;
  } catch (error) {
    if (error instanceof NotFoundError) return undefined;
    throw error;
  }
}

/** Создаёт коммит с проверенным деревом. Прежний коммит с тем же деревом используется снова. */
async function publishCommit(
  request: Client,
  change: Change,
  tip: string | undefined,
): Promise<string> {
  const previous = tip === undefined ? undefined : await readCommit(request, tip);
  if (previous?.tree.sha === change.treeSha) return previous.sha;

  const base = await readCommit(request, change.baseSha);
  const tree = z.object({ sha: z.string() }).parse(
    await retry(() =>
      request("POST", "/git/trees", {
        base_tree: base.tree.sha,
        tree: change.entries.map((entry) => ({ ...entry, type: "blob" })),
      }),
    ),
  );
  // Проверки относятся к дереву. Другое дерево публиковать нельзя.
  if (tree.sha !== change.treeSha) {
    throw new CodeError("TREE_MISMATCH", `ожидалось ${change.treeSha}, GitHub собрал ${tree.sha}`);
  }

  // Ветка растёт без force. Если она начата от другой версии, новая база становится вторым
  // родителем, и в PR остаётся только само исправление.
  const sameBase =
    previous?.sha === base.sha || previous?.message.includes(baseTrailer(change.baseSha));
  const parents = previous === undefined ? [base.sha] : [previous.sha];
  if (previous !== undefined && !sameBase) parents.push(base.sha);
  const body = { message: commitMessage(change), tree: tree.sha, parents };
  // Повтор после потерянного ответа оставит лишний коммит без ссылок, он ни на что не влияет.
  return commitSchema.parse(await retry(() => request("POST", "/git/commits", body))).sha;
}

/** Ставит ветку на коммит. Перед каждой попыткой читает её фактическое состояние. */
async function publishBranch(
  request: Client,
  branch: string,
  commitSha: string,
  tip: string | undefined,
): Promise<void> {
  let current = tip;
  await retry(async () => {
    if (current === commitSha) return;
    try {
      if (current === undefined) {
        await request("POST", "/git/refs", { ref: `refs/heads/${branch}`, sha: commitSha });
      } else {
        await request("PATCH", `/git/refs/heads/${branch}`, { sha: commitSha, force: false });
      }
    } catch (error) {
      if (!(error instanceof UncertainError)) throw error;
      current = await readBranch(request, branch);
      if (current !== commitSha) throw error;
    }
  });
}

async function publishPull(
  request: Client,
  github: GitHubTarget,
  branch: string,
  content: { title: string; body: string },
): Promise<z.infer<typeof pullSchema>> {
  const [owner] = github.repository.split("/");
  const query = new URLSearchParams({
    state: "open",
    head: `${owner}:${branch}`,
    base: github.base,
    per_page: "100",
  });
  for (let attempt = 1; ; attempt += 1) {
    const pulls = z.array(pullSchema).parse(await retry(() => request("GET", `/pulls?${query}`)));
    const existing = pulls.find((item) => item.head.ref === branch);
    if (existing) {
      if (existing.title === content.title && existing.body === content.body) return existing;
      const path = `/pulls/${existing.number}`;
      return pullSchema.parse(await retry(() => request("PATCH", path, content)));
    }
    try {
      const body = { ...content, head: branch, base: github.base };
      return pullSchema.parse(await request("POST", "/pulls", body));
    } catch (error) {
      // PR мог появиться, хотя ответ потерян или список его ещё не показывает.
      const created =
        error instanceof UncertainError ||
        (error instanceof ConflictError && /already exists/i.test(error.message));
      if (!created) throw error;
      if (attempt === PULL_ATTEMPTS) throw new CodeError("GITHUB_ERROR", error.message);
      await sleep(Math.min(250 * attempt, 3_000));
    }
  }
}

/** Публикует проверенное дерево: коммит, ветка, PR. Повтор обновляет ту же ветку и тот же PR. */
export async function publishPullRequest(options: {
  change: Change;
  issueNumber: number;
  github: GitHubTarget;
  token?: string | undefined;
}): Promise<PullRequest> {
  const { change, issueNumber, github, token } = options;
  const request = createClient(github, token);
  const branch = branchName(change.incidentKey);
  const tip = await readBranch(request, branch);
  const commitSha = await publishCommit(request, change, tip);
  await publishBranch(request, branch, commitSha, tip);
  const pull = await publishPull(request, github, branch, {
    title: changeTitle(change),
    body: renderPullRequest(change, issueNumber),
  });
  const { treeSha } = change;
  return { prUrl: pull.html_url, prNumber: pull.number, branch, commitSha, treeSha };
}
