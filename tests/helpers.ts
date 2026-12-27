import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { startGitHub } from "@hexlet/agent-engineering-incident-agent-server";
import { incidentKey, type SdkEvent } from "../src/domain.ts";
import type { Environment } from "../src/workflow.ts";

export const files = {
  "README.md": "# Магазин\n",
  "public/api.js":
    "export function searchUrl(term) {\n  return `/api/search?query=${encodeURIComponent(term)}`;\n}\n",
  "src/search.ts":
    'export function searchProducts(params: URLSearchParams) {\n  const query = params.get("q");\n  if (query === null) throw new Error("Missing required search parameter q");\n}\n',
};

export function makeEvent(overrides: Partial<SdkEvent> = {}): SdkEvent {
  return {
    event_id: "e1",
    timestamp: 1_793_000_000,
    release: "6968c2cd34e4de101a3caa9693fa915942ee63bc",
    environment: "lab",
    tags: { route: "/api/search", run_id: "first-run", request_id: "r1" },
    exception: {
      values: [
        {
          type: "Error",
          value: "Missing required search parameter q",
          stacktrace: {
            frames: [
              { filename: "/app/src/server.ts", function: "handle", lineno: 40, in_app: true },
              {
                filename: "/app/src/search.ts",
                function: "searchProducts",
                lineno: 7,
                in_app: true,
              },
              { filename: "node:events", function: "emit", lineno: 1, in_app: false },
            ],
          },
        },
      ],
    },
    ...overrides,
  };
}

export function makeReport(refs: string[] = ["event:e1"], overrides = {}) {
  return {
    incidentKey: incidentKey(makeEvent()),
    title: "Поиск отправляет неверный параметр",
    facts: [{ claim: "Сервер не получил параметр q.", refs }],
    hypotheses: [
      { claim: "Клиент отправляет query.", refs, check: "Собрать URL через searchUrl." },
    ],
    questions: [],
    action: "Согласовать имя параметра.",
    ...overrides,
  };
}

export const readEvent = { id: "c1", name: "read_event", arguments: {} };
export const readSearch = { id: "c2", name: "read_file", arguments: { path: "src/search.ts" } };

export function temporaryDirectory(t: TestContext): string {
  const path = mkdtempSync(join(tmpdir(), "incident-agent-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

export function writeFiles(root: string, content: Record<string, string>): void {
  for (const [path, text] of Object.entries(content)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

/** Настоящий Git-репозиторий приложения с одним коммитом. */
export function makeRepository(
  t: TestContext,
  content: Record<string, string> = files,
): { path: string; sha: string } {
  const path = temporaryDirectory(t);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: path, encoding: "utf8" });
  writeFiles(path, content);
  git("init", "--quiet", "--initial-branch=main");
  git("add", "--all");
  git("-c", "user.name=t", "-c", "user.email=t@localhost", "commit", "--quiet", "-m", "Base");
  return { path, sha: git("rev-parse", "HEAD").trim() };
}

/** Подставной GitHub курса: хранит issue в памяти и умеет терять ответы. */
export async function startFakeGitHub(t: TestContext, source: string, options = {}) {
  const server = await startGitHub({ source, port: 0, ...options });
  t.after(() => server.close());
  const github = {
    repository: "student/incident-lab",
    base: "main",
    apiBase: `http://127.0.0.1:${server.port}`,
  };
  return { github, state: server.state, gitDir: server.gitDir };
}

export function makeEnvironment(t: TestContext, secrets = {}): Environment {
  return { secrets, workRoot: join(temporaryDirectory(t), "work") };
}
