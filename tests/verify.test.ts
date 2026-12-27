import assert from "node:assert/strict";
import { describe, test, type TestContext } from "node:test";
import { check } from "../src/check.ts";
import type { Verification } from "../src/verify.ts";
import {
  applicationFiles,
  fixedApi,
  fixedCheckout,
  fixedStore,
  verifyApp,
  write,
} from "./application-fixture.ts";
import { makeEnvironment, makeEvent } from "./helpers.ts";

async function verify(t: TestContext, route: string, calls: object[]): Promise<Verification> {
  const body = {
    operation: "tools",
    repository: { files: applicationFiles },
    event: makeEvent({ tags: { route } }),
    calls: [...calls, verifyApp],
  };
  const reply = (await check(body, makeEnvironment(t))) as {
    results: { ok: boolean; data: Verification; evidence: { id: string }[] }[];
  };
  const { ok, data, evidence } = reply.results.at(-1)!;
  assert.ok(ok);
  assert.equal(evidence[0]!.id, `verification:${data.runId}`);
  return data;
}

describe("независимый сценарий", { concurrency: 3 }, () => {
  const names = {
    "/api/cart": ["target:cart:0", "target:cart:1", "target:cart:2"],
    "/api/orders": ["target:order:1", "target:order:2", "target:order:3"],
  };
  test("корзина и заказ проваливаются на исходной версии и проходят после исправления", async (t) => {
    const cases = [
      ["/api/cart", write("src/store.ts", fixedStore)],
      ["/api/orders", write("src/checkout.ts", fixedCheckout)],
    ] as const;
    for (const [route, change] of cases) {
      const [before, after] = await Promise.all([verify(t, route, []), verify(t, route, [change])]);
      assert.deepEqual([before.controlsPassed, before.errors], [true, 3], route);
      assert.equal(after.passed, true, after.failures.join("\n"));
      assert.deepEqual(
        after.checks.map((item) => item.name),
        ["control:catalog", "control:cart", "control:coupon", ...names[route]],
      );
    }
  });

  test("сломанная контрольная функция и незапустившийся сервер видны в результате", async (t) => {
    const noDiscount = fixedCheckout.replace("0.9", "1");
    const [control, crashed] = await Promise.all([
      verify(t, "/api/orders", [write("src/checkout.ts", noDiscount)]),
      verify(t, "/api/cart", [write("src/server.ts", 'throw new Error("boom");\n')]),
    ]);
    assert.deepEqual([control.passed, control.targetPassed], [false, true]);
    assert.equal(control.controlsPassed, false);
    assert.equal(crashed.checks.length, 6);
    assert.ok(crashed.checks.every((item) => !item.passed && item.status === null));
    assert.match(crashed.failures[0]!, /boom/);
  });

  test("searchUrl кандидата не уводит запрос на другой сервер", async (t) => {
    const outside = fixedApi.replace("`/api", "`http://127.0.0.1:1/api");
    const result = await verify(t, "/api/search", [write("public/api.js", outside)]);
    assert.equal(result.errors, 3);
    assert.match(result.failures[0]!, /за пределы приложения/);
  });
});
