import { test } from "node:test";
import assert from "node:assert/strict";
import { addItem, createInventory, getQuantity, restock } from "../src/inventory.js";
import { report } from "../src/report.js";

test("restock adds stock, also for new items", () => {
  const inv = createInventory();
  addItem(inv, "pear", 1);
  restock(inv, "pear", 4);
  restock(inv, "fig", 2);
  assert.equal(getQuantity(inv, "pear"), 5);
  assert.equal(getQuantity(inv, "fig"), 2);
});

test("restock rejects zero, negative and non-integer quantities", () => {
  const inv = createInventory();
  for (const q of [0, -1, 1.5]) assert.throws(() => restock(inv, "pear", q), String(q));
});

test("report shows cumulative restocked totals and is unchanged for other items", () => {
  const inv = createInventory();
  addItem(inv, "apple", 1);
  addItem(inv, "kiwi", 3);
  restock(inv, "apple", 2);
  restock(inv, "apple", 3);
  assert.equal(report(inv), "apple: 6 (restocked 5)\nkiwi: 3");
});
