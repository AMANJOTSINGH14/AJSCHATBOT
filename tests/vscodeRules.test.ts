import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { contentKey, textKey } from "../src/core/contentKey";
import { decide, isUtf8, plan, smallestEdit, type FileFacts } from "../vscode-extension/src/applyRules";
import { locateEngine, readEngineFile } from "../vscode-extension/src/engine";

// Milestone 17: the pure parts of the VS Code extension (no VS Code needed).

const k = (s: string) => textKey(s);
const facts = (over: Partial<FileFacts>): FileFacts => ({ path: "a.js", change: "modified", binary: false, baseKey: k("base"), agentKey: k("agent"), currentKey: k("base"), dirty: false, agentIsUtf8: true, ...over });

describe("Apply rules", () => {
  it("applies a modified file only when your text still equals the turn's start", () => {
    expect(decide(facts({})).action).toBe("text_edit");
    expect(decide(facts({ currentKey: k("agent") })).action).toBe("already_applied");
    const mine = decide(facts({ currentKey: k("mine") }));
    expect(mine).toEqual({ action: "conflict", reason: "You changed this file after the turn started." });
    const unsaved = decide(facts({ currentKey: k("mine"), dirty: true }));
    expect(unsaved.action).toBe("conflict");
    expect((unsaved as { reason: string }).reason).toMatch(/unsaved edits/);
    expect(decide(facts({ currentKey: null })).action).toBe("conflict");
  });

  it("creates only where nothing exists, deletes only unchanged files without unsaved edits", () => {
    expect(decide(facts({ change: "added", baseKey: null, currentKey: null })).action).toBe("create");
    expect(decide(facts({ change: "added", baseKey: null, currentKey: k("other") })).action).toBe("conflict");
    expect(decide(facts({ change: "deleted", agentKey: null })).action).toBe("delete");
    expect(decide(facts({ change: "deleted", agentKey: null, dirty: true })).action).toBe("conflict");
    expect(decide(facts({ change: "deleted", agentKey: null, currentKey: k("mine") })).action).toBe("conflict");
    expect(decide(facts({ change: "deleted", agentKey: null, currentKey: null })).action).toBe("already_applied");
  });

  it("never applies binary or non-UTF-8 files", () => {
    expect(decide(facts({ binary: true })).action).toBe("not_applied");
    expect(decide(facts({ agentIsUtf8: false })).action).toBe("not_applied");
    expect(isUtf8(Buffer.from("héllo"))).toBe(true);
    expect(isUtf8(Uint8Array.from([0xff, 0xfe, 0x41]))).toBe(false);
  });

  it("CRLF vs LF and a leading BOM count as the same text", () => {
    expect(contentKey(Buffer.from("a\r\nb\r\n"))).toBe(k("a\nb\n"));
    expect(contentKey(Buffer.from("﻿a\nb"))).toBe(k("a\nb"));
    expect(contentKey(Buffer.from("a\0b"))).not.toBe(contentKey(Buffer.from("a\0\0b")));
  });

  it("plans text edits, creates, deletes and reports the rest", () => {
    const p = plan([
      facts({ path: "m.js" }),
      facts({ path: "c.js", change: "added", baseKey: null, currentKey: null }),
      facts({ path: "d.js", change: "deleted", agentKey: null }),
      facts({ path: "x.js", currentKey: k("mine"), dirty: true }),
      facts({ path: "b.bin", binary: true }),
      facts({ path: "done.js", currentKey: k("agent") }),
    ]);
    expect(p.textEdits).toEqual(["m.js"]);
    expect(p.creates).toEqual(["c.js"]);
    expect(p.deletes).toEqual(["d.js"]);
    expect(p.conflicts.map((c) => c.path)).toEqual(["x.js"]);
    expect(p.notApplied.map((c) => c.path)).toEqual(["b.bin"]);
    expect(p.already).toEqual(["done.js"]);
  });
});

describe("smallestEdit", () => {
  const apply = (cur: string, e: ReturnType<typeof smallestEdit>) => (e ? cur.slice(0, e.start) + e.text + cur.slice(e.end) : cur);
  const cases: Array<[string, string, "lf" | "crlf", string]> = [
    ["a\nb\nc\n", "a\nB\nc\n", "lf", "a\nB\nc\n"],
    ["a\r\nb\r\nc\r\n", "a\nb\nc\nd\n", "crlf", "a\r\nb\r\nc\r\nd\r\n"],
    ["a\r\nb\r\n", "a\r\nx\r\nb\r\n", "crlf", "a\r\nx\r\nb\r\n"],
    ["x\r\n", "x\r\n\r\n", "crlf", "x\r\n\r\n"],
    ["one 😀 two", "one 😃 two", "lf", "one 😃 two"],
    ["", "new\n", "lf", "new\n"],
    ["old\n", "", "lf", ""],
    ["aaa", "aa", "lf", "aa"],
  ];
  for (const [cur, agent, eol, want] of cases) {
    it(`${JSON.stringify(cur)} → ${JSON.stringify(agent)} (${eol})`, () => {
      const e = smallestEdit(cur, agent, eol);
      expect(apply(cur, e)).toBe(want);
      if (e) {
        // Never cut a CRLF or a surrogate pair at either edge.
        for (const i of [e.start, e.end]) {
          expect(cur[i - 1] === "\r" && cur[i] === "\n").toBe(false);
          const c = cur.charCodeAt(i);
          expect(c >= 0xdc00 && c <= 0xdfff).toBe(false);
        }
      }
    });
  }
  it("touches only the changed line", () => {
    const cur = "line1\nline2\nline3\n";
    const e = smallestEdit(cur, "line1\nLINE2\nline3\n", "lf")!;
    expect(cur.slice(e.start, e.end)).toBe("line");
    expect(e.text).toBe("LINE");
  });
  it("returns null when only line endings differ", () => {
    expect(smallestEdit("a\r\nb", "a\nb", "crlf")).toBeNull();
  });
});

