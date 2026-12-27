import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { CodeError } from "./domain.ts";
import { applicationEnvironment, runCommand, startProcess } from "./process.ts";
import type { Workspace } from "./repository.ts";

export type Check = { name: string; status: number | null; passed: boolean };
export type Verification = {
  passed: boolean;
  targetPassed: boolean;
  controlsPassed: boolean;
  release: string;
  runId: string;
  errors: number;
  successes: number;
  checks: Check[];
  /** Пояснения к проваленным запросам для модели и журнала. */
  failures: string[];
};

const STARTUP_MS = 15_000;
const REQUEST_MS = 10_000;
const TARGETS = 3;
const SEARCH_TERMS = ["Книга", "бЛоКнОт", "not-a-product-739"];

const productSchema = z.object({ id: z.number(), name: z.string(), price: z.number() });
const productsSchema = z.object({ products: z.array(productSchema) });
const cartSchema = z.object({
  total: z.number(),
  lines: z.array(z.object({ productId: z.number() })),
});
const orderSchema = z.object({ id: z.int(), total: z.number() });
type Product = z.infer<typeof productSchema>;

type Scenario = {
  name: string;
  path: string;
  body?: unknown;
  /** Возвращает пояснение, если содержимое ответа не подходит. */
  problem(reply: unknown): string | undefined;
};

const differs = (label: string, actual: unknown, expected: unknown) =>
  JSON.stringify(actual) === JSON.stringify(expected)
    ? undefined
    : `${label}: ожидалось ${JSON.stringify(expected)}, получено ${JSON.stringify(actual)}`;

function cartProblem(reply: unknown, first: Product): string | undefined {
  const cart = cartSchema.safeParse(reply);
  if (!cart.success) return "ответ не похож на корзину";
  const products = cart.data.lines.map((line) => line.productId);
  return differs("total", cart.data.total, first.price) ?? differs("товары", products, [first.id]);
}

function orderProblem(reply: unknown, total: number): string | undefined {
  const order = orderSchema.safeParse(reply);
  if (!order.success) return "ответ не похож на заказ";
  return differs("total", order.data.total, total);
}

const orderOf = (first: Product, quantity: number, extra = {}) => ({
  items: [{ productId: first.id, quantity }],
  ...extra,
});

/** Адреса строит клиентский код кандидата, поэтому он выполняется в отдельном процессе. */
async function clientSearchPaths(workspace: Workspace, signal?: AbortSignal): Promise<string[]> {
  const script = `const { searchUrl } = await import("./public/api.js");
    console.log("URLS:" + JSON.stringify(${JSON.stringify(SEARCH_TERMS)}.map((term) => searchUrl(term))));`;
  const { output } = await runCommand("node", ["--input-type=module", "--eval", script], {
    cwd: workspace.root,
    env: applicationEnvironment(workspace.home),
    timeoutMs: REQUEST_MS,
    signal,
  });
  const line = output.split("\n").findLast((item) => item.startsWith("URLS:"));
  try {
    return z
      .array(z.string())
      .length(TARGETS)
      .parse(JSON.parse(line!.slice("URLS:".length)));
  } catch {
    return [];
  }
}

type RouteScenarios = (first: Product, catalog: Product[], paths: string[]) => Scenario[];

const targets: Record<string, RouteScenarios> = {
  "/api/search": (_first, catalog, paths) =>
    SEARCH_TERMS.map((term, index) => ({
      name: `target:search:${index}`,
      path: paths[index] ?? "",
      problem(reply) {
        const found = productsSchema.safeParse(reply);
        if (!found.success) return "ответ не похож на список товаров";
        const expected = catalog.filter((item) =>
          item.name.toLowerCase().includes(term.toLowerCase()),
        );
        const ids = (items: Product[]) => items.map((item) => item.id);
        return differs(`товары по запросу «${term}»`, ids(found.data.products), ids(expected));
      },
    })),
  "/api/cart": (first) =>
    [0, 1, 2].map((index) => ({
      name: `target:cart:${index}`,
      path: "/api/cart?saved=1",
      problem: (reply) => cartProblem(reply, first),
    })),
  "/api/orders": (first) =>
    [1, 2, 3].map((quantity) => ({
      name: `target:order:${quantity}`,
      path: "/api/orders",
      body: orderOf(first, quantity),
      problem: (reply) => orderProblem(reply, first.price * quantity),
    })),
};

export function assertRoute(route: string): void {
  if (!Object.hasOwn(targets, route)) throw new CodeError("UNSUPPORTED_ROUTE", route);
}

