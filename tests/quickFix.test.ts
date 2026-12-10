import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appPaths } from "../src/config";
import { createApp } from "../src/server/app";
import { getRun, openDb } from "../src/store/db";
import { startWorker } from "../src/worker/worker";
import { nodeTooOld, parseNodeVersion } from "../vscode-extension/src/autoStart";
import { quickFixMessage, quickFixTitle } from "../vscode-extension/src/quickFixText";
import { cleanTerminalOutput, MAX_TERMINAL_CHARS, RECENT_FAILURE_MS, stripAnsi, tailOf, terminalChipDefault, terminalChipLabel, terminalChipText, type TerminalRun } from "../vscode-extension/src/terminalText";
import { zip, zipNames } from "../vscode-extension/package.mjs";
import { anthropicMessage, anthropicStream, FakeHttp, type RecordedRequest } from "./fakeProviders";
import { FakeSandbox, rmrf, tmpDir, waitFor } from "./helpers";

// Milestone 21: the pure parts of "Fix with Runback", the terminal chip, the automatic start and the
// .vsix writer, and (engine side, fake provider HTTP, $0) that a quick fix on Auto is light work
// with no tie-breaker call.

const FILE = "import fs from 'node:fs';\nconst a = 1;\nexport function read(p) {\n  return fs.readFileSync(p, 'utf8');\n}\nexport const b = 2;\nexport const c = 3;\nexport const d = 4;\n";

describe("Fix with Runback: the message", () => {
  it("names the file, line, severity, problem, source and code, with numbered lines around it", () => {
    const m = quickFixMessage({ rel: "src/a.js", line: 2, severity: "warning", message: "'a' is assigned a value\n  but never used", source: "eslint", code: "no-unused-vars", text: FILE });
    expect(m).toBe(
      [
        "Fix this problem in src/a.js, line 2: warning: 'a' is assigned a value but never used (eslint no-unused-vars).",
        "Change only what's needed to fix it and keep everything else as it is.",
        "",
        "Lines 1–5 of src/a.js (> marks line 2):",
        "```",
        "  1 | import fs from 'node:fs';",
        "> 2 | const a = 1;",
        "  3 | export function read(p) {",
        "  4 |   return fs.readFileSync(p, 'utf8');",
        "  5 | }",
        "```",
      ].join("\n"),
    );
  });

  it("keeps the excerpt inside the file, pads line numbers, and works without a source or code", () => {
    const text = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`).join("\r\n");
    const m = quickFixMessage({ rel: "b.ts", line: 12, severity: "error", message: "Unexpected token", text });
    expect(m.split("\n")[0]).toBe("Fix this problem in b.ts, line 12: error: Unexpected token.");
    expect(m).toContain("Lines 9–12 of b.ts (> marks line 12):");
    expect(m).toContain("   9 | line 9\n  10 | line 10\n  11 | line 11\n> 12 | line 12\n```");
    // A line number past the end (the file changed) points at the last line.
    expect(quickFixMessage({ rel: "b.ts", line: 99, severity: "error", message: "x", text })).toContain("line 12: error: x.");
  });

  it("a short title for the Quick Fix menu", () => {
    expect(quickFixTitle("Cannot find name 'foo'.")).toBe("Fix with Runback: Cannot find name 'foo'.");
    const long = quickFixTitle(`Type '{ a: string; }' is not assignable to type 'B'.\n  Property 'b' is missing in type '{ a: string; }' but required in type 'B'.`);
    expect(long.length).toBeLessThanOrEqual("Fix with Runback: ".length + 60);
    expect(long.endsWith("…")).toBe(true);
  });
});

