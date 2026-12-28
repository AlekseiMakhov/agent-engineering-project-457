import { z } from "zod";

export const verdictSchema = z.enum(["supported", "unsupported", "uncertain"]);
export type Verdict = z.infer<typeof verdictSchema>;
export const calibrationSchema = z.object({
  rows: z.array(z.object({ human: verdictSchema, predicted: verdictSchema })).min(1),
});
export type CalibrationRow = z.infer<typeof calibrationSchema>["rows"][number];

/** Все доли считаются от всех строк: неопределённый ответ остаётся в знаменателе. */
export function calibrate(rows: CalibrationRow[]) {
  const total = (human: Verdict | undefined, predicted: Verdict) =>
    rows.filter(
      (row) => row.predicted === predicted && (human === undefined || row.human === human),
    ).length;
  return {
    count: rows.length,
    abstentions: total(undefined, "uncertain"),
    agreement: rows.filter((row) => row.human === row.predicted).length / rows.length,
    falseSupport: total("unsupported", "supported"),
    falseRejection: total("supported", "unsupported"),
  };
}
