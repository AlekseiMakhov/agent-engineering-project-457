import { z } from "zod";
import {
  CodeError,
  configSchema,
  eventSchema,
  incidentKey as keyOf,
  sha256,
  type SdkEvent,
} from "./domain.ts";
import { waitForCi } from "./ci.ts";
import { assertTarget, githubSchema } from "./github.ts";
import { Application, type Checks } from "./application.ts";
import { INVESTIGATE_INSTRUCTIONS, investigate } from "./investigate.ts";
import { publishIssue } from "./issue.ts";
import { createModel, modelSchema } from "./model.ts";
import { commitMessage, publishPullRequest } from "./pull-request.ts";
import { REPAIR_INSTRUCTIONS, repair, validateCandidate, type Candidate } from "./repair.ts";
import { reportOutputType } from "./report.ts";
import { createWorkspace, repositoryName, repositorySchema } from "./repository.ts";
import type { Secrets } from "./secrets.ts";
import type { Stage } from "./stage.ts";
import { StateFile, type State } from "./state.ts";
import { repairTools, Toolbox } from "./tools.ts";
import { assertRoute, type Verification } from "./verify.ts";

export const inputSchema = z.object({
  repository: repositorySchema,
  event: eventSchema,
  /** Для phase=ci модель не нужна. */
  model: modelSchema.optional(),
  config: configSchema.prefault({}),
  github: githubSchema.optional(),
  phase: z.enum(["investigate", "repair", "ci"]).default("repair"),
  statePath: z.string().min(1).optional(),
  dryRun: z.boolean().default(false),
});
export type WorkflowInput = z.input<typeof inputSchema>;

type Publication = NonNullable<State["publication"]>;

export type RunResult = Candidate & {
  mode: "mock" | "live";
  model: string;
  incidentKey: string;
  stop: string;
  detail?: string;
  baseSha?: string;
  event: SdkEvent;
  baseline?: Verification;
  baselineChecks?: Checks;
  investigation?: Stage;
  repair?: Stage;
  patch?: string;
  /** SHA опубликованного коммита. Его дерево совпадает с проверенным локально. */
  commitSha?: string;
  publication?: Publication;
  durationMs: number;
  configHash: string;
  inputHash: string;
  toolsHash?: string;
};

export type Environment = { secrets: Secrets; workRoot: string };

/** Отпечаток всего, что определяет поведение агента. Одинаков при любом исходе запуска. */
export function hashConfiguration(input: z.output<typeof inputSchema>, secrets: Secrets): string {
  const { model, config } = input;
  const baseUrl =
    model?.provider === "compatible" ? (model.baseUrl ?? secrets.modelBaseUrl) : undefined;
  return sha256({
    config,
    model: { provider: model?.provider, id: model?.id, baseUrl },
    instructions: [INVESTIGATE_INSTRUCTIONS, REPAIR_INSTRUCTIONS],
    tools: repairTools,
    report: reportOutputType,
  });
}