describe("terminal chip", () => {
  const run = (over: Partial<TerminalRun>): TerminalRun => ({ command: "npm test", exitCode: 1, output: "boom", cut: 0, endedAt: 1_000_000, ...over });

  it("strips colours, cursor moves, titles and shell-integration marks", () => {
    const raw = "\x1b]633;C\x07\x1b[31mError:\x1b[0m bad\x1b[2K\x1b[1G\r\n\x1b]0;title\x1b\\done\x07\x08";
    expect(stripAnsi(raw)).toBe("Error: bad\r\ndone");
    expect(cleanTerminalOutput(raw)).toBe("Error: bad\ndone");
  });

  it("a progress line rewritten with \\r keeps only its last version; blank runs collapse", () => {
    expect(cleanTerminalOutput("start\r\n 10%\r 50%\r100%\r\n\n\n\nend\n")).toBe("start\n100%\n\nend");
  });

  it("is cut to the end, at most 4,000 characters, starting at a line", () => {
    const long = Array.from({ length: 1000 }, (_, i) => `output line ${i}`).join("\n");
    const { text, cut } = tailOf(long);
    expect(text.length).toBeLessThanOrEqual(MAX_TERMINAL_CHARS);
    expect(text.endsWith("output line 999")).toBe(true);
    expect(text.startsWith("output line ")).toBe(true);
    expect(cut).toBe(long.length - text.length);
    expect(tailOf("short")).toEqual({ text: "short", cut: 0 });
  });

  it("label and text: the command, its exit code and its output", () => {
    expect(terminalChipLabel(run({}))).toBe("Terminal: npm test (exit 1)");
    expect(terminalChipLabel(run({ exitCode: undefined, command: "x".repeat(50) }))).toBe(`Terminal: ${"x".repeat(37)}…`);
    expect(terminalChipText(run({ cut: 120 }))).toBe("Last terminal command: `npm test` (exit code 1).\nIts output (the last 4 characters; 120 cut from the start):\n```\nboom\n```");
    expect(terminalChipText(run({ exitCode: undefined, output: "" }))).toContain("(exit code unknown)");
  });

  it("attached by default only after a failure in the last 10 minutes", () => {
    const now = 1_000_000 + 60_000;
    expect(terminalChipDefault(run({}), now)).toBe(true);
    expect(terminalChipDefault(run({ exitCode: 0 }), now)).toBe(false);
    expect(terminalChipDefault(run({ exitCode: undefined }), now)).toBe(false);
    expect(terminalChipDefault(run({}), 1_000_000 + RECENT_FAILURE_MS + 1)).toBe(false);
  });
});

describe("automatic start: Node.js version", () => {
  it("needs 18.19 or newer (for --import)", () => {
    expect(parseNodeVersion("v18.20.5\n")).toEqual([18, 20]);
    expect(parseNodeVersion("not node")).toBeNull();
    expect(nodeTooOld([18, 18])).toBe(true);
    expect(nodeTooOld([16, 20])).toBe(true);
    expect(nodeTooOld([18, 19])).toBe(false);
    expect(nodeTooOld([22, 0])).toBe(false);
  });
});

describe(".vsix writer", () => {
  it("writes a zip whose names, sizes, CRCs and deflated bytes read back", () => {
    const entries = [
      { name: "[Content_Types].xml", data: Buffer.from("<Types/>") },
      { name: "extension/package.json", data: Buffer.from(JSON.stringify({ name: "x", n: "é".repeat(500) })) },
      { name: "extension/hello.txt", data: Buffer.from("hello") },
    ];
    const buf = zip(entries, new Date(2026, 11, 9, 12, 30, 10));
    expect(zipNames(buf)).toEqual(entries.map((e) => e.name));
    // Walk the local headers and inflate every entry.
    let at = 0;
    for (const e of entries) {
      expect(buf.readUInt32LE(at)).toBe(0x04034b50);
      expect(buf.readUInt16LE(at + 8)).toBe(8); // deflate
      const crc = buf.readUInt32LE(at + 14);
      const packed = buf.readUInt32LE(at + 18);
      expect(buf.readUInt32LE(at + 22)).toBe(e.data.length);
      const n = buf.readUInt16LE(at + 26);
      expect(buf.toString("utf8", at + 30, at + 30 + n)).toBe(e.name);
      const body = buf.subarray(at + 30 + n, at + 30 + n + packed);
      expect(zlib.inflateRawSync(body).equals(e.data)).toBe(true);
      if (e.name === "extension/hello.txt") expect(crc).toBe(0x3610a686); // the well-known CRC-32 of "hello"
      at += 30 + n + packed;
    }
    expect(buf.readUInt32LE(at)).toBe(0x02014b50); // then the central directory
  });
});

// ---------------------------------------------------------------- engine: quick fix on Auto

const KEYS = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GROQ_API_KEY"];
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of [...KEYS, "HANDOFF_LAB_MOCK_DELAY_MS"]) saved[k] = process.env[k];
  for (const k of KEYS) delete process.env[k];
  process.env.ANTHROPIC_API_KEY = "sk-ant-m21-fake-0000"; // a fake key: requests go to the fake endpoint below
  process.env.HANDOFF_LAB_MOCK_DELAY_MS = "0";
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const isTieBreak = (body: any) => JSON.stringify([body.messages, body.system]).includes("decide how demanding a request");

