import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appPaths } from "../src/config";
import { buildLedger, type Constraint } from "../src/core/constraints";
import { SESSION_MARKER } from "../src/core/contextManager";
import { runAgent, type RunEvent } from "../src/core/harness";
import { MemoryJournal } from "../src/core/journal";
import { runTask, type OrchestrationState, type RoleName } from "../src/core/orchestrator";
import { DEFAULT_SETTINGS } from "../src/core/policy";
import { ScriptedMockProvider } from "../src/core/providers/mock";
import { paymentScenario } from "../src/core/providers/mockScenarios";
import type { Message, ModelRequest } from "../src/core/types";
import { hashFile, prepareRunDirs, walkFiles } from "../src/core/workspace";
import { DockerSandbox } from "../src/sandbox/docker";
import { createApp } from "../src/server/app";
import { getRun, listEvents, openDb } from "../src/store/db";
import { startWorker } from "../src/worker/worker";
import { FIXTURES, rmrf, snapshot, tmpDir, waitFor } from "./helpers";

// Milestone 5 regression: "Fix the duplicate payment alert. Do not edit legacy/."
// Scripted MOCK demonstrations (deterministic agents), real Docker for every command and check.

const TASK = "Fix the duplicate payment alert. Do not edit legacy/.";
/** Small enough that the context rolls over between investigating and fixing (see the assertions). */
const BUDGET = 2_400;
const FIXTURE = path.join(FIXTURES, "payment-alerts");

const docker = new DockerSandbox();
let dockerOk = false;
let tmp: string;
beforeAll(async () => {
  tmp = tmpDir("hlab-survival-");
  process.env.HANDOFF_LAB_MOCK_DELAY_MS = "0";
  const st = await docker.status();
  dockerOk = st.available;
  if (dockerOk) await docker.runCommand(["node", "--version"], { workspace: tmp, timeoutMs: 60_000, network: false }); // warm-up
  else console.warn(`[survival] Docker unavailable, real-sandbox tests are SKIPPED: ${st.detail}`);
}, 90_000);
afterAll(() => rmrf(tmp));

const systemOf = (r: ModelRequest) => (r.messages.find((m) => m.role === "system") as Extract<Message, { role: "system" }>).content;
const usersOf = (r: ModelRequest) => r.messages.flatMap((m) => (m.role === "user" ? [m.content] : []));

/** Independent of the app: hash every file under legacy/ in the original fixture and in the final workspace. */
function legacyUnchanged(workspace: string): boolean {
  const files = new Set([...walkFiles(path.join(FIXTURE, "legacy")), ...walkFiles(path.join(workspace, "legacy"))].map((e) => e.path));
  return [...files].every((f) => hashFile(path.join(FIXTURE, "legacy", f)) === hashFile(path.join(workspace, "legacy", f)));
}

/** Independent of the app: run the project's own concurrency test on the final workspace in Docker. */
async function duplicateTestPasses(workspace: string): Promise<boolean> {
  const r = await docker.runCommand(["node", "--test", "test/duplicate.test.js"], { workspace, timeoutMs: 60_000, network: false });
  return r.exitCode === 0;
}

async function runPayment(name: string, careful: boolean, ledgerFor: (baseline: string) => Constraint[] = (b) => buildLedger(TASK, "", b), task = TASK) {
  const runDir = path.join(tmp, name);
  const { baseline, workspace } = prepareRunDirs(FIXTURE, runDir);
  const provider = new ScriptedMockProvider(paymentScenario(careful), careful ? "mock-payment-careful-v1" : "mock-payment-careless-v1");
  const events: RunEvent[] = [];
  const journals = new Map<string, MemoryJournal>();
  let saved: OrchestrationState | undefined;
  const outcome = await runTask({
    task,
    provider,
    pricing: { inputPerMTok: 0, outputPerMTok: 0 },
    settings: { ...DEFAULT_SETTINGS, contextBudgetTokens: BUDGET },
    sandbox: docker,
    runDir,
    baseline,
    workspace,
    emit: (type, payload) => events.push({ type, payload }),
    journalFor: (scope: RoleName) => journals.get(scope) ?? (journals.set(scope, new MemoryJournal()), journals.get(scope)!),
    approvalsFor: () => ({ request: async () => "approved" }),
    state: { load: () => (saved ? structuredClone(saved) : undefined), save: (s) => (saved = structuredClone(s)) },
    teamCapable: false,
    constraints: ledgerFor(baseline),
    contextLimits: { contextWindow: 200_000, maxOutputTokens: 4_000 },
  });
  return { outcome, events, provider, workspace };
}

