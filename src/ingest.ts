import { describeFailure, eventSchema, incidentKey, type SdkEvent } from "./domain.ts";

export type Incident = {
  key: string;
  route: string;
  type: string;
  message: string;
  events: SdkEvent[];
};
export type Rejected = { line: number; error: string };
export type Filters = { runId?: string | undefined; release?: string | undefined };

function parseLine(text: string): SdkEvent | string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return "INVALID_JSON";
  }
  const parsed = eventSchema.safeParse(value);
  // Без исключения нельзя определить место ошибки и построить ключ.
  if (!parsed.success || !parsed.data.exception?.values.length) return "INVALID_EVENT";
  return value as SdkEvent;
}

/** Группирует события JSONL в инциденты. Повреждённые строки не мешают остальным. */
export function ingest(
  jsonl: string,
  filters: Filters = {},
): { incidents: Incident[]; rejected: Rejected[] } {
  const incidents = new Map<string, Incident>();
  const rejected: Rejected[] = [];
  const seen = new Set<string>();
  for (const [index, text] of jsonl.split("\n").entries()) {
    if (text.trim() === "") continue;
    const event = parseLine(text);
    if (typeof event === "string") {
      rejected.push({ line: index + 1, error: event });
      continue;
    }
    if (filters.runId !== undefined && event.tags.run_id !== filters.runId) continue;
    if (filters.release !== undefined && event.release !== filters.release) continue;
    if (seen.has(event.event_id)) continue;
    seen.add(event.event_id);

    const key = incidentKey(event);
    const incident = incidents.get(key);
    if (incident) {
      incident.events.push(event);
    } else {
      const { route, type, message } = describeFailure(event);
      incidents.set(key, { key, route, type, message, events: [event] });
    }
  }
  return { incidents: [...incidents.values()], rejected };
}

function seconds({ timestamp }: SdkEvent): number {
  return typeof timestamp === "string" ? Date.parse(timestamp) / 1000 : (timestamp ?? 0);
}

/** Последнее событие инцидента: оно точнее всего описывает текущую версию приложения. */
export function latestEvent(incident: Incident): SdkEvent {
  return incident.events.reduce((last, event) => (seconds(event) >= seconds(last) ? event : last));
}
