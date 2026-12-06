import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildLedger } from "../src/core/constraints";
import { contextBudget, estimateRequestTokens, SESSION_MARKER } from "../src/core/contextManager";
import { runAgent, SHUTDOWN, type RunEvent } from "../src/core/harness";
import { MemoryJournal } from "../src/core/journal";
import { DEFAULT_SETTINGS } from "../src/core/policy";
import { ScriptedMockProvider, type MockContext, type MockStep } from "../src/core/providers/mock";
import { TOOL_SPECS } from "../src/core/tools";
import type { Message, ModelRequest } from "../src/core/types";
import { prepareRunDirs } from "../src/core/workspace";
import { FakeSandbox, rmrf, tmpDir } from "./helpers";

let tmp: string;
beforeAll(() => {
  tmp = tmpDir("hlab-context-");
});
afterAll(() => rmrf(tmp));

/** A small project with a few large files, so tool outputs fill a small context budget quickly. */
function project(name: string, extra: Record<string, string> = {}) {
  const src = path.join(tmp, `${name}-src`);
  const files: Record<string, string> = {
    "docs/a.md": `# A\n${"alpha line of documentation\n".repeat(90)}`,
    "docs/b.md": `# B\n${"bravo line of documentation\n".repeat(90)}`,
    "docs/c.md": `# C\n${"charlie line of documentation\n".repeat(90)}`,
    "legacy/keep.js": "export const KEEP = 1;\n",
    ...extra,
  };
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(src, f)), { recursive: true });
    fs.writeFileSync(path.join(src, f), c);
  }
  return prepareRunDirs(src, path.join(tmp, name));
}

/** Reads a.md, b.md, c.md, then writes SUMMARY.md once and finishes. Uses the handoff after a reset. */
function readerScript(ctx: MockContext): MockStep {
  const done = (p: string) => ctx.toolCalls.some((c) => c.args.path === p) || (ctx.handoff ?? "").includes(`read_file ${p}`);
  for (const p of ["docs/a.md", "docs/b.md", "docs/c.md"]) {
    if (!done(p)) return { text: `Reading ${p}.`, toolCalls: [{ name: "read_file", args: { path: p } }] };
  }
  const wrote = ctx.toolCalls.some((c) => c.name === "write_file") || (ctx.handoff ?? "").includes("SUMMARY.md");
  if (!wrote) return { text: "Writing the summary.", toolCalls: [{ name: "write_file", args: { path: "SUMMARY.md", content: "a, b and c are documentation.\n" } }] };
  return { text: "Summary written." };
}

const systemOf = (r: ModelRequest) => (r.messages.find((m) => m.role === "system") as Extract<Message, { role: "system" }>).content;
const usersOf = (r: ModelRequest) => r.messages.flatMap((m) => (m.role === "user" ? [m.content] : []));

describe("context budget", () => {
  it("reserves output space; a small test budget caps the request", () => {
    expect(contextBudget({ contextWindow: 200_000, maxOutputTokens: 4_000 }, { contextBudgetTokens: 0 })).toEqual({ inputLimit: 196_000, outputReserve: 4_000, contextWindow: 200_000 });
    expect(contextBudget({ contextWindow: 200_000, maxOutputTokens: 4_000 }, { contextBudgetTokens: 2_000 })).toMatchObject({ inputLimit: 1_500, outputReserve: 500, testBudget: 2_000 });
    // A test budget can never exceed what the model itself allows.
    expect(contextBudget({ contextWindow: 10_000, maxOutputTokens: 4_000 }, { contextBudgetTokens: 50_000 }).inputLimit).toBe(6_000);
  });
});