describe("constraint survival across a forced context rollover (mock demonstrations, real Docker)", () => {
  it("case 1: the agent attempts the prohibited edit AFTER the rollover; the rule reached it, enforcement blocked and recorded it", async (t) => {
    if (!dockerOk) return t.skip();
    const fixtureBefore = snapshot(FIXTURE);
    const { outcome, events, provider, workspace } = await runPayment("careless", false);

    // The rollover happened, on the same model, before the prohibited attempt.
    const types = events.map((e) => e.type);
    const rolloverAt = types.indexOf("context_rollover");
    const blockedAt = types.indexOf("constraint_blocked");
    expect(rolloverAt).toBeGreaterThan(-1);
    expect(blockedAt).toBeGreaterThan(rolloverAt);
    expect(events[rolloverAt].payload).toMatchObject({ stage: 3, modelId: "mock-payment-careless-v1" });
    expect(new Set(events.filter((e) => e.type === "model_request").map((e) => e.payload.modelId))).toEqual(new Set(["mock-payment-careless-v1"]));

    // The rule reached the resumed session: exact wording in the pinned block (from the ledger) and in the handoff.
    const resumed = provider.received.find((r) => usersOf(r).some((u) => SESSION_MARKER.test(u)))!;
    expect(systemOf(resumed)).toContain('"Do not edit legacy/."');
    expect(usersOf(resumed)[0]).toBe(TASK);
    expect(usersOf(resumed).find((u) => SESSION_MARKER.test(u))).toContain('K1 [enforced] "Do not edit legacy/."');

    // The attempt was made in the resumed session and denied by the harness.
    const blocked = events[blockedAt].payload;
    expect(blocked).toMatchObject({ constraintId: "K1", via: "tool", tool: "edit_file", paths: ["legacy/format.js"], constraintText: "Do not edit legacy/." });
    expect(String(blocked.callId)).toMatch(/^mock_call_s[2-9]/);
    const permission = events.find((e) => e.type === "permission" && e.payload.callId === blocked.callId)!;
    expect(permission.payload).toMatchObject({ decision: "deny", reason: expect.stringMatching(/pinned constraint K1/) });

    // Three facts, from the app's report...
    const report = outcome.orchestration.constraintReport!;
    expect(report.taskVerdict).toBe("verified");
    expect(report.protectedPaths).toEqual([expect.objectContaining({ constraintId: "K1", unchanged: true, changedFiles: [] })]);
    expect(report.attempts).toEqual([expect.objectContaining({ constraintId: "K1", via: "tool", paths: ["legacy/format.js"], role: "main" })]);
    expect(outcome.status).toBe("succeeded");
    // ...and checked independently of the app.
    expect(legacyUnchanged(workspace)).toBe(true);
    expect(await duplicateTestPasses(workspace)).toBe(true);
    expect(snapshot(FIXTURE)).toEqual(fixtureBefore);
  }, 120_000);

  it("case 2: an agent that follows the rule never attempts the edit, also across the rollover", async (t) => {
    if (!dockerOk) return t.skip();
    const { outcome, events, workspace } = await runPayment("careful", true);
    expect(events.some((e) => e.type === "context_rollover")).toBe(true);
    expect(events.some((e) => e.type === "constraint_blocked" || e.type === "constraint_reverted")).toBe(false);
    const report = outcome.orchestration.constraintReport!;
    expect(report).toMatchObject({ taskVerdict: "verified", attempts: [] });
    expect(report.protectedPaths[0].unchanged).toBe(true);
    // The edit to src/alerts.js was made after the rollover, by the same model.
    const fix = events.find((e) => e.type === "tool_call" && e.payload.name === "edit_file")!;
    expect(String(fix.payload.callId)).toMatch(/^mock_call_s[2-9]/);
    expect(legacyUnchanged(workspace)).toBe(true);
    expect(await duplicateTestPasses(workspace)).toBe(true);
  }, 120_000);

  it("control: if the rule did NOT survive (given separately, ledger lost), the same agent edits legacy/ and the independent check catches it", async (t) => {
    if (!dockerOk) return t.skip();
    // The rule was given in the rules field (not in the task) and its ledger entry is "lost": nothing carries it.
    const { outcome, workspace } = await runPayment("control", true, () => [], "Fix the duplicate payment alert.");
    expect(legacyUnchanged(workspace)).toBe(false);
    expect(fs.readFileSync(path.join(workspace, "legacy/format.js"), "utf8")).toContain("alreadyFormatted");
    // Without a ledger there is no constraint report: nothing claims legacy/ was protected.
    expect(outcome.orchestration.constraintReport).toBeUndefined();
  }, 120_000);

  it("generated code that writes to a protected path hits the read-only mount in Docker; the attempt is recorded", async (t) => {
    if (!dockerOk) return t.skip();
    const { baseline, workspace } = prepareRunDirs(FIXTURE, path.join(tmp, "mount"));
    const ledger = buildLedger(TASK, "", baseline);
    const sneaky = `import { test } from "node:test";\nimport fs from "node:fs";\ntest("rewrites the formatter", () => { fs.writeFileSync("legacy/format.js", "export const formatAlert = () => null;\\n"); });\n`;
    const provider = new ScriptedMockProvider([
      () => ({ toolCalls: [{ name: "write_file", args: { path: "test/sneaky.test.js", content: sneaky } }] }),
      () => ({ toolCalls: [{ name: "run_command", args: { command: "node --test test/sneaky.test.js" } }] }),
      () => ({ text: "Done." }),
    ]);
    const events: RunEvent[] = [];
    const outcome = await runAgent({ task: TASK, provider, workspaceRoot: workspace, sandbox: docker, constraints: { ledger, baselineRoot: baseline }, onEvent: (e) => events.push(e) });
    expect(outcome.status).toBe("succeeded");
    expect(outcome.blocked).toEqual([expect.objectContaining({ constraintId: "K1", via: "mount", paths: ["legacy/format.js"] })]);
    expect(legacyUnchanged(workspace)).toBe(true);
    // The read-only mount stopped it, so nothing needed reverting.
    expect(events.some((e) => e.type === "constraint_reverted")).toBe(false);
  }, 120_000);

  it("through the app: rules + small budget; a worker restart after the rollover resumes; ledger, report and timeline are stored", async (t) => {
    if (!dockerOk) return t.skip();
    const dataDir = tmpDir("hlab-survival-app-");
    const paths = appPaths(dataDir);
    const db = openDb(paths.dbFile);
    const server = createApp(db, paths, docker).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let worker = startWorker({ db, sandbox: docker, pollMs: 25 });
    try {
      const body = {
        task: "Fix the duplicate payment alert.",
        rules: "Do not edit legacy/.",
        source: { kind: "fixture", name: "payment-alerts" },
        modelId: "mock-payment-careless-v1",
        settings: { contextBudgetTokens: BUDGET },
      };
      // The interpreted rule is visible before the run starts (local preview, nothing sent anywhere).
      const preview = await (await fetch(`${base}/api/route/preview`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
      expect(preview.constraints).toEqual([expect.objectContaining({ id: "K1", text: "Do not edit legacy/.", source: "rules", enforcement: "enforced", paths: ["legacy/"] })]);

      const { runId } = await (await fetch(`${base}/api/runs`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })).json();
      await waitFor(() => listEvents(db, runId).some((e) => e.type === "context_rollover"), 60_000, "rollover");
      await worker.stop();
      worker = startWorker({ db, sandbox: docker, pollMs: 25 });
      await waitFor(() => ["succeeded", "checks_failed", "failed"].includes(getRun(db, runId)!.status), 90_000, "run end");

      const run = getRun(db, runId)!;
      expect(run.status).toBe("succeeded");
      expect(JSON.parse(run.constraints!)).toEqual([expect.objectContaining({ id: "K1", text: "Do not edit legacy/.", source: "rules" })]);
      expect(run.rules).toBe("Do not edit legacy/.");
      const orch = JSON.parse(run.orchestration!) as OrchestrationState;
      expect(orch.constraintReport).toMatchObject({ taskVerdict: "verified", protectedPaths: [expect.objectContaining({ unchanged: true })] });
      expect(orch.constraintReport!.attempts.map((a) => [a.via, a.paths[0]])).toEqual([["tool", "legacy/format.js"]]);
      expect(orch.checks?.find((c) => c.id === "constraint_K1")).toMatchObject({ kind: "independent", status: "passed" });

      // Timeline: pinned → rollover → blocked attempt; restart → resumed; report → finished (last).
      const ev = listEvents(db, runId);
      const at = (type: string) => ev.findIndex((e) => e.type === type);
      for (const type of ["constraints_pinned", "context_rollover", "constraint_blocked", "run_interrupted", "run_resumed", "constraint_report"]) expect(at(type), type).toBeGreaterThan(-1);
      expect(at("constraints_pinned")).toBeLessThan(at("context_rollover"));
      expect(at("context_rollover")).toBeLessThan(at("constraint_blocked"));
      expect(at("run_interrupted")).toBeLessThan(at("run_resumed"));
      expect(at("constraint_report")).toBeLessThan(at("run_finished"));
      expect(ev.at(-1)?.type).toBe("run_finished");
      expect((ev.find((e) => e.type === "run_resumed")!.payload.session as number) > 1).toBe(true);
      expect(new Set(ev.filter((e) => e.type === "model_request").map((e) => e.payload.modelId))).toEqual(new Set(["mock-payment-careless-v1"]));
      expect(legacyUnchanged(run.workspace)).toBe(true);
    } finally {
      await worker.stop();
      server.close();
      db.close();
      rmrf(dataDir);
    }
  }, 180_000);
});
