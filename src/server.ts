import { createServer, type IncomingMessage, type Server } from "node:http";
import { check } from "./check.ts";
import type { Environment } from "./workflow.ts";

const MAX_BODY_BYTES = 4 * 1024 * 1024;

async function readBody(request: IncomingMessage): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    // Остаток дочитывается без сохранения, чтобы клиент получил ответ, а не обрыв.
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  return size > MAX_BODY_BYTES ? undefined : Buffer.concat(chunks).toString("utf8");
}

async function handleCheck(request: IncomingMessage, env: Environment): Promise<unknown> {
  const text = await readBody(request);
  if (text === undefined) return { error: "INPUT_LIMIT" };
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { error: "INVALID_JSON" };
  }
  return check(body, env);
}

export function createApp(env: Environment): Server {
  return createServer(async (request, response) => {
    const send = (status: number, value: unknown) => {
      response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify(value));
    };
    const { pathname } = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "GET" && pathname === "/health") return send(200, { status: "ok" });
    if (request.method !== "POST" || pathname !== "/check") {
      return send(404, { error: "NOT_FOUND" });
    }
    try {
      return send(200, await handleCheck(request, env));
    } catch (error) {
      console.error(error);
      return send(500, { error: "INTERNAL_ERROR" });
    }
  });
}