export async function freePort(): Promise<number> {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, "close");
  return port;
}

/**
 * Независимая проверка: поднимает приложение из рабочей копии на пустой базе и повторяет
 * действия пользователя. Сценарий задан здесь, модель его не видит и не меняет.
 */
export async function verifyApplication(
  workspace: Workspace,
  options: { route: string; release: string; signal?: AbortSignal | undefined },
): Promise<Verification> {
  const { route, release, signal } = options;
  assertRoute(route);
  const runId = randomUUID();
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const paths = route === "/api/search" ? await clientSearchPaths(workspace, signal) : [];
  const server = startProcess("node", ["src/server.ts"], {
    cwd: workspace.root,
    env: {
      ...applicationEnvironment(workspace.home),
      HOST: "127.0.0.1",
      PORT: String(port),
      DATA_DIR: await mkdtemp(join(workspace.home, "data-")),
      RELEASE: release,
      RUN_ID: runId,
    },
    signal,
  });

  const send = async (path: string, body?: unknown) => {
    const url = new URL(path, base);
    // Адрес из кода кандидата не должен увести запрос на другой сервер.
    if (url.origin !== base) throw new Error(`адрес ведёт за пределы приложения: ${url.origin}`);
    const response = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      headers: { "x-run-id": runId, "content-type": "application/json" },
      redirect: "error",
      signal: AbortSignal.any([AbortSignal.timeout(REQUEST_MS), ...(signal ? [signal] : [])]),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let reply: unknown = text;
    try {
      reply = JSON.parse(text);
    } catch {
      // Проверка содержимого сама отклонит ответ не в формате JSON.
    }
    return { status: response.status, ok: response.ok, reply };
  };

  const checks: Check[] = [];
  const failures: string[] = [];
  const perform = async ({ name, path, body, problem }: Scenario): Promise<unknown> => {
    let status: number | null = null;
    let reply: unknown;
    let reason: string | undefined;
    try {
      if (path === "") throw new Error("searchUrl кандидата не вернула адрес");
      const response = await send(path, body);
      ({ status, reply } = response);
      reason = response.ok ? problem(reply) : `статус ${status}: ${JSON.stringify(reply)}`;
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
    checks.push({ name, status, passed: reason === undefined });
    if (reason !== undefined) failures.push(`${name}: ${reason}`.slice(0, 500));
    return reply;
  };

  const waitUntilReady = async (): Promise<boolean> => {
    const deadline = Date.now() + STARTUP_MS;
    while (Date.now() < deadline && server.running() && !signal?.aborted) {
      // Релиз и запуск подтверждают, что отвечает именно эта копия.
      const health = await send("/health").catch(() => undefined);
      const { release: actual, runId: actualRun } = Object(health?.reply);
      if (health?.ok && actual === release && actualRun === runId) return true;
      await sleep(50);
    }
    return false;
  };

  try {
    if (!(await waitUntilReady())) {
      failures.push(`приложение не запустилось: ${server.output().slice(-1_000)}`);
    }
    const reply = await perform({
      name: "control:catalog",
      path: "/api/products",
      problem: (value) => {
        const count = productsSchema.safeParse(value).data?.products.length;
        return differs("число товаров", count ?? null, 3);
      },
    });
    const catalog = productsSchema.safeParse(reply).data?.products ?? [];
    // Без каталога остальные запросы всё равно выполняются, но пройти не могут.
    const first = catalog[0] ?? { id: 0, name: "", price: Number.NaN };
    const scenarios: Scenario[] = [
      {
        name: "control:cart",
        path: "/api/cart",
        problem: (value) => cartProblem(value, first),
      },
      {
        name: "control:coupon",
        path: "/api/orders",
        body: orderOf(first, 1, { coupon: "WELCOME" }),
        problem: (value) => orderProblem(value, Math.round(first.price * 0.9)),
      },
      ...targets[route]!(first, catalog, paths),
    ];
    for (const scenario of scenarios) await perform(scenario);
  } finally {
    await server.stop();
  }

  const target = checks.filter((item) => item.name.startsWith("target:"));
  const successes = target.filter((item) => item.passed).length;
  const targetPassed = target.length === TARGETS && successes === TARGETS;
  const controlsPassed = checks
    .filter((item) => item.name.startsWith("control:"))
    .every((item) => item.passed);
  return {
    passed: targetPassed && controlsPassed,
    targetPassed,
    controlsPassed,
    release,
    runId,
    errors: target.length - successes,
    successes,
    checks,
    failures,
  };
}
