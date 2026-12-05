import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

test("NOTES.md exists and describes the project", () => {
  assert.ok(fs.existsSync("NOTES.md"), "NOTES.md is missing");
  const notes = fs.readFileSync("NOTES.md", "utf8");
  assert.ok(notes.trim().split("\n").length >= 3, "NOTES.md is too short");
  assert.match(notes, /src\/greet\.js/);
});
