import { catalog } from "./store.ts";

export function searchProducts(params: URLSearchParams) {
  const query = params.get("q");
  if (query === null) throw new Error("Missing required search parameter q");
  return catalog().filter((item) => item.name.toLowerCase().includes(query.toLowerCase()));
}
