import { z } from "zod";

const API = "https://api.github.com";
const issueSchema = z.object({
  body: z.string().nullable(),
  html_url: z.string(),
  pull_request: z.unknown().optional(),
});
const pullSchema = z.object({
  body: z.string().nullable(),
  html_url: z.string(),
  head: z.object({ sha: z.string(), ref: z.string() }),
  base: z.object({ ref: z.string(), sha: z.string(), repo: z.object({ full_name: z.string() }) }),
});
const commitSchema = z.object({ tree: z.object({ sha: z.string() }) });
const filesSchema = z.array(z.object({ filename: z.string() }));
const checksSchema = z.object({
  check_runs: z.array(z.object({ name: z.string(), conclusion: z.string().nullable() })),
});
const runSchema = z.object({
  incidentKey: z.string(),
  baseSha: z.string(),
  commitSha: z.string(),
  treeSha: z.string(),
  changedFiles: z.record(z.string(), z.string()),
  publication: z.object({
    issueNumber: z.number(),
    issueUrl: z.string(),
    prNumber: z.number(),
    prUrl: z.string(),
    branch: z.string(),
  }),
});

/** Сверяет запись о публикации с GitHub. Возвращает расхождения, пустой список означает успех. */
export async function verifyPublication(
  value: unknown,
  repository: string,
  token?: string,
): Promise<string[]> {
  const run = runSchema.parse(value);
  const { publication, commitSha } = run;
  const read = async <T>(path: string, schema: z.ZodType<T>): Promise<T> => {
    const response = await fetch(`${API}/repos/${repository}${path}`, {
      headers: {
        accept: "application/vnd.github+json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`GitHub ответил ${response.status} на ${path}`);
    return schema.parse(await response.json());
  };
  const [issue, pull, commit, files, checks] = await Promise.all([
    read(`/issues/${publication.issueNumber}`, issueSchema),
    read(`/pulls/${publication.prNumber}`, pullSchema),
    read(`/git/commits/${commitSha}`, commitSchema),
    read(`/pulls/${publication.prNumber}/files?per_page=100`, filesSchema),
    read(`/commits/${commitSha}/check-runs?per_page=100`, checksSchema),
  ]);
  const changed = files.map((file) => file.filename).toSorted();
  const rules: [boolean, string][] = [
    [issue.pull_request === undefined && issue.html_url === publication.issueUrl, "ANOTHER_ISSUE"],
    [issue.body?.includes(run.incidentKey) === true, "ISSUE_OF_ANOTHER_INCIDENT"],
    [pull.html_url === publication.prUrl, "ANOTHER_PULL_REQUEST"],
    [pull.base.repo.full_name.toLowerCase() === repository.toLowerCase(), "ANOTHER_REPOSITORY"],
    [pull.head.sha === commitSha && pull.head.ref === publication.branch, "ANOTHER_HEAD"],
    [commit.tree.sha === run.treeSha, "ANOTHER_TREE"],
    [pull.body?.includes(`Closes #${publication.issueNumber}`) === true, "ISSUE_NOT_LINKED"],
    [pull.body?.includes(run.baseSha) === true, "BASE_NOT_RECORDED"],
    [
      JSON.stringify(changed) === JSON.stringify(Object.keys(run.changedFiles).toSorted()),
      "ANOTHER_FILES",
    ],
    [checks.check_runs.some((item) => item.name === "check"), "CI_CHECK_MISSING"],
    [
      checks.check_runs.every((item) =>
        ["success", "skipped", "neutral"].includes(item.conclusion ?? ""),
      ),
      "CI_NOT_SUCCESSFUL",
    ],
  ];
  return rules.filter(([passed]) => !passed).map(([, code]) => code);
}
