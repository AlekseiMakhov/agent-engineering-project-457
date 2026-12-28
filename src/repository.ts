import { execFile } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { APPLICATION_DIRECTORIES, isWritable } from "./access.ts";
import { CodeError, type SdkEvent } from "./domain.ts";
import { temporaryDirectories } from "./process.ts";

const run = promisify(execFile);

export const repositorySchema = z.union([
  z.object({ files: z.record(z.string(), z.string()), ref: z.string().optional() }),
  z.object({ url: z.string().min(1), ref: z.string().optional() }),
]);
export type Repository = z.infer<typeof repositorySchema>;

/** Имя вида OWNER/NAME, чтобы запуски с GitHub и без него делили одно состояние. */
export function repositoryName(repository: Repository): string {
  if (!("url" in repository)) return "files";
  const match = /^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(repository.url);
  return match?.[1] ?? repository.url;
}

export type ChangedFiles = Record<string, string>;
/** Файл коммита в виде, который принимает Git Database API. */
export type TreeEntry = { path: string; mode: string; content: string };

/** Отдельная копия приложения. Действующий стенд и клон пользователя она не затрагивает. */
export class Workspace {
  readonly root: string;
  /** Домашний и временный каталог для команд приложения. */
  readonly home: string;
  readonly baseSha: string;
  /** Тесты исходной версии, менять их нельзя. */
  readonly baseTests: ReadonlySet<string>;
  readonly #directory: string;

  constructor(directory: string, baseSha: string, baseTests: string[]) {
    this.#directory = directory;
    this.root = join(directory, "app");
    this.home = join(directory, "home");
    this.baseSha = baseSha;
    this.baseTests = new Set(baseTests);
  }

  /** Все пути, отличающиеся от исходного SHA, кроме исключённых из Git. */
  async #changedPaths(): Promise<string[]> {
    const [changed, added] = await Promise.all([
      git(this.root, "diff", "--name-only", "--no-renames", "-z", this.baseSha),
      git(this.root, "ls-files", "--others", "--exclude-standard", "-z"),
    ]);
    const paths = `${changed}\0${added}`.split("\0").filter((path) => path !== "");
    return [...new Set(paths)].toSorted();
  }

  /** Изменённые файлы приложения. Содержимое читается с диска, а не из запросов модели. */
  async changedFiles(): Promise<ChangedFiles> {
    const files: ChangedFiles = {};
    for (const path of await this.#changedPaths()) {
      if (!APPLICATION_DIRECTORIES.includes(path.split("/")[0] ?? "")) continue;
      const target = join(this.root, path);
      if (lstatSync(target, { throwIfNoEntry: false })?.isFile()) {
        files[path] = await readFile(target, "utf8");
      }
    }
    return files;
  }

  /** Изменения вне разрешённых путей. Их мог внести код, запущенный в проверках. */
  async protectedChanges(): Promise<string[]> {
    return (await this.#changedPaths()).filter(
      (path) =>
        !isWritable(path, this.baseTests) ||
        !lstatSync(join(this.root, path), { throwIfNoEntry: false })?.isFile(),
    );
  }

  /** Изменения в формате `git diff`, новые файлы входят целиком. */
  async patch(): Promise<string> {
    const paths = Object.keys(await this.changedFiles());
    if (paths.length === 0) return "";
    await git(this.root, "add", "--intent-to-add", "--", ...paths);
    const options = ["--no-ext-diff", "--no-textconv", "--no-renames"];
    return gitOutput(this.root, "diff", ...options, this.baseSha, "--", ...paths);
  }

  /** Фиксирует кандидата локально. В GitHub этот коммит не отправляется. */
  async commit(message: string): Promise<{ commitSha: string; treeSha: string }> {
    const paths = Object.keys(await this.changedFiles());
    await git(this.root, "add", "--", ...paths);
    await git(this.root, "commit", "--quiet", "--no-verify", "--message", message);
    const [commitSha, treeSha] = await Promise.all([
      git(this.root, "rev-parse", "HEAD"),
      git(this.root, "rev-parse", "HEAD^{tree}"),
    ]);
    return { commitSha, treeSha };
  }

  /** Содержимое изменённых файлов из последнего коммита, а не с диска. */
  async committedEntries(): Promise<TreeEntry[]> {
    const paths = Object.keys(await this.changedFiles());
    const listing = await git(this.root, "ls-tree", "-r", "-z", "HEAD", "--", ...paths);
    const entries = listing.split("\0").filter((line) => line !== "");
    return Promise.all(
      entries.map(async (line) => {
        const [info = "", path = ""] = line.split("\t");
        const [mode = "", , sha = ""] = info.split(" ");
        return { path, mode, content: await gitOutput(this.root, "cat-file", "blob", sha) };
      }),
    );
  }

  /** Возвращает src и public к исходной версии на время действия, затем восстанавливает. */
  async withBaseSources<T>(action: () => Promise<T>): Promise<T> {
    const candidate = Object.entries(await this.changedFiles()).filter(
      ([path]) => !path.startsWith("tests/"),
    );
    const base = new Set(
      (await git(this.root, "ls-tree", "-r", "--name-only", "-z", this.baseSha)).split("\0"),
    );
    for (const [path] of candidate) {
      if (base.has(path)) await git(this.root, "checkout", "--quiet", this.baseSha, "--", path);
      else await rm(join(this.root, path));
    }
    try {
      return await action();
    } finally {
      for (const [path, content] of candidate) {
        await mkdir(dirname(join(this.root, path)), { recursive: true });
        await writeFile(join(this.root, path), content);
      }
    }
  }

  async remove(): Promise<void> {
    await removeDirectory(this.#directory);
  }
}