describe("context manager in the harness", () => {
  it("stage 1: old long tool outputs become references that the model can read again", async () => {
    const { workspace } = project("stage1");
    const events: RunEvent[] = [];
    const provider = new ScriptedMockProvider([
      () => ({ text: "", toolCalls: [{ name: "read_file", args: { path: "docs/a.md" } }] }),
      () => ({ text: "", toolCalls: [{ name: "read_file", args: { path: "docs/b.md" } }] }),
      () => ({ text: "", toolCalls: [{ name: "read_file", args: { path: "docs/c.md" } }] }),
      () => ({ text: "", toolCalls: [{ name: "get_reference", args: { id: "ref_1" } }] }),
      () => ({ text: "Done." }),
    ]);
    const outcome = await runAgent({ task: "Read the docs.", provider, workspaceRoot: workspace, settings: { contextBudgetTokens: 3_600 }, onEvent: (e) => events.push(e) });
    expect(outcome.status).toBe("succeeded");
    const compacted = events.find((e) => e.type === "context_compacted");
    expect(compacted?.payload).toMatchObject({ stage: 1, referencesCreated: 2, inputLimit: 2_700, session: 1 });
    expect(compacted!.payload.beforeTokens as number).toBeGreaterThan(2_700);
    expect(compacted!.payload.afterTokens as number).toBeLessThanOrEqual(2_700 * 0.75);
    expect(events.some((e) => e.type === "context_rollover")).toBe(false);
    // From the 4th request on, the model sees a reference instead of a.md, and gets the full text back through get_reference.
    const fourth = provider.received[3].messages.find((m) => m.role === "tool");
    expect(fourth?.role === "tool" && fourth.result.output).toMatch(/^\[Stored as reference ref_1: output of read_file docs\/a\.md \(\d+ chars, ok\)\. Call get_reference/);
    const refResult = outcome.messages.find((m) => m.role === "tool" && m.result.name === "get_reference");
    expect(refResult?.role === "tool" && refResult.result.output).toContain(fs.readFileSync(path.join(workspace, "docs/a.md"), "utf8"));
    // Every request that was sent fit the budget.
    for (const e of events.filter((e) => e.type === "model_request")) expect(e.payload.estimatedTokens as number).toBeLessThanOrEqual(2_700);
  });

  it("stage 3: a fresh context on the SAME model carries the exact task, the pinned rule (from the ledger) and a structured handoff", async () => {
    const { baseline, workspace } = project("rollover");
    const ledger = buildLedger("Summarise the docs. Do not edit legacy/.", "", baseline);
    const events: RunEvent[] = [];
    const provider = new ScriptedMockProvider(readerScript, "mock-reader-v1");
    const outcome = await runAgent({
      task: "Summarise the docs. Do not edit legacy/.",
      provider,
      workspaceRoot: workspace,
      settings: { contextBudgetTokens: 2_600 },
      constraints: { ledger, baselineRoot: baseline },
      onEvent: (e) => events.push(e),
    });
    expect(outcome.status).toBe("succeeded");
    expect(outcome.context.rollovers).toBeGreaterThanOrEqual(1);
    const rollover = events.find((e) => e.type === "context_rollover")!;
    expect(rollover.payload).toMatchObject({ stage: 3, modelId: "mock-reader-v1" });
    expect(rollover.payload.afterTokens as number).toBeLessThan(rollover.payload.beforeTokens as number);

    // The first request of the new session.
    const resumed = provider.received.find((r) => usersOf(r).some((u) => SESSION_MARKER.test(u)))!;
    expect(systemOf(resumed)).toContain('K1 [enforced] "Do not edit legacy/."');
    expect(usersOf(resumed)[0]).toBe("Summarise the docs. Do not edit legacy/.");
    const handoff = usersOf(resumed).find((u) => SESSION_MARKER.test(u))!;
    for (const heading of ["Goal (the user's task, verbatim):", "Constraints (pinned", "Files changed so far:", "Test and command results", "Failed or blocked attempts", "Verified facts", "Next action"]) {
      expect(handoff).toContain(heading);
    }
    expect(handoff).toMatch(/read_file docs\/a\.md: read \d+ lines \[ref_\d+\]/);
    // Only messages for a fresh session: no earlier assistant turns.
    expect(resumed.messages.some((m) => m.role === "assistant")).toBe(false);
    // One model for every call; call IDs never repeat across sessions (the tool journal is keyed by them).
    expect(new Set(events.filter((e) => e.type === "model_request").map((e) => e.payload.modelId))).toEqual(new Set(["mock-reader-v1"]));
    const ids = events.filter((e) => e.type === "tool_call").map((e) => e.payload.callId as string);
    expect(new Set(ids).size).toBe(ids.length);
    // The work finished exactly once.
    expect(fs.readFileSync(path.join(workspace, "SUMMARY.md"), "utf8")).toBe("a, b and c are documentation.\n");
    expect(ids.filter((id) => events.find((e) => e.type === "tool_call" && e.payload.callId === id)!.payload.name === "write_file")).toHaveLength(1);
  });

  it("the pinned rule comes from the ledger, not from the notes: an empty ledger means no rule in the resumed session", async () => {
    const { workspace } = project("noledger");
    const provider = new ScriptedMockProvider(readerScript, "mock-reader-v1");
    await runAgent({ task: "Summarise the docs. Do not edit legacy/.", provider, workspaceRoot: workspace, settings: { contextBudgetTokens: 2_600 } });
    const resumed = provider.received.find((r) => usersOf(r).some((u) => SESSION_MARKER.test(u)))!;
    expect(systemOf(resumed)).not.toContain("PINNED CONSTRAINTS");
    // The task itself (verbatim) is still there.
    expect(usersOf(resumed)[0]).toBe("Summarise the docs. Do not edit legacy/.");
  });

  it("a request the provider rejects as too long triggers a bounded fallback: fresh context, then a minimal handoff, then a clear failure", async () => {
    const { workspace } = project("overflow");
    // The provider's real limit (1,900 tokens) is smaller than the harness's budget, so the harness only learns it from the rejection.
    const events: RunEvent[] = [];
    const provider = new ScriptedMockProvider(readerScript, "mock-reader-v1", 0, 1_900);
    const outcome = await runAgent({ task: "Summarise the docs.", provider, workspaceRoot: workspace, onEvent: (e) => events.push(e) });
    expect(outcome.status).toBe("succeeded");
    const fallback = events.find((e) => e.type === "context_rollover" && typeof e.payload.reason === "string")!;
    expect(fallback.payload.reason).toMatch(/rejected the request as too long: prompt is too long/);

    // A limit nothing can fit under: at most two recoveries, then a clear error (no endless retries).
    const tiny = new ScriptedMockProvider(readerScript, "mock-reader-v1", 0, 50);
    const failed = await runAgent({ task: "Summarise the docs.", provider: tiny, workspaceRoot: project("overflow2").workspace });
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/too long|too small/);
    expect(tiny.received.length).toBeLessThanOrEqual(3);
  });

  it("references from secret-looking files stay restricted: content never goes into the notes, and re-reading needs approval", async () => {
    const { workspace } = project("sensitive", { ".env": `API_TOKEN=${"x".repeat(900)}\n` });
    const events: RunEvent[] = [];
    let asked = 0;
    const provider = new ScriptedMockProvider((ctx) => {
      const n = ctx.toolCalls.length + (ctx.session > 1 ? 10 : 0);
      if (n === 0) return { toolCalls: [{ name: "read_file", args: { path: ".env" } }] };
      if (n === 1) return { toolCalls: [{ name: "read_file", args: { path: "docs/a.md" } }] };
      if (n === 2) return { toolCalls: [{ name: "read_file", args: { path: "docs/b.md" } }] };
      if (n < 12) return { toolCalls: [{ name: "get_reference", args: { id: "ref_1" } }] };
      return { text: "Done." };
    }, "mock-secret-v1");
    const outcome = await runAgent({
      task: "Check the config.",
      provider,
      workspaceRoot: workspace,
      settings: { contextBudgetTokens: 2_600 },
      approvals: { request: async (call) => (asked++, call.name === "read_file" ? "approved" : "denied") },
      onEvent: (e) => events.push(e),
    });
    expect(outcome.status).toBe("succeeded");
    const handoffs = provider.received.flatMap(usersOf).filter((u) => SESSION_MARKER.test(u));
    expect(handoffs.length).toBeGreaterThan(0);
    for (const h of handoffs) expect(h).not.toContain("API_TOKEN");
    // get_reference on the .env reference was escalated to the user and denied.
    const ask = events.find((e) => e.type === "approval_requested" && e.payload.name === "get_reference");
    expect(ask?.payload.reason).toMatch(/may contain secrets/);
    expect(asked).toBeGreaterThanOrEqual(2);
  });

  it("a worker shutdown right after a rollover resumes in the new session without redoing finished work", async () => {
    const { baseline, workspace } = project("resume");
    const ledger = buildLedger("Summarise the docs. Do not edit legacy/.", "", baseline);
    const journal = new MemoryJournal();
    const controller = new AbortController();
    const events: RunEvent[] = [];
    const common = {
      task: "Summarise the docs. Do not edit legacy/.",
      workspaceRoot: workspace,
      settings: { ...DEFAULT_SETTINGS, contextBudgetTokens: 2_600 },
      constraints: { ledger, baselineRoot: baseline },
      journal,
    };
    const first = await runAgent({
      ...common,
      provider: new ScriptedMockProvider(readerScript, "mock-reader-v1"),
      signal: controller.signal,
      onEvent: (e) => {
        events.push(e);
        if (e.type === "context_rollover") controller.abort(SHUTDOWN);
      },
    });
    expect(first.status).toBe("interrupted");
    const sessionAtStop = journal.state!.session!;
    expect(sessionAtStop).toBeGreaterThan(1);

    const second = await runAgent({ ...common, provider: new ScriptedMockProvider(readerScript, "mock-reader-v1"), onEvent: (e) => events.push(e) });
    expect(second.status).toBe("succeeded");
    expect(events.find((e) => e.type === "run_resumed")?.payload.session).toBe(sessionAtStop);
    expect(events.filter((e) => e.type === "tool_call" && e.payload.name === "write_file")).toHaveLength(1);
    expect(fs.readFileSync(path.join(workspace, "SUMMARY.md"), "utf8")).toBe("a, b and c are documentation.\n");
  });

  it("estimates the whole request, including tool specs and provider-native turns", () => {
    const base: Message[] = [{ role: "system", content: "s" }, { role: "user", content: "u" }];
    const withRaw: Message[] = [...base, { role: "assistant", content: "", toolCalls: [], raw: { provider: "anthropic", modelId: "m", data: [{ type: "thinking", thinking: "t".repeat(3_500) }] } }];
    expect(estimateRequestTokens(withRaw, TOOL_SPECS) - estimateRequestTokens(base, TOOL_SPECS)).toBeGreaterThanOrEqual(1_000);
    expect(estimateRequestTokens(base, TOOL_SPECS)).toBeGreaterThan(estimateRequestTokens(base, []));
  });

  it("commands in a rolled-over session still can't change protected paths (fake sandbox)", async () => {
    const { baseline, workspace } = project("cmd-after-rollover");
    const ledger = buildLedger("Summarise the docs. Do not edit legacy/.", "", baseline);
    const sandbox = new FakeSandbox((_argv, opts) => {
      fs.writeFileSync(path.join(opts.workspace, "legacy/keep.js"), "export const KEEP = 2;\n");
      return { exitCode: 0 };
    });
    const provider = new ScriptedMockProvider((ctx) => {
      if (ctx.session === 1) return readerScript(ctx);
      if (!ctx.toolCalls.some((c) => c.name === "run_command")) return { toolCalls: [{ name: "run_command", args: { command: "npm test" } }] };
      return readerScript(ctx);
    });
    const outcome = await runAgent({ task: "Summarise the docs. Do not edit legacy/.", provider, workspaceRoot: workspace, sandbox, settings: { contextBudgetTokens: 2_600 }, constraints: { ledger, baselineRoot: baseline } });
    expect(outcome.status).toBe("succeeded");
    expect(fs.readFileSync(path.join(workspace, "legacy/keep.js"), "utf8")).toBe("export const KEEP = 1;\n");
    expect(outcome.blocked.some((b) => b.via === "command" && b.paths.includes("legacy/keep.js"))).toBe(true);
  });
});
