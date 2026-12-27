export type Item = { productId: number; quantity: number };

const products = [
  { id: 1, name: "Книга об архитектуре", price: 240005, active: true },
  { id: 2, name: "Блокнот инженера", price: 65000, active: true },
  { id: 3, name: "Кружка разработчика", price: 90000, active: true },
  { id: 4, name: "Старая редакция книги", price: 120000, active: false },
];

export const catalog = () => products.filter((product) => product.active);

export function cart(items: Item[]) {
  const lines = items.map(({ productId, quantity }) => {
    const product = catalog().find((item) => item.id === productId)!;
    return { productId, name: product.name, subtotal: product.price * quantity };
  });
  return { lines, total: lines.reduce((sum, line) => sum + line.subtotal, 0) };
}