const NAME = "incident-agent";
const EMAIL = "agent@localhost";
const identity = {
  GIT_AUTHOR_NAME: NAME,
  GIT_AUTHOR_EMAIL: EMAIL,
  GIT_COMMITTER_NAME: NAME,
  GIT_COMMITTER_EMAIL: EMAIL,
};

/** Время входит в SHA коммита. С постоянным временем одинаковые файлы дают один исходный SHA. */
const BASE_TIME = "2026-01-01T00:00:00Z";
const baseDates = { GIT_AUTHOR_DATE: BASE_TIME, GIT_COMMITTER_DATE: BASE_TIME };

/** Git получает только PATH: ключи модели, токен и личные настройки ему не видны. */
async function runGit(
  cwd: string,
  args: string[],
  dates: Partial<typeof baseDates> = {},
): Promise<string> {
  // Код приложения мог изменить .git/config, поэтому запускаемые Git программы отключены.
  const safe = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
  const { stdout } = await run("git", [...safe, ...args], {
    cwd,
    timeout: 120_000,
    maxBuffer: 64 * 1024 * 1024,
    env: {
      PATH: process.env.PATH,
      // Без автора Git ищет имя компьютера в сети и без неё ждёт пять секунд.
      ...identity,
      ...dates,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_ALLOW_PROTOCOL: "file:https",
    },
  });
  return stdout;
}

const gitOutput = (cwd: string, ...args: string[]) => runGit(cwd, args);
const git = async (cwd: string, ...args: string[]) => (await gitOutput(cwd, ...args)).trim();

function assertFilePath(path: string): void {
  const parts = path.split("/");
  const denied = parts.some(
    (part) =>
      ["", ".", "..", ".git", "node_modules"].includes(part.toLowerCase()) ||
      part.toLowerCase().startsWith(".env"),
  );
  if (denied || path.includes("\\") || path.includes("\0")) {
    throw new CodeError("PATH_DENIED", path);
  }
}

function cloneSource(url: string): string {
  if (URL.canParse(url) && new URL(url).protocol === "https:") {
    const { username, password } = new URL(url);
    if (username || password) throw new CodeError("REPOSITORY_URL_DENIED", "адрес содержит ключ");
    return url;
  }
  const path = resolve(url.replace(/^file:\/\//, ""));
  if (!existsSync(path)) throw new CodeError("REPOSITORY_URL_DENIED", "нужен https или путь");
  return path;
}

async function fromFiles(root: string, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    assertFilePath(path);
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  await git(root, "init", "--quiet", "--initial-branch=main");
  await git(root, "add", "--all", "--force");
  await runGit(root, ["commit", "--quiet", "--allow-empty", "--message=Base"], baseDates);
}

async function fromUrl(root: string, url: string, ref: string | undefined): Promise<void> {
  const source = cloneSource(url);
  try {
    await git(root, "clone", "--quiet", "--no-checkout", "--", source, ".");
  } catch (error) {
    throw new CodeError("REPOSITORY_UNAVAILABLE", (error as { stderr?: string }).stderr?.trim());
  }
  const revision = `${ref ?? "HEAD"}^{commit}`;
  const sha = await git(root, "rev-parse", "--verify", "--quiet", "--end-of-options", revision)
    // Ревизии нет в репозитории, значит событие пришло от другого кода.
    .catch(() => {
      throw new CodeError("SOURCE_REF_MISMATCH", `ревизия ${ref ?? "HEAD"} не найдена`);
    });
  await git(root, "checkout", "--quiet", "--detach", sha);
}

async function removeDirectory(directory: string): Promise<void> {
  await rm(directory, { recursive: true, force: true, maxRetries: 3 });
  temporaryDirectories.delete(directory);
}

/** Создаёт отдельную Git-копию приложения и сверяет её ревизию с релизом события. */
export async function createWorkspace(
  repository: Repository,
  event: SdkEvent,
  workRoot: string,
): Promise<Workspace> {
  await mkdir(workRoot, { recursive: true });
  const directory = await realpath(await mkdtemp(join(workRoot, "run-")));
  temporaryDirectories.add(directory);
  const root = join(directory, "app");
  try {
    await mkdir(root);
    await mkdir(join(directory, "home"));
    if ("files" in repository) {
      if (repository.ref !== undefined && repository.ref !== event.release) {
        throw new CodeError("SOURCE_REF_MISMATCH", "ref не совпал с release события");
      }
      await fromFiles(root, repository.files);
    } else {
      await fromUrl(root, repository.url, repository.ref);
    }
    const baseSha = await git(root, "rev-parse", "HEAD");
    if ("url" in repository && baseSha !== event.release) {
      throw new CodeError("SOURCE_REF_MISMATCH", "SHA копии не совпал с release события");
    }
    await appendFile(join(root, ".git/info/exclude"), "\nnode_modules/\nvar/\n");
    const tests = await git(root, "ls-tree", "-r", "--name-only", "-z", baseSha, "--", "tests");
    return new Workspace(directory, baseSha, tests.split("\0").filter(Boolean));
  } catch (error) {
    await removeDirectory(directory);
    throw error;
  }
}
