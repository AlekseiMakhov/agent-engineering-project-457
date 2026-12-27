import { expect, test } from "vitest";
import { searchProducts } from "../src/search.ts";

test("finds a product", () => {
  const found = searchProducts(new URLSearchParams("q=книга"));
  expect(found.map((product) => product.id)).toEqual([1]);
});