/** Проход по инциденту. Модель влияет только на отчёт, переходы между этапами решает код. */
export async function runWorkflow(value: unknown, env: Environment): Promise<RunResult> {
  const started = performance.now();
  const input = inputSchema.parse(value);
  const { event, github, config } = input;
  const incidentKey = keyOf(event);
  const live = input.model !== undefined && input.model.provider !== "scripted";
  const result: RunResult = {
    mode: live ? "live" : "mock",
    model: input.model?.id ?? input.model?.provider ?? "",
    incidentKey,
    stop: "",
    event,
    durationMs: 0,
    configHash: hashConfiguration(input, env.secrets),
    inputHash: sha256({ repository: input.repository, event }),
  };

  const execute = async (): Promise<string> => {
    const publishing = github !== undefined && !input.dryRun;
    // Запрещённый адрес и нехватка токена выясняются до расхода на модель.
    if (publishing) assertTarget(github, env.secrets.githubToken);
    const { route } = event.tags;
    if (input.phase === "repair") assertRoute(route);

    const state =
      input.statePath && !input.dryRun
        ? await StateFile.open(input.statePath, {
            repository: github?.repository ?? repositoryName(input.repository),
            incidentKey,
            release: event.release ?? "",
          })
        : undefined;

    // Результат CI сохраняется отдельно от локальных проверок: они уже закончены.
    const recordCi = async (commitSha: string, publication: Publication, baseSha: string) => {
      const { detail, ...ci } = await waitForCi(github!, commitSha, env.secrets.githubToken);
      result.publication = { ...publication, ...ci };
      if (detail) result.detail = detail;
      await state?.save("PR_OPENED", baseSha, result.publication);
      return { success: "PR_OPENED", failure: "CI_FAILED", pending: "CI_PENDING" }[ci.ciStatus];
    };
    if (input.phase === "ci") {
      const { publication, baseSha } = state ?? {};
      if (!publishing || !baseSha || !publication?.commitSha) {
        throw new CodeError("STATE_PR_REQUIRED", input.statePath);
      }
      const { commitSha, treeSha } = publication;
      Object.assign(result, { baseSha, commitSha, treeSha });
      return recordCi(commitSha, publication, baseSha);
    }
    if (!input.model) throw new CodeError("MODEL_REQUIRED");
    const session = await createModel(input.model, env.secrets);

    const workspace = await createWorkspace(input.repository, event, env.workRoot);
    try {
      const { baseSha } = workspace;
      result.baseSha = baseSha;
      await state?.save("INVESTIGATING", baseSha);
      const { root, baseTests } = workspace;
      const { outputBytes } = config;
      const application = new Application(workspace);
      if (input.phase === "repair") {
        await application.install();
        const [baseline, checks] = await Promise.all([
          application.verify(route, baseSha),
          application.runChecks(),
        ]);
        result.baseline = baseline;
        result.baselineChecks = checks;
        // На неисправной исходной версии падение нового теста ничего бы не доказало.
        if (!checks.passed || !baseline.controlsPassed) return "BASE_CHECKS_FAILED";
        if (baseline.targetPassed) return "ALREADY_FIXED";
      }

      const common = { event, incidentKey, session, config };
      const reading = new Toolbox({ root, event, outputBytes });
      const stage = await investigate({ ...common, toolbox: reading });
      result.investigation = stage;
      result.toolsHash = stage.toolsHash;
      if (stage.stop !== "COMPLETE") {
        if (stage.detail) result.detail = stage.detail;
        return stage.stop;
      }
      // Вопросы попадают в issue для человека, а итог явно говорит, что причина не найдена.
      const needsContext = stage.report?.decision === "needs_context";
      await state?.save("INVESTIGATED", baseSha);
      if (publishing) {
        result.publication = await publishIssue({
          report: stage.report,
          evidence: stage.evidence,
          incidentKey,
          github,
          token: env.secrets.githubToken,
          knownNumber: state?.publication?.issueNumber,
        });
        await state?.save("ISSUE_OPENED", baseSha, result.publication);
      }
      if (input.phase === "investigate" && input.dryRun) return "DRY_RUN";
      if (needsContext) return "NEEDS_CONTEXT";
      if (input.phase === "investigate") return publishing ? "ISSUE_OPENED" : "INVESTIGATED";

      await state?.save("REPAIRING", baseSha);
      const writing = new Toolbox({
        root,
        event,
        outputBytes,
        repair: { application, baseTests, baseSha },
      });
      result.repair = await repair({ ...common, toolbox: writing }, stage);
      result.toolsHash = result.repair.toolsHash;
      result.changedFiles = await workspace.changedFiles();
      result.patch = await workspace.patch();
      if (result.repair.stop !== "COMPLETE") {
        if (result.repair.detail) result.detail = result.repair.detail;
        return result.repair.stop;
      }
      const repairReport = result.repair.report!;
      const message = commitMessage({ event, incidentKey, baseSha, repair: repairReport });
      const refusal = await validateCandidate(workspace, application, result, { route, message });
      result.patch = await workspace.patch();
      if (refusal) return refusal;
      await state?.save("VERIFIED_LOCAL", baseSha);
      if (input.dryRun) return "DRY_RUN";
      if (!publishing) return "VERIFIED_LOCAL";

      const issue = result.publication!;
      const pull = await publishPullRequest({
        change: {
          incidentKey,
          event,
          baseSha,
          model: result.model,
          localCommitSha: result.localCommitSha!,
          treeSha: result.treeSha!,
          entries: await workspace.committedEntries(),
          investigation: stage.report!,
          repair: repairReport,
          baseline: result.baseline!,
          regression: result.regression!,
          verification: result.verification!,
        },
        issueNumber: issue.issueNumber,
        github,
        token: env.secrets.githubToken,
      });
      // Ссылки сохраняются до ожидания CI, чтобы прерванный запуск их не потерял.
      const publication = { ...issue, ...pull, ciStatus: "pending" as const };
      result.publication = publication;
      result.commitSha = pull.commitSha;
      await state?.save("PR_OPENED", baseSha, publication);
      return await recordCi(pull.commitSha, publication, baseSha);
    } finally {
      await workspace.remove();
    }
  };

  try {
    result.stop = await execute();
  } catch (error) {
    if (!(error instanceof CodeError)) throw error;
    result.stop = error.code;
    if (error.detail) result.detail = error.detail;
  }
  result.durationMs = Math.round(performance.now() - started);
  return result;
}
