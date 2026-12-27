import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { CodeError } from "./domain.ts";
import { createClient, retry, type Client, type GitHubTarget } from "./github.ts";

export type CiResult = {
  ciStatus: "success" | "failure" | "pending";
  ciUrl?: string;
  /** Почему результат не удалось прочитать. */
  detail?: string;
};

const POLL_MS = 5_000;
/** Тесты и линтер приложения. Без этой проверки CI не считается пройденным. */
const REQUIRED_CHECK = "check";
const PASSED = ["success", "neutral", "skipped"];

const checkRunsSchema = z.object({
  check_runs: z.array(
    z.object({
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      html_url: z.string().nullish(),
    }),
  ),
});

async function readCi(request: Client, commitSha: string): Promise<CiResult> {
  const path = `/commits/${commitSha}/check-runs?per_page=100`;
  const runs = checkRunsSchema.parse(await retry(() => request("GET", path))).check_runs;
  const failed = runs.find(
    (run) => run.status === "completed" && !PASSED.includes(run.conclusion ?? ""),
  );
  const required = runs.find((run) => run.name === REQUIRED_CHECK);
  const url = (failed ?? required ?? runs[0])?.html_url;
  const finished = required !== undefined && runs.every((run) => run.status === "completed");
  let ciStatus: CiResult["ciStatus"] = "pending";
  if (failed) ciStatus = "failure";
  else if (finished) ciStatus = "success";
  return { ciStatus, ...(url ? { ciUrl: url } : {}) };
}

/** Ждёт CI опубликованного коммита. Недоступный CI это незавершённая проверка, а не отказ. */
export async function waitForCi(
  github: GitHubTarget,
  commitSha: string,
  token: string | undefined,
): Promise<CiResult> {
  const request = createClient(github, token);
  const deadline = Date.now() + github.ciTimeoutMs;
  for (;;) {
    let result: CiResult;
    try {
      result = await readCi(request, commitSha);
    } catch (error) {
      if (!(error instanceof CodeError)) throw error;
      result = { ciStatus: "pending", detail: error.message };
    }
    const remaining = deadline - Date.now();
    if (result.ciStatus !== "pending" || remaining <= 0) return result;
    await sleep(Math.min(POLL_MS, remaining));
  }
}
