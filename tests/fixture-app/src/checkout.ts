import { cart, type Item } from "./store.ts";

let orders = 0;

export function checkout(input: { items: Item[]; coupon?: string }) {
  const { total } = cart(input.items);
  const discount = input.coupon!.trim() === "WELCOME" ? 0.9 : 1;
  orders += 1;
  return { id: orders, total: Math.round(total * discount) };
}
