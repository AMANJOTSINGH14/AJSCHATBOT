export function createInventory() {
  return { items: new Map() };
}

export function addItem(inventory, name, quantity) {
  if (!Number.isInteger(quantity) || quantity < 0) {
    throw new Error("quantity must be a non-negative integer");
  }
  const item = inventory.items.get(name) ?? { name, quantity: 0 };
  item.quantity += quantity;
  inventory.items.set(name, item);
  return item;
}

export function getQuantity(inventory, name) {
  return inventory.items.get(name)?.quantity ?? 0;
}
