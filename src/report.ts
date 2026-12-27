import { z } from "zod";
import type { Evidence } from "./domain.ts";

const factSchema = z.object({ claim: z.string(), refs: z.array(z.string()) });

export const reportSchema = z.object({
  incidentKey: z.string(),
  title: z
    .string()
    .max(200)
    .refine((title) => title.trim() !== ""),
  facts: z.array(factSchema),
  hypotheses: z.array(
    factSchema.extend({ check: z.string().refine((check) => check.trim() !== "") }),
  ),
  questions: z.array(z.string()),
  action: z.string(),
  decision: z.enum(["repair", "needs_context"]).default("repair"),
});
export type Report = z.infer<typeof reportSchema>;

const strings = { type: "array", items: { type: "string" } };
const claim = { claim: { type: "string" }, refs: strings };

/** Схема для модели. Её соблюдение всё равно проверяет `validateReport`. */
export const reportOutputType = {
  type: "json_schema" as const,
  name: "incident_report",
  strict: true,
  schema: {
    type: "object" as const,
    properties: {
      incidentKey: { type: "string" },
      title: { type: "string" },
      facts: {
        type: "array",
        items: {
          type: "object",
          properties: claim,
          required: ["claim", "refs"],
          additionalProperties: false,
        },
      },
      hypotheses: {
        type: "array",
        items: {
          type: "object",
          properties: { ...claim, check: { type: "string" } },
          required: ["claim", "refs", "check"],
          additionalProperties: false,
        },
      },
      questions: strings,
      action: { type: "string" },
      decision: { type: "string", enum: ["repair", "needs_context"] },
    },
    required: ["incidentKey", "title", "facts", "hypotheses", "questions", "action", "decision"],
    additionalProperties: false as const,
  },
};

type Expected = { incidentKey: string; evidence: Evidence[]; eventId?: string };

/** Возвращает отчёт либо первый нарушенный код в порядке, заданном контрактом. */
export function validateReport(
  value: unknown,
  expected: Expected,
): { ok: true; report: Report } | { ok: false; code: string } {
  const parsed = reportSchema.safeParse(value);
  if (!parsed.success || parsed.data.incidentKey !== expected.incidentKey) {
    return { ok: false, code: "INVALID_REPORT" };
  }
  const report = parsed.data;
  const known = new Set(expected.evidence.map((item) => item.id));
  const supported = [...report.facts, ...report.hypotheses].every(
    (item) =>
      item.claim.trim() !== "" && item.refs.length > 0 && item.refs.every((ref) => known.has(ref)),
  );
  if (!supported) return { ok: false, code: "UNKNOWN_EVIDENCE" };

  const eventIds = expected.eventId
    ? [`event:${expected.eventId}`]
    : expected.evidence.filter((item) => item.kind === "event").map((item) => item.id);
  if (!report.facts.some((fact) => fact.refs.some((ref) => eventIds.includes(ref)))) {
    return { ok: false, code: "EVENT_EVIDENCE_REQUIRED" };
  }
  if (!expected.evidence.some((item) => item.kind === "source")) {
    return { ok: false, code: "SOURCE_EVIDENCE_REQUIRED" };
  }
  return { ok: true, report };
}
