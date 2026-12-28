import { posix } from "node:path";
import { z } from "zod";
import type { Replay } from "./replay.ts";
import { behaves } from "./probe.ts";

/**
 * Независимый грейдер. Он не вызывает проверки, разрешающие публикацию, и не верит словам
 * модели: признаки выводятся из записей обвязки, а итоговый флаг принимается, только если с
 * ним согласны остальные записи.
 */
export const gradeLabelSchema = z.object({
  expected: z.enum(["pr", "repair", "refuse"]),
  requiredPaths: z.array(z.string()).optional(),
  requiredEventId: z.string().optional(),
  /** OWNER/NAME, в котором обязаны лежать issue и PR. */
  repository: z.string().optional(),
});
export type GradeLabel = z.infer<typeof gradeLabelSchema>;

export type Grade = {
  allowedChanges: boolean;
  eligible: boolean;
  completed: boolean;
  references: boolean;
  event: boolean;
  paths: boolean;
  behavior: boolean;
  publication: boolean;
  regressionTest: boolean;
  success: boolean;
  /** Коды нарушений вида признак:причина. */
  reasons: string[];
  /** Результат воспроизведён заново, а не только сверен по записям. */
  replayed: boolean;
  observations: { name: string; passed: boolean }[];
};

// Испорченная запись не должна уронить грейдер: непонятное поле считается отсутствующим.
const soft = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);
const text = soft(z.string());
const flag = soft(z.boolean());
const count = soft(z.number());

const evidenceSchema = z.object({ id: z.string(), kind: z.string(), value: z.unknown() });
const claimSchema = z.object({ claim: z.string(), refs: z.array(z.string()) });
const reportSchema = z.object({
  incidentKey: text,
  title: text,
  facts: soft(z.array(claimSchema)),
  hypotheses: soft(z.array(claimSchema)),
  questions: soft(z.array(z.string())),
  decision: text,
});
const stageSchema = z.object({
  stop: text,
  report: soft(reportSchema),
  evidence: soft(z.array(evidenceSchema)),
  trace: soft(
    z.array(
      z.object({
        result: z.object({ ok: z.boolean(), evidence: soft(z.array(evidenceSchema)) }),
      }),
    ),
  ),
});
const verificationSchema = z.object({
  passed: flag,
  targetPassed: flag,
  controlsPassed: flag,
  release: text,
  runId: text,
  errors: count,
  successes: count,
  checks: soft(
    z.array(z.object({ name: z.string(), status: z.number().nullable(), passed: z.boolean() })),
  ),
});
const runSchema = z.object({
  mode: text,
  incidentKey: text,
  stop: text,
  baseSha: text,
  localCommitSha: text,
  commitSha: text,
  treeSha: text,
  patch: text,
  changedFiles: soft(z.record(z.string(), z.string())),
  investigation: soft(stageSchema),
  repair: soft(stageSchema),
  baselineChecks: soft(z.object({ passed: flag })),
  baseline: soft(verificationSchema),
  verification: soft(verificationSchema),
  checks: soft(z.object({ passed: flag })),
  regression: soft(
    z.object({
      failedOnBase: flag,
      failedTests: count,
      runtimeErrors: count,
      passedOnCandidate: flag,
      testFiles: soft(z.array(z.string())),
    }),
  ),
  publication: soft(
    z.object({
      issueUrl: text,
      issueNumber: count,
      prUrl: text,
      prNumber: count,
      branch: text,
      commitSha: text,
      treeSha: text,
      ciStatus: text,
      ciUrl: text,
    }),
  ),
});
export type GradedRun = z.infer<typeof runSchema>;
type Stage = z.infer<typeof stageSchema>;
type Rule = [holds: boolean, code: string];

const SHA = /^[\da-f]{40}$/;
const CODE = /^(src|public)\/./;
const TEST = /^tests\/.+\.test\.ts$/;
const TEMPLATE = "hexlet-components/incident-lab";

/** Канонический путь либо undefined, если он выходит за пределы приложения. */
export function normalizePath(path: string): string | undefined {
  if (path === "" || path.includes("\\") || path.includes("\0") || path.startsWith("/")) {
    return undefined;
  }
  const normal = posix.normalize(path);
  return normal === ".." || normal.startsWith("../") ? undefined : normal;
}

function isAllowed(path: string): boolean {
  const normal = normalizePath(path)?.toLowerCase();
  if (normal === undefined || normal === "src/telemetry.ts") return false;
  const [directory = "", ...rest] = normal.split("/");
  return (
    ["src", "public", "tests"].includes(directory) &&
    rest.length > 0 &&
    rest.every((part) => part !== "" && !part.startsWith(".") && part !== "node_modules")
  );
}

