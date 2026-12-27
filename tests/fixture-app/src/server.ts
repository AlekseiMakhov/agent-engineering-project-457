import { createServer, type IncomingMessage } from "node:http";
import { checkout } from "./checkout.ts";
import { searchProducts } from "./search.ts";
import { cart, catalog } from "./store.ts";

const { HOST, PORT, RELEASE: release, RUN_ID: runId } = process.env;

async function route(request: IncomingMessage, url: URL): Promise<unknown> {
  if (url.pathname === "/health") return { status: "ok", release, runId };
  if (url.pathname === "/api/products") return { products: catalog() };
  if (url.pathname === "/api/search") return { products: searchProducts(url.searchParams) };
  if (url.pathname === "/api/cart") {
    const ids = url.searchParams.has("saved") ? [1, 4] : [1];
    return cart(ids.map((productId) => ({ productId, quantity: 1 })));
  }
  const chunks: Buffer[] = [];
  for await (const chunk of request as AsyncIterable<Buffer>) chunks.push(chunk);
  return checkout(JSON.parse(Buffer.concat(chunks).toString()));
}

createServer(async (request, response) => {
  try {
    const reply = await route(request, new URL(request.url ?? "/", "http://localhost"));
    response.end(JSON.stringify(reply));
  } catch (error) {
    response.statusCode = 500;
    response.end(JSON.stringify({ error: String(error) }));
  }
}).listen(Number(PORT), HOST);
