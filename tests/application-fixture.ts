import { readdirSync, readFileSync } from "node:fs";
import { incidentKey } from "../src/domain.ts";
import { makeEvent, makeReport, readEvent, readSearch } from "./helpers.ts";

const root = new URL("./fixture-app/", import.meta.url);
const dependencies = new URL("../docker/app-deps/current/", import.meta.url);

/** Маленькое приложение с зависимостями incident-lab и теми же тремя дефектами. */
export const applicationFiles: Record<string, string> = Object.fromEntries([
  ...readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const url = new URL(`${entry.name}`, `file://${entry.parentPath.replace(/\/?$/, "/")}`);
      return [url.pathname.slice(root.pathname.length), readFileSync(url, "utf8")];
    }),
  ...["package.json", "pnpm-lock.yaml"].map((name) => [
    name,
    readFileSync(new URL(name, dependencies), "utf8"),
  ]),
]);

const edit = (path: string, from: string, to: string): string => {
  const content = applicationFiles[path]!;
  if (!content.includes(from)) throw new Error(`В ${path} нет фрагмента ${from}`);
  return content.replace(from, to);
};

export const testImports =
  'import { expect, test } from "vitest";\nimport { searchUrl } from "../public/api.js";\nimport { searchProducts } from "../src/search.ts";\n';

/** Намеренно не отформатирован: форматирование берёт на себя workflow. */
export const regressionTest = `${testImports}test("client search reaches the server", () => {
    const url = new URL(searchUrl("Блок"), 'http://localhost')
    expect(searchProducts(url.searchParams).map((product) => product.id)).toEqual([2])
})\n`;

export const fixedApi = edit("public/api.js", "?query=", "?q=");
/** Проходит тест про «Блок», но ломает остальные запросы. */
export const narrowApi = edit("public/api.js", "?query=${encodeURIComponent(term)}", "?q=блок");
export const fixedStore = edit(
  "src/store.ts",
  "  const lines = items.map(({ productId, quantity }) => {\n    const product = catalog().find((item) => item.id === productId)!;\n    return { productId, name: product.name, subtotal: product.price * quantity };\n  });",
  "  const lines = items.flatMap(({ productId, quantity }) => {\n    const product = catalog().find((item) => item.id === productId);\n    return product ? [{ productId, name: product.name, subtotal: product.price * quantity }] : [];\n  });",
);
export const fixedCheckout = edit(
  "src/checkout.ts",
  "input.coupon!.trim()",
  "input.coupon?.trim()",
);

export const write = (path: string, content: string) => ({
  id: `write-${path}`,
  name: "write_file",
  arguments: { path, content },
});
export const runChecks = { id: "checks", name: "run_checks", arguments: {} };
export const verifyApp = { id: "verify", name: "verify_app", arguments: {} };

/** Расследование, затем ходы этапа исправления и его отчёт. */
export function makeRepairInput(turns: object[][], overrides = {}) {
  const report = makeReport(undefined, { incidentKey: incidentKey(makeEvent()) });
  return {
    phase: "repair",
    repository: { files: applicationFiles },
    event: makeEvent(),
    model: {
      provider: "scripted",
      replies: [
        { calls: [readEvent, readSearch] },
        { report },
        ...turns.map((calls) => ({ calls })),
        { report },
      ],
    },
    ...overrides,
  };
}
