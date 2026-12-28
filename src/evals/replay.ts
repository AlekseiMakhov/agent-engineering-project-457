import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { Application } from "../application.ts";
import type { SdkEvent } from "../domain.ts";
import { applicationEnvironment, runCommand } from "../process.ts";
import { createWorkspace } from "../repository.ts";
import { APPLICATION } from "./corpus.ts";
import { normalizePath } from "./grade.ts";
import { probe, type Behavior, type ProbeResult } from "./probe.ts";

export type Replay = {
  treeSha: string;
  testFailsOnBase: boolean;
  testPassesOnCandidate: boolean;
  behavior: ProbeResult[];
};

const run = promisify(execFile);
const reportSchema = z.object({
  testResults: z.array(z.object({ assertionResults: z.array(z.object({ status: z.string() })) })),
});

/**
 * Воспроизводит результат с нуля: берёт исходную версию из события, накладывает сохранённые
 * файлы и заново получает дерево, итог нового теста и ответы на запросы разметки.
 */
export async function replay(
  event: SdkEvent,
  changedFiles: Record<string, string>,
  behavior: Behavior[],
): Promise<Replay> {
  const source = { url: APPLICATION, ref: event.release };
  const workspace = await createWorkspace(source, event, "var/work");
  const { root, home } = workspace;
  try {
    await new Application(workspace).install();
    const files = Object.entries(changedFiles).map(([path, content]) => {
      const normal = normalizePath(path);
      if (!normal || !/^(src|public|tests)\//.test(normal)) {
        throw new Error(`Путь вне приложения: ${path}`);
      }
      return { path: normal, content };
    });
    const write = async (entries: typeof files) => {
      for (const { path, content } of entries) {
        await mkdir(dirname(join(root, path)), { recursive: true });
        await writeFile(join(root, path), content);
      }
    };
    const tests = files.filter(({ path }) => path.startsWith("tests/"));
    const outcome = async (): Promise<string[]> => {
      const path = join(home, "replay.json");
      await rm(path, { force: true });
      const names = tests.map((file) => file.path);
      if (names.length === 0) return [];
      const args = ["exec", "vitest", "run", ...names, "--reporter=json", `--outputFile=${path}`];
      await runCommand("pnpm", args, { cwd: root, env: applicationEnvironment(home) });
      const report = await readFile(path, "utf8").catch(() => '{"testResults":[]}');
      const { testResults } = reportSchema.parse(JSON.parse(report));
      return testResults.flatMap((suite) => suite.assertionResults.map((item) => item.status));
    };

    await write(tests);
    const onBase = await outcome();
    await write(files);
    const onCandidate = await outcome();
    const answers = await probe({ root, home }, behavior);
    // Дерево считается по тем же файлам, которые проверены запросами.
    await write(files);
    await run("git", ["add", "--", ...files.map(({ path }) => path)], { cwd: root });
    const { stdout } = await run("git", ["write-tree"], { cwd: root });
    return {
      treeSha: stdout.trim(),
      testFailsOnBase: onBase.includes("failed"),
      testPassesOnCandidate:
        onCandidate.length > 0 && onCandidate.every((status) => status === "passed"),
      behavior: answers,
    };
  } finally {
    await workspace.remove();
  }
}
