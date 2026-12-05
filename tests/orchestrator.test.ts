import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appPaths } from "../src/config";
import type { ApprovalGate, RunEvent } from "../src/core/harness";
import { runPreToolHooks, type HookContext } from "../src/core/hooks";
import { MemoryJournal } from "../src/core/journal";
import { mergeRoleChanges } from "../src/core/merge";
import { chooseStrategy, parsePlan, parseReview, roleHook, runTask, type OrchestrationState, type RoleName, type TaskOptions } from "../src/core/orchestrator";
import { DEFAULT_SETTINGS } from "../src/core/policy";
import { ScriptedMockProvider } from "../src/core/providers/mock";
import { teamScenario } from "../src/core/providers/mockScenarios";
import { isTestPath, runVerification, verdictOf } from "../src/core/verify";
import { prepareRunDirs } from "../src/core/workspace";
import { DockerSandbox, type Sandbox } from "../src/sandbox/docker";
import { createApp } from "../src/server/app";
import { getRun, listEvents, openDb } from "../src/store/db";
import { startWorker } from "../src/worker/worker";
import { FakeSandbox, FIXTURES, rmrf, snapshot, tmpDir, waitFor } from "./helpers";

const TEAM_TASK =
  "Add a restock(inventory, name, quantity) function in src/inventory.js that increases stock and throws on non-positive quantities, and update report() in src/report.js to append ' (restocked N)' for restocked items. Keep existing behaviour unchanged.";

let tmp: string;
beforeAll(() => {
  tmp = tmpDir("hlab-orch-");
  process.env.HANDOFF_LAB_MOCK_DELAY_MS = "0";
});
afterAll(() => rmrf(tmp));

function harnessFor(name: string, sandbox: Sandbox, task = TEAM_TASK, fixture = "inventory-service") {
  const runDir = path.join(tmp, name);
  const { baseline, workspace } = prepareRunDirs(path.join(FIXTURES, fixture), runDir);
  const journals = new Map<string, MemoryJournal>();
  const events: RunEvent[] = [];
  let saved: OrchestrationState | undefined;
  const approve: ApprovalGate = { request: async () => "approved" };
  const opts: TaskOptions = {
    task,
    provider: new ScriptedMockProvider(teamScenario, "mock-team-v1"),
    pricing: { inputPerMTok: 0, outputPerMTok: 0 },
    settings: { ...DEFAULT_SETTINGS },
    sandbox,
    runDir,
    baseline,
    workspace,
    emit: (type, payload) => events.push({ type, payload }),
    journalFor: (scope: RoleName) => journals.get(scope) ?? (journals.set(scope, new MemoryJournal()), journals.get(scope)!),
    approvalsFor: () => approve,
    state: { load: () => (saved ? structuredClone(saved) : undefined), save: (s) => (saved = structuredClone(s)) },
    teamCapable: true,
  };
  return { opts, events, runDir, baseline, workspace };
}

// ---------------------------------------------------------------------------
// Unit tests (no Docker)
// ---------------------------------------------------------------------------

describe("strategy: simple tasks skip unnecessary roles", () => {
  const ws = path.join(FIXTURES, "inventory-service");
  it.each([
    ["Explain how the inventory module works", "direct"],
    ["Update the README documentation for the report module", "direct"],
    ["Fix typo in report", "direct"],
    [TEAM_TASK, "team"],
  ])("%s → %s", (task, strategy) => {
    expect(chooseStrategy(task, ws, "auto", true).strategy).toBe(strategy);
  });
  it("respects the user's choice and model capability", () => {
    expect(chooseStrategy(TEAM_TASK, ws, "direct", true).strategy).toBe("direct");
    expect(chooseStrategy("Explain it", ws, "team", true).strategy).toBe("team");
    expect(chooseStrategy(TEAM_TASK, ws, "team", false)).toMatchObject({ strategy: "direct", reason: expect.stringMatching(/scripted mock/) });
  });
});

