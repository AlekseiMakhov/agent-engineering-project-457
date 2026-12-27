import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { CodeError } from "./domain.ts";

const LIVE_API = "https://api.github.com";
const TEMPLATE = "hexlet-components/incident-lab";
export const ATTEMPTS = 3;

export const githubSchema = z.object({
  repository: z.string(),
  base: z.string().default("main"),
  apiBase: z.url().default(LIVE_API),
  ciTimeoutMs: z.int().min(0).default(300_000),
});
export type GitHubTarget = z.infer<typeof githubSchema>;

const apiBase = (github: GitHubTarget) => github.apiBase.replace(/\/+$/, "");
export const isLiveGitHub = (github: GitHubTarget) => apiBase(github) === LIVE_API;

/** Проверяет адрес публикации до любых запросов. Шаблон приложения защищён от записи. */
export function assertTarget(github: GitHubTarget, token: string | undefined): void {
  const { repository } = github;
  const valid = /^[a-z\d](?:[a-z\d-]*)\/(?!\.{1,2}$)[\w.-]+$/i.test(repository);
  if (!valid || repository.toLowerCase() === TEMPLATE) {
    throw new CodeError("GITHUB_TARGET_DENIED", repository);
  }
  if (isLiveGitHub(github) && !token) {
    throw new CodeError("GITHUB_TOKEN_REQUIRED", "GITHUB_TOKEN");
  }
}

/** Ответ потерян или сервер отказал: запись могла выполниться, нужна сверка. */
export class UncertainError extends Error {}

export class NotFoundError extends CodeError {}

/** Запись противоречит состоянию GitHub, например ветка или PR уже есть. */
export class ConflictError extends CodeError {}

export function createClient(github: GitHubTarget, token: string | undefined) {
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "incident-agent",
    "x-github-api-version": "2022-11-28",
  };
  // Настоящий токен уходит только в настоящий GitHub, подставной сервер его не получает.
  if (isLiveGitHub(github) && token) headers.authorization = `Bearer ${token}`;

  return async (method: string, path: string, body?: unknown): Promise<unknown> => {
    const url = `${apiBase(github)}/repos/${github.repository}${path}`;
    const response = await fetch(url, {
      method,
      headers,
      signal: AbortSignal.timeout(30_000),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }).catch((error: Error) => {
      throw new UncertainError(`${method} ${path}: ${error.message}`);
    });
    if (response.status >= 500) throw new UncertainError(`${method} ${path}: ${response.status}`);
    if (!response.ok) {
      const { message } = (await response.json().catch(() => ({}))) as { message?: string };
      const detail = `${method} ${path}: ${response.status} ${message ?? ""}`;
      // 410 GitHub возвращает для удалённого issue.
      if (response.status === 404 || response.status === 410) {
        throw new NotFoundError("GITHUB_ERROR", detail);
      }
      if (response.status === 422) throw new ConflictError("GITHUB_ERROR", detail);
      throw new CodeError("GITHUB_ERROR", detail);
    }
    return response.json();
  };
}
export type Client = ReturnType<typeof createClient>;

/** Повторяет чтение или идемпотентную запись после сбоя сети или сервера. */
export async function retry<T>(action: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await action();
    } catch (error) {
      if (!(error instanceof UncertainError)) throw error;
      if (attempt === ATTEMPTS) throw new CodeError("GITHUB_ERROR", error.message);
      await sleep(500 * attempt);
    }
  }
}

/** Текст модели не должен создавать упоминания, поддельные метки и ссылки на чужие задачи. */
export const plain = (text: string) =>
  text
    .replaceAll("<!--", "&lt;!--")
    .replace(/@(?=\w)/g, "@\u200b")
    .replace(/#(?=\d)/g, "#\u200b")
    .trim();
