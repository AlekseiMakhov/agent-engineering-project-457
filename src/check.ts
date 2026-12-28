import { z } from "zod";
import { Application } from "./application.ts";
import {
  CodeError,
  configSchema,
  eventSchema,
  evidenceSchema,
  incidentKey as keyOf,
} from "./domain.ts";
import { calibrate, calibrationSchema } from "./evals/calibrate.ts";
import { compare, compareSchema } from "./evals/compare.ts";
import { grade, gradeLabelSchema } from "./evals/grade.ts";
import { judge } from "./evals/judge.ts";
import { runSuite } from "./evals/suite.ts";
import { githubSchema } from "./github.ts";
import { ingest } from "./ingest.ts";
import { investigate } from "./investigate.ts";
import { publishIssue } from "./issue.ts";
import { createModel, modelSchema } from "./model.ts";
import { createWorkspace, repositorySchema, type Workspace } from "./repository.ts";
import { Toolbox } from "./tools.ts";
import { runWorkflow, type Environment } from "./workflow.ts";

const stageSchema = z.object({
  repository: repositorySchema,
  event: eventSchema,
  config: configSchema.prefault({}),
});
const toolsSchema = stageSchema.extend({
  calls: z.array(z.object({ name: z.string(), arguments: z.unknown() })),
});
const investigateSchema = stageSchema.extend({ model: modelSchema });
const ingestSchema = z.object({
  events: z.string(),
  filters: z.object({ runId: z.string().optional(), release: z.string().optional() }).optional(),
});
const publishSchema = z.object({
  report: z.unknown(),
  evidence: z.array(evidenceSchema),
  incidentKey: z.string().min(1),
  github: githubSchema,
});

async function withWorkspace<T>(
  input: z.infer<typeof stageSchema>,
  env: Environment,
  action: (workspace: Workspace) => Promise<T>,
): Promise<T> {
  const workspace = await createWorkspace(input.repository, input.event, env.workRoot);
  try {
    return await action(workspace);
  } finally {
    await workspace.remove();
  }
}

const gradeSchema = z.object({
  run: z.record(z.string(), z.unknown()),
  label: gradeLabelSchema,
});
const judgeSchema = z.object({ run: z.unknown(), model: modelSchema });

type Operation = (body: Record<string, unknown>, env: Environment) => Promise<unknown>;

const operations = new Map<unknown, Operation>([
  ["run", (body, env) => runWorkflow(body.input, env)],
  [
    "ingest",
    async (body) => {
      const { events, filters } = ingestSchema.parse(body);
      return ingest(events, filters);
    },
  ],
  [
    "tools",
    async (body, env) => {
      const input = toolsSchema.parse(body);
      const { event, config } = input;
      return withWorkspace(input, env, async (workspace) => {
        const { root, baseSha, baseTests } = workspace;
        const application = new Application(workspace);
        const { outputBytes } = config;
        const toolbox = new Toolbox({
          root,
          event,
          outputBytes,
          repair: { application, baseTests, baseSha },
        });
        const results = [];
        for (const call of input.calls) results.push(await toolbox.call(call.name, call.arguments));
        return { results, changedFiles: await workspace.changedFiles(), baseSha };
      });
    },
  ],
  [
    "investigate",
    async (body, env) => {
      const input = investigateSchema.parse(body);
      const { event, config } = input;
      const session = await createModel(input.model, env.secrets);
      return withWorkspace(input, env, async ({ root }) => {
        const toolbox = new Toolbox({ root, event, outputBytes: config.outputBytes });
        const incidentKey = keyOf(event);
        const stage = await investigate({ event, config, toolbox, session, incidentKey });
        return { mode: session.mode, ...stage };
      });
    },
  ],
  [
    "publish_issue",
    async (body, env) =>
      publishIssue({ ...publishSchema.parse(body), token: env.secrets.githubToken }),
  ],
  [
    "grade",
    async (body) => {
      const { run, label } = gradeSchema.parse(body);
      return grade(run, label);
    },
  ],
  ["suite", (body, env) => runSuite(body, env)],
  [
    "compare",
    async (body) => {
      const { left, right } = compareSchema.parse(body);
      return compare(left, right);
    },
  ],
  [
    "judge",
    async (body, env) => {
      const { run, model } = judgeSchema.parse(body);
      return judge(run, model, env.secrets);
    },
  ],
  ["calibrate", async (body) => calibrate(calibrationSchema.parse(body).rows)],
]);

/** Адаптер автопроверки: разбирает запрос и вызывает те же функции, что и CLI. */
export async function check(body: unknown, env: Environment): Promise<unknown> {
  try {
    const request = z.record(z.string(), z.unknown()).parse(body);
    const operation = operations.get(request.operation);
    if (!operation) throw new CodeError("UNKNOWN_OPERATION");
    return await operation(request, env);
  } catch (error) {
    if (error instanceof CodeError) {
      return { error: error.code, ...(error.detail ? { detail: error.detail } : {}) };
    }
    if (error instanceof z.ZodError) {
      return { error: "INVALID_INPUT", detail: z.prettifyError(error) };
    }
    console.error(error);
    return { error: "INTERNAL_ERROR" };
  }
}
