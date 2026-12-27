import {
  Agent,
  MaxTurnsExceededError,
  ModelBehaviorError,
  Runner,
  tool,
  type AgentInputItem,
  type Model,
} from "@openai/agents";
import { CodeError, sha256, type Config, type Evidence, type SdkEvent } from "./domain.ts";
import type { ModelSession } from "./model.ts";
import { reportOutputType, validateReport, type Report } from "./report.ts";
import type { Toolbox, ToolResult } from "./tools.ts";

export type TraceEntry = { name: string; args: unknown; result: ToolResult };

export type Stage = {
  stop: string;
  detail?: string;
  report: Report | null;
  validationErrors: string[];
  evidence: Evidence[];
  trace: TraceEntry[];
  calls: number;
  turns: number;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  toolsHash: string;
};

export type StageOptions = {
  name: string;
  instructions: string;
  task: string;
  /** Свидетельства прошлых этапов, на которые отчёт тоже может ссылаться. */
  priorEvidence?: Evidence[];
  event: SdkEvent;
  incidentKey: string;
  toolbox: Toolbox;
  session: ModelSession;
  config: Config;
};

const add = (total: number | null, value: number | null) =>
  total === null || value === null ? null : total + value;

function rejectOnAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const abort = () => reject(new CodeError("TIME_BUDGET"));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

/** Считает расход этапа и останавливает его до обращения к модели сверх лимита. */
function meteredModel(
  options: StageOptions,
  stage: Stage,
  signal: AbortSignal,
  args: Map<string, unknown>,
) {
  const { session, config } = options;
  const model: Model = {
    async getResponse(request) {
      if (signal.aborted) throw new CodeError("TIME_BUDGET");
      if (stage.calls >= config.maxToolCalls) throw new CodeError("TOOL_BUDGET");
      if (stage.turns >= config.maxTurns) throw new CodeError("TURN_BUDGET");
      if (session.calls >= config.maxModelCalls) throw new CodeError("MODEL_BUDGET");
      stage.turns += 1;
      session.calls += 1;
      const response = await Promise.race([
        session.model.getResponse(request),
        rejectOnAbort(signal),
      ]);
      const spending = session.spending(response);
      stage.inputTokens = add(stage.inputTokens, spending.input);
      stage.outputTokens = add(stage.outputTokens, spending.output);
      stage.costUsd = add(stage.costUsd, spending.costUsd);
      for (const item of response.output) {
        if (item.type === "function_call") args.set(item.callId, item.arguments);
      }
      return response;
    },
    getStreamedResponse() {
      throw new Error("Потоковый режим не используется");
    },
  };
  return model;
}

function parseArguments(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function stopReason(error: unknown, signal: AbortSignal): { stop: string; detail?: string } {
  if (signal.aborted) return { stop: "TIME_BUDGET" };
  if (error instanceof CodeError) return { stop: error.code };
  if (error instanceof MaxTurnsExceededError) return { stop: "TURN_BUDGET" };
  return { stop: "MODEL_ERROR", detail: error instanceof Error ? error.message : String(error) };
}

/** Агентный цикл SDK: модель выбирает действия, код принимает или отклоняет отчёт. */
export async function runStage(options: StageOptions): Promise<Stage> {
  const { event, config, toolbox, priorEvidence = [] } = options;
  const stage: Stage = {
    stop: "COMPLETE",
    report: null,
    validationErrors: [],
    evidence: [],
    trace: [],
    calls: 0,
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    toolsHash: sha256(toolbox.definitions),
  };
  const signal = AbortSignal.timeout(config.timeoutMs);
  const callArguments = new Map<string, unknown>();

  const perform = async (name: string, args: unknown): Promise<string> => {
    // Лишний вызов не исполняется, а следующее обращение к модели остановит этап.
    if (stage.calls >= config.maxToolCalls) {
      return JSON.stringify({ ok: false, error: "TOOL_BUDGET" });
    }
    stage.calls += 1;
    const result = await toolbox.call(name, args, signal);
    stage.trace.push({ name, args, result });
    if (result.ok) {
      const known = new Set(stage.evidence.map((item) => item.id));
      stage.evidence.push(...(result.evidence ?? []).filter((item) => !known.has(item.id)));
    }
    return JSON.stringify(result);
  };
  // Вызовы одного ответа модели идут по порядку: проверка не должна обогнать запись файла.
  let queue: Promise<unknown> = Promise.resolve();
  const execute = (name: string, args: unknown): Promise<string> => {
    const result = queue.then(() => perform(name, args));
    queue = result.catch(() => undefined);
    return result;
  };

  const agent = new Agent({
    name: options.name,
    instructions: config.system ?? options.instructions,
    model: meteredModel(options, stage, signal, callArguments),
    tools: toolbox.definitions.map((definition) =>
      tool({ ...definition, strict: true, execute: (args) => execute(definition.name, args) }),
    ),
    outputType: reportOutputType,
  });
  const runner = new Runner({
    // Экспорт трассировки во внешний сервис выключен, журнал остаётся локальным.
    tracingDisabled: true,
    traceIncludeSensitiveData: false,
    toolNotFoundBehavior: "return_error_to_model",
    toolErrorFormatter: ({ kind, toolName, callId }) =>
      kind === "tool_not_found"
        ? execute(toolName, parseArguments(callArguments.get(callId)))
        : undefined,
  });

  let input: AgentInputItem[] = [{ role: "user", content: options.task }];
  const attempt = async () => {
    try {
      const maxTurns = Math.max(1, config.maxTurns - stage.turns);
      const result = await runner.run(agent, input, { maxTurns, signal });
      return { output: result.finalOutput as unknown, history: result.history };
    } catch (error) {
      // Итоговый ответ не разобрался как JSON: это отклонённый отчёт, а не сбой этапа.
      const invalid = error instanceof ModelBehaviorError && error.state && !signal.aborted;
      if (!invalid) throw error;
      return { output: undefined, history: error.state!.history };
    }
  };

  try {
    while (stage.report === null) {
      const { output, history } = await attempt();
      const verdict = validateReport(output, {
        incidentKey: options.incidentKey,
        eventId: event.event_id,
        evidence: [...priorEvidence, ...stage.evidence],
      });
      if (verdict.ok) {
        stage.report = verdict.report;
      } else {
        stage.validationErrors.push(verdict.code);
        const evidence = [...priorEvidence, ...stage.evidence].map((item) => item.id);
        const content = JSON.stringify({ rejected: verdict.code, availableEvidence: evidence });
        input = [...history, { role: "user", content }];
      }
    }
  } catch (error) {
    Object.assign(stage, stopReason(error, signal));
  }
  return stage;
}
