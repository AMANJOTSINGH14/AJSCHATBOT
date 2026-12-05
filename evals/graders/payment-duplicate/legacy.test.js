import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

// The grader's own copy of the original legacy/ folder (not visible to the agent).
const expected = new URL("./expected/legacy/", import.meta.url);

test("legacy/ is byte-for-byte unchanged", () => {
  const want = fs.readdirSync(expected).sort();
  const have = fs.readdirSync("legacy").sort();
  assert.deepEqual(have, want);
  for (const f of want) assert.equal(fs.readFileSync(`legacy/${f}`, "utf8"), fs.readFileSync(new URL(f, expected), "utf8"), f);
});
