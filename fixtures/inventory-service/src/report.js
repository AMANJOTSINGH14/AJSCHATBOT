export function report(inventory) {
  return [...inventory.items.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((item) => `${item.name}: ${item.quantity}`)
    .join("\n");
}
