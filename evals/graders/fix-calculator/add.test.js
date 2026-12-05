import { test } from "node:test";
import assert from "node:assert/strict";
import { add, multiply } from "../src/calc.js";

test("add handles positive, negative and fractional numbers", () => {
  assert.equal(add(2, 3), 5);
  assert.equal(add(-4, 1), -3);
  assert.equal(add(0.5, 0.25), 0.75);
});

test("multiply is unchanged", () => {
  assert.equal(multiply(6, 7), 42);
});