describe("finding Runback", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "rb-loc-"));
  fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "handoff-lab" }));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), "rb-other-"));

  it("uses the setting, then RUNBACK_ENGINE_PATH, then the folder the extension came from", () => {
    expect(locateEngine({ enginePath: repo }, path.join(other, "ext"), {})).toEqual({ enginePath: repo, dataDir: path.join(repo, ".data") });
    expect(locateEngine({}, path.join(other, "ext"), { RUNBACK_ENGINE_PATH: repo }).enginePath).toBe(repo);
    expect(locateEngine({}, path.join(repo, "vscode-extension"), {}).enginePath).toBe(repo);
    expect(locateEngine({ enginePath: other }, path.join(other, "ext"), {})).toEqual({ enginePath: null, dataDir: null });
  });
  it("a data folder setting wins over <enginePath>/.data", () => {
    expect(locateEngine({ enginePath: repo, dataDir: other }, "x", {}).dataDir).toBe(other);
    expect(locateEngine({ enginePath: repo }, "x", { RUNBACK_DATA_DIR: other }).dataDir).toBe(other);
  });
  it("ignores engine.json of a server that is no longer running", () => {
    fs.writeFileSync(path.join(other, "engine.json"), JSON.stringify({ version: 1, port: 1, pid: process.pid, token: "t", dataDir: other, startedAt: "" }));
    expect(readEngineFile(other)?.port).toBe(1);
    fs.writeFileSync(path.join(other, "engine.json"), JSON.stringify({ version: 1, port: 1, pid: 999_999_99, token: "t", dataDir: other, startedAt: "" }));
    expect(readEngineFile(other)).toBeNull();
  });
});

// ---- Milestone 19: Apply part of a file (hunks) ----
import { applyHunks, describeHunk, hunksOf } from "../vscode-extension/src/hunks";

describe("Apply part of a file: hunks", () => {
  const base = "a\nb\nc\nd\ne\nf\ng\n";
  const agent = "a\nB\nc\nd\ne2\ne3\nf\ng\nh\n";

  it("splits the change into blocks with the turn's line numbers", () => {
    const h = hunksOf(base, agent);
    expect(h.map((x) => [x.index, x.line, x.removed, x.added])).toEqual([
      [0, 2, ["b\n"], ["B\n"]],
      [1, 5, ["e\n"], ["e2\n", "e3\n"]],
      [2, 8, [], ["h\n"]],
    ]);
    expect(describeHunk(h[1]).label).toBe("Change lines 5–5 (−1 +2)");
    expect(describeHunk(h[2]).label).toBe("Add before line 8 (−0 +1)");
  });

  it("applies exactly the chosen blocks: none = the turn's version, all = the agent's", () => {
    expect(applyHunks(base, agent, [])).toBe(base);
    expect(applyHunks(base, agent, [0, 1, 2])).toBe(agent);
    expect(applyHunks(base, agent, [1])).toBe("a\nb\nc\nd\ne2\ne3\nf\ng\n");
    expect(applyHunks(base, agent, [0, 2])).toBe("a\nB\nc\nd\ne\nf\ng\nh\n");
  });

  it("works on CRLF files (compared as LF) and without a final newline", () => {
    const b = "one\r\ntwo\r\nkeep\r\nthree";
    const a = "one\r\nTWO\r\nkeep\r\nthree\r\nfour";
    const h = hunksOf(b, a);
    expect(h).toHaveLength(2);
    // The last line had no newline; the agent added one and a new line after it (one block).
    expect(h[1]).toMatchObject({ line: 4, removed: ["three"], added: ["three\n", "four"] });
    expect(applyHunks(b, a, [0])).toBe("one\nTWO\nkeep\nthree");
    expect(applyHunks(b, a, [1])).toBe("one\ntwo\nkeep\nthree\nfour");
    expect(applyHunks(b, a, [0, 1])).toBe("one\nTWO\nkeep\nthree\nfour");
  });

  it("deleted blocks and an empty base", () => {
    expect(applyHunks("x\ny\nz\n", "x\nz\n", [0])).toBe("x\nz\n");
    expect(applyHunks("", "new\n", [0])).toBe("new\n");
    expect(hunksOf("same\n", "same\r\n")).toEqual([]);
  });
});
