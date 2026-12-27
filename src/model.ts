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
    baseUrl: z.url(),
  }),
]);
export type ModelSpec = z.infer<typeof modelSchema>;

export type Tokens = { input: number | null; output: number | null };

export type ModelSession = {
  mode: "mock" | "live";
  id: string;
  model: Model;
  tokens(response: ModelResponse): Tokens;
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
      const { inputTokens = null, outputTokens = null } = reply;
      return {
        usage: new Usage(),
        output,
        providerData: { tokens: { input: inputTokens, output: outputTokens } },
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
      tokens: (response) => response.providerData?.tokens as Tokens,
      calls: 0,
    };
  }
  const openai = spec.provider === "openai";
  const apiKey = openai ? secrets.openaiKey : secrets.modelKey;
  if (!apiKey) {
    throw new CodeError("MODEL_KEY_REQUIRED", openai ? "OPENAI_API_KEY" : "MODEL_API_KEY");
  }
  const provider = new OpenAIProvider({
    apiKey,
    useResponses: openai,
    ...(openai ? {} : { baseURL: spec.baseUrl }),
  });
  return {
    mode: "live",
    id: spec.id,
    model: await provider.getModel(spec.id),
    // Настоящий запрос не бывает бесплатным: ноль означает, что провайдер не прислал учёт.
    tokens: ({ usage }) => ({
      input: usage.inputTokens || null,
      output: usage.outputTokens || null,
    }),
    calls: 0,
  };
}
