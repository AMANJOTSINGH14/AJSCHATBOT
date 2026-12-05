import { test } from "node:test";
import assert from "node:assert/strict";
import { addItem, createInventory, getQuantity } from "../src/inventory.js";
import { report } from "../src/report.js";

test("addItem accumulates quantities", () => {
  const inv = createInventory();
  addItem(inv, "apple", 2);
  addItem(inv, "apple", 3);
  assert.equal(getQuantity(inv, "apple"), 5);
});

test("addItem rejects negative quantities", () => {
  assert.throws(() => addItem(createInventory(), "apple", -1));
});

test("report lists items alphabetically", () => {
  const inv = createInventory();
  addItem(inv, "pear", 1);
  addItem(inv, "apple", 4);
  assert.equal(report(inv), "apple: 4\npear: 1");
});