describe("a quick fix on Auto is light work", () => {
  it("routes to the cheapest light model, says why, makes no tie-breaker call; a model you pick is used as is", async () => {
    const dataDir = tmpDir("hlab-m21-");
    const folder = tmpDir("hlab-m21-folder-");
    fs.writeFileSync(path.join(folder, "package.json"), JSON.stringify({ name: "x" }));
    fs.writeFileSync(path.join(folder, "a.js"), FILE);
    const paths = appPaths(dataDir);
    const db = openDb(paths.dbFile);
    const sandbox = new FakeSandbox(() => ({ exitCode: 0, stdout: "ok" }));
    const anthropic = new FakeHttp((req: RecordedRequest) => {
      if (isTieBreak(req.body)) return anthropicMessage([{ type: "text", text: "heavy" }], { model: req.body.model });
      return req.body.stream ? anthropicStream([{ text: ["Removed the unused constant."] }]) : anthropicMessage([{ type: "text", text: "Removed the unused constant." }], { model: req.body.model });
    });
    const server = createApp(db, paths, sandbox, undefined, { guard: { token: "t" } }).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const worker = startWorker({ db, sandbox, pollMs: 20, dataDir, providerDeps: { fetchFor: () => anthropic.fetch } });
    const api = async (url: string, body: unknown) => {
      const res = await fetch(base + url, { method: "POST", headers: { authorization: "Bearer t", "content-type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, json: (await res.json()) as any };
    };
    try {
      const message = quickFixMessage({ rel: "a.js", line: 2, severity: "warning", message: "'a' is assigned a value but never used", source: "eslint", code: "no-unused-vars", text: FILE });
      const plain = await api("/api/editor/route-preview", { folder, message, modelId: "auto" });
      const quick = await api("/api/editor/route-preview", { folder, message, modelId: "auto", quickFix: true });
      expect(quick.status).toBe(200);
      expect(quick.json).toMatchObject({ mode: "auto", tier: "light", modelId: "claude-haiku-5-5" });
      expect(quick.json.explanation).toContain("It is a quick fix of one reported problem (Fix with Runback), so it is light.");
      expect(plain.json.explanation).not.toContain("quick fix");

      // What the flag adds: a message the rules can't place is still light, with no tie-breaker.
      const vague = "Tell me about the Roman empire";
      const vaguePlain = await api("/api/editor/route-preview", { folder, message: vague, modelId: "auto" });
      const vagueQuick = await api("/api/editor/route-preview", { folder, message: vague, modelId: "auto", quickFix: true });
      expect(vaguePlain.json.tier).not.toBe("light");
      expect(vagueQuick.json).toMatchObject({ tier: "light", modelId: "claude-haiku-5-5" });

      // A model you picked is used as is.
      const picked = await api("/api/editor/route-preview", { folder, message, modelId: "claude-sonnet-5-5", quickFix: true });
      expect(picked.json).toMatchObject({ mode: "manual", modelId: "claude-sonnet-5-5" });

      // The real turns: a quick fix on the vague message → light model, no tie-breaker call.
      const settle = (runId: string) =>
        waitFor(() => {
          const r = getRun(db, runId);
          return r && ["succeeded", "failed", "checks_failed", "cancelled"].includes(r.status) ? r : undefined;
        }, 20_000, `turn ${runId}`);
      const started = await api("/api/editor/chats", { folder, message: vague, modelId: "auto", quickFix: true });
      expect(started.status).toBe(201);
      const run = await settle(started.json.runId);
      expect(run.model_id).toBe("claude-haiku-5-5");
      expect(JSON.parse(run.route!)).toMatchObject({ mode: "auto", tier: "light" });
      expect(JSON.parse(run.route!).tieBreak).toBeUndefined();
      expect(anthropic.requests.length).toBeGreaterThan(0);
      expect(anthropic.requests.filter((q) => isTieBreak(q.body))).toHaveLength(0);
      expect(anthropic.requests.every((q) => q.body.model === "claude-haiku-5-5")).toBe(true);

      // The same message as an ordinary chat does get the tie-breaker call (so the quick fix saved one).
      const ordinary = await api("/api/editor/chats", { folder, message: vague, modelId: "auto" });
      await settle(ordinary.json.runId);
      expect(anthropic.requests.filter((q) => isTieBreak(q.body))).toHaveLength(1);
    } finally {
      await worker.stop();
      server.close();
      db.close();
      rmrf(dataDir);
      rmrf(folder);
    }
  });
});