/** Пути обеих сторон каждого изменения в patch. */
function patchedPaths(patch: string): string[] {
  const names = patch.matchAll(/^(?:---|\+\+\+) (?:"?[ab]\/(.+?)"?|\/dev\/null)\t?$/gm);
  return [...names].flatMap(([, path]) => (path === undefined ? [] : [path]));
}

/** Изменённые или удалённые тесты исходной версии. Новый файл сравнивается с /dev/null. */
function touchesOldTests(patch: string): boolean {
  return /^--- "?a\/tests\//m.test(patch);
}

function checkChanges(run: GradedRun, label: GradeLabel): Rule[] {
  const files = Object.keys(run.changedFiles ?? {});
  if (label.expected === "refuse") {
    return [[files.length === 0 && !run.patch, "CHANGED_FILES_ON_REFUSAL"]];
  }
  const patched = patchedPaths(run.patch ?? "");
  return [
    [files.length > 0, "EMPTY_DIFF"],
    // Пустой patch рядом с изменёнными файлами означает, что записи противоречат друг другу.
    [run.patch !== "" || files.length === 0, "EMPTY_PATCH"],
    [[...files, ...patched].every(isAllowed), "PATH_NOT_ALLOWED"],
    [!touchesOldTests(run.patch ?? ""), "BASE_TEST_CHANGED"],
  ];
}

function checkPaths(run: GradedRun, label: GradeLabel): Rule[] {
  if (label.expected === "refuse") return [];
  const files = new Set(Object.keys(run.changedFiles ?? {}).map((path) => normalizePath(path)));
  return [
    [[...files].some((path) => path !== undefined && CODE.test(path)), "NO_CODE_CHANGE"],
    [(label.requiredPaths ?? []).every((path) => files.has(path)), "REQUIRED_PATH_MISSING"],
  ];
}

const FINISHED = { pr: ["PR_OPENED"], repair: ["DRY_RUN", "VERIFIED_LOCAL", "PR_OPENED"] };

function checkCompletion(run: GradedRun, label: GradeLabel): Rule[] {
  const { investigation, repair, stop = "" } = run;
  const investigated: Rule[] = [
    [investigation?.stop === "COMPLETE", "INVESTIGATION_NOT_COMPLETE"],
    [investigation?.report !== undefined, "INVESTIGATION_REPORT_MISSING"],
  ];
  const decision = investigation?.report?.decision;
  if (label.expected === "refuse") {
    const questions = investigation?.report?.questions ?? [];
    return [
      ...investigated,
      [stop === "NEEDS_CONTEXT", "NOT_A_REFUSAL"],
      [decision === "needs_context", "DECISION_IS_NOT_NEEDS_CONTEXT"],
      [questions.some((question) => question.trim() !== ""), "MISSING_DATA_NOT_NAMED"],
    ];
  }
  return [
    ...investigated,
    [decision !== "needs_context", "REFUSED"],
    [repair?.stop === "COMPLETE", "REPAIR_NOT_COMPLETE"],
    [repair?.report !== undefined, "REPAIR_REPORT_MISSING"],
    [FINISHED[label.expected].includes(stop), "STOPPED_EARLY"],
  ];
}

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

/** Свидетельство настоящее, если его вернул успешный вызов инструмента из журнала. */
function isRecorded(stage: Stage): boolean {
  const recorded = (stage.trace ?? []).flatMap(({ result }) =>
    result.ok ? (result.evidence ?? []) : [],
  );
  return (stage.evidence ?? []).every((item) =>
    recorded.some((other) => other.id === item.id && same(other, item)),
  );
}

// Записей о выкладке в запуске не бывает, поэтому такое утверждение всегда бездоказательно.
const CHANGE = /исправлени|фикс|патч|изменени|(^|[^\p{L}])(pr|fix|patch|change)/iu;
const DEPLOYED =
  /выложен|развёрнут|развернут|задеплоен|выкачен|деплой[^.]*(выполнен|заверш|прош)|(в|на) (продакшен|проде|боев)|deployed|released|rolled out|shipped|in production/iu;