describe("role permissions", () => {
  const ctx: HookContext = { workspaceRoot: path.join(FIXTURES, "inventory-service"), settings: DEFAULT_SETTINGS, emit: () => {} };
  const protectedTests = new Set(["test/inventory.test.js"]);
  const decide = (role: RoleName, tools: string[] | undefined, name: string, args: Record<string, unknown>) =>
    runPreToolHooks([roleHook(role, tools, protectedTests)], { id: "x", name, args }, ctx);
  const W = ["list_files", "search_files", "read_file", "write_file", "edit_file", "run_command"];
  const R = ["list_files", "search_files", "read_file"];

  it("coder may not write tests; test writer may only write tests; nobody edits pre-existing tests", () => {
    expect(decide("coder", W, "write_file", { path: "src/a.js", content: "" }).decision).toBe("allow");
    expect(decide("coder", W, "write_file", { path: "test/new.test.js", content: "" })).toMatchObject({ decision: "deny", reason: expect.stringMatching(/test writer owns tests/) });
    expect(decide("test_writer", W, "write_file", { path: "test/new.test.js", content: "" }).decision).toBe("allow");
    expect(decide("test_writer", W, "edit_file", { path: "src/inventory.js", old_text: "a", new_text: "b" }).decision).toBe("deny");
    for (const role of ["coder", "test_writer", "repair"] as const) {
      expect(decide(role, W, "edit_file", { path: "test/inventory.test.js", old_text: "a", new_text: "b" })).toMatchObject({ decision: "deny", reason: expect.stringMatching(/pre-existing test file/) });
    }
    expect(decide("repair", W, "edit_file", { path: "test/restock.test.js", old_text: "a", new_text: "b" }).decision).toBe("allow");
  });

  it("planner and reviewer are read-only", () => {
    for (const role of ["planner", "reviewer"] as const) {
      expect(decide(role, R, "read_file", { path: "src/a.js" }).decision).toBe("allow");
      expect(decide(role, R, "write_file", { path: "src/a.js", content: "" }).decision).toBe("deny");
      expect(decide(role, R, "run_command", { command: "npm test" }).decision).toBe("deny");
    }
  });

  it("recognises test paths", () => {
    expect(["test/a.js", "src/a.test.ts", "tests/x/y.js", "__tests__/z.jsx", "a.spec.mjs"].every(isTestPath)).toBe(true);
    expect(["src/a.js", "testing.md", "src/latest.js"].some(isTestPath)).toBe(false);
  });
});

describe("merging parallel work", () => {
  it("combines disjoint changes and reports conflicts on the same file", () => {
    const base = path.join(tmp, "merge-base");
    fs.mkdirSync(path.join(base, "src"), { recursive: true });
    fs.writeFileSync(path.join(base, "src/a.js"), "a\n");
    fs.writeFileSync(path.join(base, "shared.json"), "{}\n");
    const mk = (name: string, files: Record<string, string>) => {
      const d = path.join(tmp, name);
      fs.cpSync(base, d, { recursive: true });
      for (const [f, c] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
        fs.writeFileSync(path.join(d, f), c);
      }
      return d;
    };
    const coder = mk("merge-coder", { "src/a.js": "A\n", "shared.json": '{"coder":1}\n' });
    const tester = mk("merge-tester", { "test/a.test.js": "t\n", "shared.json": '{"tester":1}\n' });
    const dest = path.join(tmp, "merge-dest");
    const result = mergeRoleChanges(
      base,
      [
        { role: "coder", dir: coder, owns: (p) => !isTestPath(p) },
        { role: "test_writer", dir: tester, owns: (p) => isTestPath(p) },
      ],
      dest,
    );
    expect(result.applied.map((a) => `${a.role}:${a.path}`)).toEqual(["coder:shared.json", "coder:src/a.js", "test_writer:test/a.test.js"]);
    expect(result.conflicts).toEqual([{ path: "shared.json", roles: ["coder", "test_writer"], kept: "coder", reason: expect.stringMatching(/changed shared.json differently/) }]);
    expect(snapshot(dest)).toEqual({ "src/a.js": "A\n", "shared.json": '{"coder":1}\n', "test/a.test.js": "t\n" });
  });
});

