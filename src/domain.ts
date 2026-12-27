import { createHash } from "node:crypto";
import { z } from "zod";

const frameSchema = z.looseObject({
  filename: z.string().optional(),
  function: z.string().optional(),
  lineno: z.number().optional(),
  in_app: z.boolean().optional(),
});

const exceptionSchema = z.looseObject({
  type: z.string().optional(),
  value: z.string().optional(),
  stacktrace: z.looseObject({ frames: z.array(frameSchema).optional() }).optional(),
});

/** Запись Sentry SDK. Неизвестные поля сохраняются, их видит модель. */
export const eventSchema = z.looseObject({
  event_id: z.string().min(1),
  timestamp: z.union([z.number(), z.string()]).optional(),
  release: z.string().optional(),
  environment: z.string().optional(),
  tags: z.looseObject({
    route: z.string(),
    run_id: z.string().optional(),
    request_id: z.string().optional(),
  }),
  exception: z.looseObject({ values: z.array(exceptionSchema) }).optional(),
});
export type SdkEvent = z.infer<typeof eventSchema>;

export const evidenceSchema = z.object({ id: z.string(), kind: z.string(), value: z.unknown() });
export type Evidence = z.infer<typeof evidenceSchema>;

export const configSchema = z.object({
  maxTurns: z.int().min(1).default(25),
  maxToolCalls: z.int().min(1).default(50),
  maxModelCalls: z.int().min(1).default(40),
  timeoutMs: z.int().min(1).default(600_000),
  outputBytes: z.int().min(1).default(26_000),
  system: z.string().optional(),
});
export type Config = z.infer<typeof configSchema>;

/** Отказ с кодом из контракта. Код попадает в `error` ответа или в `stop` результата. */
export class CodeError extends Error {
  readonly code: string;
  readonly detail: string | undefined;

  constructor(code: string, detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.detail = detail;
  }
}

export function sha256(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return createHash("sha256").update(text).digest("hex");
}

export function describeFailure(event: SdkEvent) {
  const exception = event.exception?.values.at(-1);
  // Кадры Sentry идут от внешнего вызова к месту исключения.
  const frame = exception?.stacktrace?.frames?.findLast((item) => item.in_app);
  const filename = frame?.filename ?? "";
  const root = filename.lastIndexOf("/src/");
  return {
    route: event.tags.route,
    type: exception?.type ?? "",
    message: exception?.value ?? "",
    file: root === -1 ? filename.replace(/^src\//, "") : filename.slice(root + "/src/".length),
    function: frame?.function ?? "",
  };
}

/** Номер строки, релиз и метки запроса в ключ не входят, поэтому он переживает правки кода. */
export function incidentKey(event: SdkEvent): string {
  const failure = describeFailure(event);
  const place = [failure.route, failure.type, failure.file, failure.function];
  return sha256(place).slice(0, 24);
}
