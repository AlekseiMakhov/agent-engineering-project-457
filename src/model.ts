import { OpenAIProvider, Usage, type Model, type ModelResponse } from "@openai/agents";
import { z } from "zod";
import { CodeError } from "./domain.ts";
import type { Secrets } from "./secrets.ts";

const replySchema = z.object({
  calls: z
    .array(z.object({ id: z.string(), name: z.string(), arguments: z.unknown() }))
    .default([]),
  report: z.unknown().optional(),
  inputTokens: z.number().nullish(),
  outputTokens: z.number().nullish(),
  costUsd: z.number().nullish(),
});
type Reply = z.infer<typeof replySchema>;

export const modelSchema = z.discriminatedUnion("provider", [
  z.object({
    provider: z.literal("scripted"),
    id: z.string().optional(),
    replies: z.array(replySchema),
  }),
  z.object({ provider: z.literal("openai"), id: z.string().min(1) }),
  z.object({
    provider: z.literal("compatible"),
    id: z.string().min(1),
    /** Без поля берётся MODEL_BASE_URL. */
    baseUrl: z.url().optional(),
  }),
]);
export type ModelSpec = z.infer<typeof modelSchema>;

/** Расход одного обращения. Неизвестное значение остаётся null. */
export type Spending = { input: number | null; output: number | null; costUsd: number | null };

export type ModelSession = {
  mode: "mock" | "live";
  id: string;
  model: Model;
  spending(response: ModelResponse): Spending;
  /** Обращения к модели за весь проход, общие для всех этапов. */
  calls: number;
};

/** Подставная модель. Решения заданы заранее, а Runner и инструменты настоящие. */
function scriptedModel(replies: Reply[]): Model {
  let turn = 0;
  return {
    async getResponse() {
      const reply = replies[Math.min(turn, replies.length - 1)];
      turn += 1;
      if (!reply || (reply.calls.length === 0 && reply.report === undefined)) {
        throw new CodeError("EMPTY_MODEL_REPLY");
      }
      const output: ModelResponse["output"] = reply.calls.map((call) => ({
        type: "function_call",
        // Последний ответ повторяется, поэтому id вызова дополняется номером хода.
        callId: `${call.id}-${turn}`,
        name: call.name,
        arguments: JSON.stringify(call.arguments ?? {}),
        status: "completed",
      }));
      if (output.length === 0) {
        output.push({
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: JSON.stringify(reply.report) }],
        });
      }
      const { inputTokens = null, outputTokens = null, costUsd = null } = reply;
      return {
        usage: new Usage(),
        output,
        providerData: { spending: { input: inputTokens, output: outputTokens, costUsd } },
      };
    },
    getStreamedResponse() {
      throw new Error("Потоковый режим не используется");
    },
  };
}

export async function createModel(spec: ModelSpec, secrets: Secrets): Promise<ModelSession> {
  if (spec.provider === "scripted") {
    return {
      mode: "mock",
      id: spec.id ?? "scripted",
      model: scriptedModel(spec.replies),
      spending: (response) => response.providerData?.spending as Spending,
      calls: 0,
    };
  }
  const openai = spec.provider === "openai";
  const apiKey = secrets.modelKey;
  if (!apiKey) throw new CodeError("MODEL_KEY_REQUIRED", "MODEL_API_KEY");
  const baseURL = openai ? undefined : (spec.baseUrl ?? secrets.modelBaseUrl);
  // Без адреса SDK отправил бы ключ другого провайдера в OpenAI.
  if (!openai && !baseURL) throw new CodeError("MODEL_BASE_URL_REQUIRED", "MODEL_BASE_URL");
  const provider = new OpenAIProvider({
    apiKey,
    useResponses: openai,
    ...(baseURL ? { baseURL } : {}),
  });
  return {
    mode: "live",
    id: spec.id,
    model: await provider.getModel(spec.id),
    // Настоящий запрос не бывает бесплатным: ноль означает, что провайдер не прислал учёт.
    spending: ({ usage }) => ({
      input: usage.inputTokens || null,
      output: usage.outputTokens || null,
      // SDK не передаёт стоимость. Её считают по токенам и прайсу отдельно от записи запуска.
      costUsd: null,
    }),
    calls: 0,
  };
}