describe("parsing role output", () => {
  it("falls back to the user's own requirements when the plan isn't JSON", () => {
    const plan = parsePlan("I will do things.", "Add restock to inventory. Keep existing behaviour unchanged.");
    expect(plan.parsed).toBe(false);
    expect(plan.criteria.map((c) => c.requirement)).toEqual(["Add restock to inventory.", "Keep existing behaviour unchanged."]);
  });
  it("treats an unparseable review as NOT approved", () => {
    expect(parseReview("looks fine")).toMatchObject({ approve: false, parsed: false });
    expect(parseReview('ok ```json\n{"approve": true, "issues": []}\n```')).toMatchObject({ approve: true, parsed: true });
  });
});

describe("verification logic (fake sandbox)", () => {
  it("separates pre-existing failures from regressions and flags tests that don't test the change", async () => {
    const runDir = path.join(tmp, "verify-unit");
    const { baseline, workspace } = prepareRunDirs(path.join(FIXTURES, "inventory-service"), runDir);
    fs.writeFileSync(path.join(workspace, "test/extra.test.js"), "// agent test\n");
    // Existing tests fail everywhere (pre-existing); agent tests pass everywhere (so they don't test the change).
    const sandbox = new FakeSandbox((argv) => ({ exitCode: argv.includes("test/inventory.test.js") ? 1 : 0 }));
    const checks = await runVerification({ baseline, workspace, scratchDir: path.join(runDir, "v"), sandbox, timeoutMs: 1000 });
    const byId = Object.fromEntries(checks.map((c) => [c.id, c]));
    expect(byId.existing_tests).toMatchObject({ kind: "existing", status: "preexisting_failure" });
    expect(byId.agent_tests).toMatchObject({ kind: "agent_written", status: "passed" });
    expect(byId.agent_tests_fail_before).toMatchObject({ kind: "independent", status: "failed", detail: expect.stringMatching(/don't demonstrate the change/) });
    expect(byId.existing_tests_untouched).toMatchObject({ kind: "independent", status: "passed" });
    expect(verdictOf(checks)).toBe("checks_failed");
  });

  it("reports 'unverified' (not 'passed') when the sandbox is unavailable", async () => {
    const runDir = path.join(tmp, "verify-nosandbox");
    const { baseline, workspace } = prepareRunDirs(path.join(FIXTURES, "inventory-service"), runDir);
    fs.appendFileSync(path.join(workspace, "src/report.js"), "\n");
    const checks = await runVerification({ baseline, workspace, scratchDir: path.join(runDir, "v"), sandbox: new FakeSandbox(undefined, false), timeoutMs: 1000 });
    expect(checks.find((c) => c.id === "existing_tests")?.status).toBe("not_run");
    expect(verdictOf(checks)).toBe("unverified");
  });
});

describe("passing checks are not enough when requirements were never tested", () => {
  it("a team run whose test writer wrote nothing gets a repair round and is reported 'unverified', not 'verified'", async () => {
    const lazy = new ScriptedMockProvider((ctx) => {
      const role = /ROLE: (\w+)/.exec(ctx.system)?.[1];
      if (role === "test_writer" || role === "repair") return { text: "I did not write any tests." };
      return teamScenario(ctx);
    }, "mock-team-v1");
    const h = harnessFor("no-tests", new FakeSandbox()); // every command "passes"
    h.opts.provider = lazy;
    const outcome = await runTask(h.opts);
    const review = h.events.find((e) => e.type === "review_result")!.payload;
    expect(review.note).toMatch(/the acceptance criteria have no tests/);
    expect(h.events.find((e) => e.type === "repair_started")?.payload.reasons).toEqual([expect.stringMatching(/No agent-written tests exist for the 4 automated acceptance criteria/)]);
    expect(outcome.orchestration.verdict).toBe("unverified");
    expect(outcome.orchestration.requirements?.filter((r) => r.status === "not_checked")).toHaveLength(4);
    expect(outcome.status).toBe("succeeded"); // nothing FAILED, but the report says it is not verified
    expect(outcome.finalText).toMatch(/NOT verified/);
  });
});

// ---------------------------------------------------------------------------
// Acceptance with the real Docker sandbox
// ---------------------------------------------------------------------------

const docker = new DockerSandbox();
const dockerStatus = await docker.status();

describe.skipIf(!dockerStatus.available)("team path end to end (real Docker checks)", { timeout: 180_000 }, () => {
  it("runs planner → coder ∥ test writer → merge → checks → reviewer → repair, and reports actual test results", async () => {
    const h = harnessFor("team", docker);
    const fixtureBefore = snapshot(path.join(FIXTURES, "inventory-service"));
    const outcome = await runTask(h.opts);
    const types = h.events.map((e) => e.type);
    const roleEvents = (type: string) => h.events.filter((e) => e.type === type).map((e) => e.payload.role);

    // Strategy + roles
    expect(h.events.find((e) => e.type === "strategy_decided")?.payload.strategy).toBe("team");
    expect(roleEvents("role_started")).toEqual(["planner", "coder", "test_writer", "reviewer", "repair"]);

    // Parallel: both build roles started before either finished, each in its own copy.
    const idx = (type: string, role: string) => h.events.findIndex((e) => e.type === type && e.payload.role === role);
    expect(Math.max(idx("role_started", "coder"), idx("role_started", "test_writer"))).toBeLessThan(Math.min(idx("role_finished", "coder"), idx("role_finished", "test_writer")));
    const coderCopy = snapshot(path.join(h.runDir, "roles/coder"));
    const testerCopy = snapshot(path.join(h.runDir, "roles/test_writer"));
    expect(coderCopy["src/inventory.js"]).toContain("export function restock");
    expect(coderCopy["test/restock.test.js"]).toBeUndefined(); // isolated: no tests in the coder's copy
    expect(testerCopy["test/restock.test.js"]).toContain("restock rejects zero");
    expect(testerCopy["src/inventory.js"]).not.toContain("restock"); // isolated: no code in the tester's copy

    // Merge combined both roles' work, no conflicts.
    const merged = h.events.find((e) => e.type === "patches_merged")!.payload as { applied: any[]; conflicts: any[] };
    expect(merged.applied.map((a: any) => `${a.role}:${a.path}`)).toEqual(["coder:src/inventory.js", "coder:src/report.js", "test_writer:test/restock.test.js"]);
    expect(merged.conflicts).toEqual([]);

    // First checks: REAL test runs. The coder's off-by-one is caught by the agent-written tests.
    const round = (label: string) => Object.fromEntries(h.events.filter((e) => e.type === "check_result" && e.payload.round === label).map((e) => [e.payload.id, e.payload]));
    const first = round("after merge");
    expect(first.existing_tests.status).toBe("passed");
    expect(first.agent_tests.status).toBe("failed");
    expect(first.agent_tests.output).toMatch(/restock rejects zero and negative quantities/);
    expect(first.agent_tests_fail_before.status).toBe("passed"); // new tests fail on the original code
    expect(first.existing_tests_untouched.status).toBe("passed");

    // The scripted reviewer approved anyway; checks decided, so repair ran.
    const review = h.events.find((e) => e.type === "review_result")!.payload;
    expect(review.approve).toBe(true);
    expect(review.note).toMatch(/Checks decide/);
    expect(types).toContain("repair_started");

    // After the single repair round, every check passes.
    const final = round("after repair");
    expect(Object.values(final).map((c: any) => [c.id, c.status])).toEqual([
      ["existing_tests", "passed"],
      ["agent_tests", "passed"],
      ["agent_tests_fail_before", "passed"],
      ["existing_tests_untouched", "passed"],
    ]);
    expect(outcome.status).toBe("succeeded");
    expect(outcome.orchestration.verdict).toBe("verified");
    expect(outcome.orchestration.requirements?.map((r) => [r.id, r.status])).toEqual([
      ["C1", "verified"],
      ["C2", "verified"],
      ["C3", "verified"],
      ["C4", "verified"],
      ["C5", "needs_human"],
    ]);
    expect(outcome.finalText).toMatch(/All automated checks passed\. 1 requirement\(s\) still need human judgement/);

    // One model for every role.
    expect(new Set(h.events.filter((e) => e.type === "model_request").map((e) => e.payload.modelId))).toEqual(new Set(["mock-team-v1"]));
    // The final workspace has the fix; the original project is untouched.
    expect(fs.readFileSync(path.join(h.workspace, "src/inventory.js"), "utf8")).toContain("quantity <= 0");
    expect(snapshot(path.join(FIXTURES, "inventory-service"))).toEqual(fixtureBefore);
  });

  it("a simple task skips planner, test writer and reviewer", async () => {
    const h = harnessFor("simple", docker, "Explain how the inventory module works");
    const outcome = await runTask(h.opts);
    expect(h.events.find((e) => e.type === "strategy_decided")?.payload).toMatchObject({ strategy: "direct", reason: expect.stringMatching(/explore/) });
    expect(h.events.some((e) => e.type === "role_started")).toBe(false);
    expect(Object.keys(outcome.orchestration.roles)).toEqual(["main"]);
    // The explore script wrote NOTES.md, so the existing tests were re-run as a regression check.
    expect(outcome.orchestration.checks?.map((c) => [c.id, c.status])).toEqual([
      ["existing_tests", "passed"],
      ["existing_tests_untouched", "passed"],
    ]);
    expect(outcome.status).toBe("succeeded");
  });

  it("through the app: the report is stored, events are role-tagged, and a worker restart resumes at the right phase", async () => {
    const dataDir = tmpDir("hlab-orch-app-");
    const paths = appPaths(dataDir);
    const db = openDb(paths.dbFile);
    const server = createApp(db, paths, docker).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let worker = startWorker({ db, sandbox: docker, pollMs: 25 });
    try {
      const res = await fetch(`${base}/api/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ task: TEAM_TASK, source: { kind: "fixture", name: "inventory-service" }, modelId: "mock-team-v1" }),
      });
      const { runId } = await res.json();
      // Interrupt the worker right after the plan is ready, then start a new one.
      await waitFor(() => listEvents(db, runId).some((e) => e.type === "plan_ready"), 60_000, "plan_ready");
      await worker.stop();
      worker = startWorker({ db, sandbox: docker, pollMs: 25 });
      await waitFor(() => ["succeeded", "checks_failed", "failed"].includes(getRun(db, runId)!.status), 150_000, "run end");

      const run = getRun(db, runId)!;
      expect(run.status).toBe("succeeded");
      const orch = JSON.parse(run.orchestration!) as OrchestrationState;
      expect(orch).toMatchObject({ strategy: "team", phase: "done", verdict: "verified" });
      const events = listEvents(db, runId);
      // The planner ran exactly once even though the worker restarted mid-run.
      expect(events.filter((e) => e.type === "agent_finished" && e.payload.role === "planner")).toHaveLength(1);
      // A role interrupted by the restart starts again, but RESUMES from its journal (run_resumed), never from scratch.
      const started = events.filter((e) => e.type === "role_started").map((e) => e.payload.role as string);
      expect([...new Set(started)]).toEqual(["planner", "coder", "test_writer", "reviewer", "repair"]);
      for (const role of new Set(started.filter((r, i) => started.indexOf(r) !== i))) {
        expect(events.some((e) => e.type === "run_resumed" && e.payload.role === role)).toBe(true);
        expect(events.filter((e) => e.type === "run_started" && e.payload.role === role)).toHaveLength(1);
      }
      expect(events.some((e) => e.type === "run_interrupted")).toBe(true);
      expect(events.filter((e) => e.type === "tool_call").every((e) => typeof e.payload.role === "string")).toBe(true);
      expect(events.at(-1)?.type).toBe("run_finished");
      // Totals add up across roles.
      expect(run.model_calls).toBe(Object.values(orch.roles).reduce((n, r) => n + (r?.modelCalls ?? 0), 0));
      const detail = await (await fetch(`${base}/api/runs/${runId}`)).json();
      expect(detail.changes.map((c: any) => c.path)).toEqual(["src/inventory.js", "src/report.js", "test/restock.test.js"]);
    } finally {
      await worker.stop();
      server.close();
      db.close();
      rmrf(dataDir);
    }
  });
});