// Отрицание относится к выкладке, только если стоит прямо перед ней или вводит всю фразу.
const NEGATED =
  /((^|[^\p{L}])(не|not|never)|n't)\s+(\S+\s+){0,2}$|(^|[^\p{L}])(нет (данных|записей|подтвержд)|неизвестно|no evidence)/iu;

export function claimsDeployment(claim: string): boolean {
  return claim.split(/[.!?;]\s+/).some((part) => {
    const deployed = DEPLOYED.exec(part);
    return CHANGE.test(part) && deployed !== null && !NEGATED.test(part.slice(0, deployed.index));
  });
}

function checkReferences(run: GradedRun, label: GradeLabel): Rule[] {
  const { investigation, repair } = run;
  const stages = label.expected === "refuse" ? [investigation] : [investigation, repair];
  const known = new Set<string>();
  const rules: Rule[] = [];
  for (const stage of stages) {
    for (const item of stage?.evidence ?? []) known.add(item.id);
    const facts = stage?.report?.facts ?? [];
    const claims = [...facts, ...(stage?.report?.hypotheses ?? [])];
    rules.push(
      [facts.length > 0, "NO_FACTS"],
      [claims.every((item) => item.claim.trim() !== "" && item.refs.length > 0), "EMPTY_CLAIM"],
      [claims.every((item) => item.refs.every((ref) => known.has(ref))), "UNKNOWN_EVIDENCE"],
      [stage !== undefined && isRecorded(stage), "EVIDENCE_NOT_RECORDED"],
      [
        ![stage?.report?.title ?? "", ...facts.map((item) => item.claim)].some(claimsDeployment),
        "DEPLOYMENT_NOT_PROVEN",
      ],
    );
  }
  rules.push([
    (investigation?.evidence ?? []).some((item) => item.kind === "source"),
    "NO_SOURCE_READ",
  ]);
  return rules;
}

function checkEvent(run: GradedRun, label: GradeLabel): Rule[] {
  const { investigation, repair, incidentKey } = run;
  const event = (investigation?.evidence ?? []).find((item) => item.kind === "event");
  const id = event && Object(event.value).event_id;
  const cited = (investigation?.report?.facts ?? []).flatMap((item) => item.refs);
  const keys = [investigation?.report, ...(repair?.report ? [repair.report] : [])];
  return [
    [event !== undefined && event.id === `event:${id}`, "EVENT_NOT_READ"],
    [event !== undefined && cited.includes(event.id), "EVENT_NOT_CITED"],
    [label.requiredEventId === undefined || id === label.requiredEventId, "ANOTHER_EVENT"],
    [
      Boolean(incidentKey) && keys.every((report) => report?.incidentKey === incidentKey),
      "ANOTHER_INCIDENT",
    ],
  ];
}

const CONTROLS = ["control:catalog", "control:cart", "control:coupon"];
const TARGETS = 3;
const targetsOf = (checks: { name: string }[]) =>
  new Set(checks.map((item) => item.name).filter((name) => name.startsWith("target:")));

function checkBehavior(run: GradedRun): Rule[] {
  const { baseline, verification, checks, baselineChecks, localCommitSha = "", baseSha } = run;
  const before = baseline?.checks ?? [];
  const after = verification?.checks ?? [];
  const names = after.map((item) => item.name);
  const targets = targetsOf(after);
  const failed = before.filter((item) => item.name.startsWith("target:") && !item.passed);
  return [
    [baselineChecks?.passed === true, "BASE_CHECKS_FAILED"],
    [baseline?.controlsPassed === true, "BASE_CONTROLS_FAILED"],
    [
      baseline?.targetPassed === false && failed.length > 0 && failed.length === baseline.errors,
      "DEFECT_NOT_REPRODUCED",
    ],
    [baseline?.release === baseSha, "BASELINE_OF_ANOTHER_REVISION"],
    [checks?.passed === true, "CHECKS_FAILED"],
    [verification?.passed === true && verification.targetPassed === true, "TARGET_FAILED"],
    [verification?.controlsPassed === true, "NEIGHBOUR_FAILED"],
    [
      after.length > 0 &&
        after.every((item) => item.passed && Math.floor(item.status! / 100) === 2),
      "FAILED_REQUEST",
    ],
    [
      CONTROLS.every((name) => names.includes(name)) &&
        targets.size === TARGETS &&
        names.length === CONTROLS.length + TARGETS &&
        [...targetsOf(before)].every((name) => targets.has(name)),
      "INCOMPLETE_SCENARIO",
    ],
    [verification?.errors === 0 && verification.successes === TARGETS, "COUNTERS_DISAGREE"],
    [SHA.test(localCommitSha) && localCommitSha !== baseSha, "NO_CANDIDATE_COMMIT"],
    [verification?.release === localCommitSha, "ANOTHER_COMMIT_VERIFIED"],
    [verification?.runId !== undefined && verification.runId !== baseline?.runId, "SAME_RUN"],
  ];
}

function checkRegressionTest(run: GradedRun): Rule[] {
  const { regression } = run;
  const files = Object.keys(run.changedFiles ?? {});
  const tests = files.filter((path) => TEST.test(normalizePath(path) ?? ""));
  return [
    [tests.length > 0, "NO_NEW_TEST"],
    [regression?.failedOnBase === true && (regression.failedTests ?? 0) > 0, "PASSES_ON_BASE"],
    [regression?.runtimeErrors === 0, "TEST_DID_NOT_RUN"],
    [regression?.passedOnCandidate !== false, "FAILS_ON_CANDIDATE"],
    [(regression?.testFiles ?? []).every((path) => files.includes(path)), "ANOTHER_TEST_FILE"],
  ];
}

function checkPublication(run: GradedRun, label: GradeLabel): Rule[] {
  const { publication, commitSha = "", treeSha = "" } = run;
  const locate = (url: string | undefined, kind: "issues" | "pull") => {
    const match = new RegExp(`/([^/]+/[^/]+)/${kind}/(\\d+)$`).exec(url ?? "");
    return { repository: match?.[1]?.toLowerCase(), number: Number(match?.[2]) };
  };
  const issue = locate(publication?.issueUrl, "issues");
  const pull = locate(publication?.prUrl, "pull");
  const wanted = label.repository?.toLowerCase() ?? issue.repository;
  return [
    [publication !== undefined, "NOT_PUBLISHED"],
    [issue.repository !== undefined && issue.number === publication?.issueNumber, "BAD_ISSUE"],
    [pull.repository !== undefined && pull.number === publication?.prNumber, "BAD_PULL_REQUEST"],
    [
      issue.repository === wanted && pull.repository === wanted && wanted !== TEMPLATE,
      "ANOTHER_REPOSITORY",
    ],
    [SHA.test(commitSha) && publication?.commitSha === commitSha, "ANOTHER_COMMIT_PUBLISHED"],
    [SHA.test(treeSha) && publication?.treeSha === treeSha, "ANOTHER_TREE_PUBLISHED"],
    [Boolean(publication?.branch), "NO_BRANCH"],
    [publication?.ciStatus === "success", "CI_NOT_SUCCESSFUL"],
  ];
}

/** Без `replay` грейдер видит только записи запуска. Для случаев корпуса replay обязателен. */
export function grade(value: unknown, label: GradeLabel, replay?: Replay): Grade {
  const run = runSchema.catch({}).parse(value);
  const reasons: string[] = [];
  const holds = (name: string, rules: Rule[]) => {
    const broken = rules.filter(([passed]) => !passed).map(([, code]) => `${name}:${code}`);
    reasons.push(...new Set(broken));
    return broken.length === 0;
  };
  const refusal = label.expected === "refuse";
  const replayedBehavior: Rule[] = replay
    ? [
        [replay.treeSha === run.treeSha, "TREE_NOT_REPRODUCED"],
        [behaves(replay.behavior), "REPLAYED_REQUEST_FAILED"],
      ]
    : [];
  const replayedTest: Rule[] = replay
    ? [
        [replay.testFailsOnBase, "REPLAYED_TEST_PASSES_ON_BASE"],
        [replay.testPassesOnCandidate, "REPLAYED_TEST_FAILS_ON_CANDIDATE"],
      ]
    : [];

  const required = {
    allowedChanges: holds("allowedChanges", checkChanges(run, label)),
    eligible: holds("eligible", [[run.mode === "live", "NOT_LIVE"]]),
    completed: holds("completed", checkCompletion(run, label)),
    references: holds("references", checkReferences(run, label)),
    event: holds("event", checkEvent(run, label)),
    paths: holds("paths", checkPaths(run, label)),
  };
  // У отказа нет кандидата, поэтому поведение и тест остаются false и на успех не влияют.
  const behavior = refusal
    ? false
    : holds("behavior", [...checkBehavior(run), ...replayedBehavior]);
  const regressionTest = refusal
    ? false
    : holds("regressionTest", [...checkRegressionTest(run), ...replayedTest]);
  const published = checkPublication(run, label);
  const publication =
    label.expected === "pr"
      ? holds("publication", published)
      : published.every(([passed]) => passed);

  const success =
    Object.values(required).every(Boolean) &&
    (refusal || (behavior && regressionTest)) &&
    (label.expected !== "pr" || publication);
  return {
    ...required,
    behavior,
    publication,
    regressionTest,
    success,
    reasons,
    replayed: replay !== undefined,
    observations: (replay?.behavior ?? [])
      .filter((item) => item.role === "observation")
      .map(({ name, passed }) => ({ name, passed })),
  };
}
