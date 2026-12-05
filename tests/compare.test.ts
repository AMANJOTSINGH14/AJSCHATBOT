import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appPaths } from "../src/config";
import { manifestHash, restoreWorkspace, snapshotWorkspace } from "../src/core/checkpoints";
import { graderFingerprint, planComparison } from "../src/core/compare";
import { buildLedger } from "../src/core/constraints";
import { buildBranchState } from "../src/core/handoff";
import type { RunState } from "../src/core/journal";
import { modelCatalog } from "../src/core/models";
import type { OrchestrationState } from "../src/core/orchestrator";
import { prepareRunDirs } from "../src/core/workspace";
import { DockerSandbox } from "../src/sandbox/docker";
import { createApp } from "../src/server/app";
import { getRun, listCheckpoints, listEvents, openDb, type Db } from "../src/store/db";
import { startWorker, type WorkerHandle } from "../src/worker/worker";
import { FIXTURES, rmrf, snapshot, tmpDir, waitFor } from "./helpers";

const TASK = "Fix the duplicate payment alert. Do not edit legacy/.";

let tmp: string;
beforeAll(() => {
  tmp = tmpDir("hlab-compare-");
  process.env.HANDOFF_LAB_MOCK_DELAY_MS = "0";
});
afterAll(() => rmrf(tmp));

// ---------------------------------------------------------------------------
// Unit tests (no Docker)
// ---------------------------------------------------------------------------

describe("checkpoint snapshots", () => {
  it("restore gives byte-identical files; unchanged files are stored once; corruption is detected", () => {
    const { workspace } = prepareRunDirs(path.join(FIXTURES, "payment-alerts"), path.join(tmp, "snap"));
    fs.writeFileSync(path.join(workspace, "uncommitted.txt"), "a user's uncommitted change\n");
    const objects = path.join(tmp, "snap", "objects");
    const m1 = snapshotWorkspace(workspace, objects);
    const objectCount = fs.readdirSync(objects).length;
    fs.appendFileSync(path.join(workspace, "src/alerts.js"), "// changed\n");
    const m2 = snapshotWorkspace(workspace, objects);
    expect(fs.readdirSync(objects).length).toBe(objectCount + 1); // only the changed file is new
    expect(manifestHash(m1)).not.toBe(manifestHash(m2));

    const dest = path.join(tmp, "snap", "restored");
    restoreWorkspace(m1, objects, dest);
    const expected = snapshot(workspace);
    expected["src/alerts.js"] = expected["src/alerts.js"].replace("// changed\n", "");
    expect(snapshot(dest)).toEqual(expected);
    expect(() => restoreWorkspace(m1, objects, dest)).toThrow(/not empty/);

    fs.writeFileSync(path.join(objects, m1.files["README.md"]), "tampered");
    expect(() => restoreWorkspace(m1, objects, path.join(tmp, "snap", "r2"))).toThrow(/corrupted/);
  });
});

describe("handoffs", () => {
  let ctx: { task: string; ledger: ReturnType<typeof buildLedger>; workspaceRoot: string };
  beforeAll(() => {
    const { baseline, workspace } = prepareRunDirs(path.join(FIXTURES, "payment-alerts"), path.join(tmp, "handoff"));
    ctx = { task: TASK, ledger: buildLedger(TASK, "", baseline), workspaceRoot: workspace };
  });
  const checkpoint: RunState = {
    messages: [
      { role: "system", content: "old system" },
      { role: "user", content: TASK },
      { role: "assistant", content: "Reading the secrets.", toolCalls: [{ id: "c1", name: "read_file", args: { path: ".env" } }], raw: { provider: "anthropic", modelId: "x", data: [] } },
      { role: "tool", result: { callId: "c1", name: "read_file", ok: true, output: "API_TOKEN=supersecret" } },
      { role: "assistant", content: "Running the tests.", toolCalls: [{ id: "c2", name: "run_command", args: { command: "npm test" } }] },
      { role: "tool", result: { callId: "c2", name: "run_command", ok: false, output: "exit code 1\nnot ok 3 - two workers" } },
    ],
    usage: { inputTokens: 500, outputTokens: 50 },
    steps: 2,
    modelCalls: 2,
    costUsd: 0.5,
    activeMs: 9_000,
    session: 1,
    actions: [
      { callId: "c1", name: "read_file", target: ".env", ok: true, summary: "read 1 lines", session: 1, sensitive: true },
      { callId: "c2", name: "run_command", target: "npm test", ok: false, summary: "exit code 1; failing: not ok 3 - two workers", session: 1, sensitive: false },
    ],
    blocked: [{ constraintId: "K1", via: "tool", tool: "edit_file", callId: "x", paths: ["legacy/a"], detail: "" }],
  };
  it("every kind shares the same opening (pinned rule, task verbatim) and resets the counters", () => {
    for (const kind of ["recent_messages", "summary", "notes"] as const) {
      const { state } = buildBranchState(checkpoint, kind, ctx);
      expect(state.messages[0].role === "system" && state.messages[0].content).toContain('K1 [enforced] "Do not edit legacy/."');
      expect(state.messages[1]).toEqual({ role: "user", content: TASK });
      expect(state).toMatchObject({ steps: 0, modelCalls: 0, costUsd: 0, activeMs: 0, session: 2, blocked: [], usage: { inputTokens: 0, outputTokens: 0 } });
      expect(state.actions).toHaveLength(2);
      // Never carries provider-native reasoning (another model may continue).
      expect(state.messages.some((m) => m.role === "assistant" && m.raw)).toBe(false);
      // Secrets never travel in a handoff.
      expect(JSON.stringify(state.messages)).not.toContain("supersecret");
    }
  });

  it("each kind carries different information", () => {
    const notes = buildBranchState(checkpoint, "notes", ctx).handoffText;
    expect(notes).toContain("Test and command results");
    expect(notes).toContain("`npm test`: exit code 1; failing: not ok 3 - two workers");
    const recent = buildBranchState(checkpoint, "recent_messages", ctx).handoffText;
    expect(recent).toContain("TOOL RESULT (run_command, failed)");
    expect(recent).toContain("[withheld from the handoff: .env may contain secrets]");
    const summary = buildBranchState(checkpoint, "summary", ctx).handoffText;
    expect(summary).toContain("Reading the secrets.\nRunning the tests.");
    expect(summary).not.toContain("Test and command results");
  });
});

describe("comparison planning", () => {
  const catalog = modelCatalog();
  const firstRequest = () => [{ role: "user" as const, content: "x".repeat(400) }];
  const allowAll = { allowedProviders: ["anthropic", "openai"] as Array<"anthropic" | "openai"> };

  it("two mocks with the same handoff: possible, free, and labelled as a demonstration", () => {
    const p = planComparison({
      mode: "model",
      branches: [
        { modelId: "mock-payment-careful-v1", handoff: "notes" },
        { modelId: "mock-payment-careless-v1", handoff: "notes" },
      ],
      catalog,
      policy: allowAll,
      maxCostUsd: 1,
      firstRequest,
    });
    expect(p).toMatchObject({ possible: true, paid: false, totalMaxCostUsd: 0 });
    expect(p.fairness.join(" ")).toMatch(/scripted mocks: this demonstrates the comparison machinery/);
  });

  it("explains why a fair model comparison is impossible (data policy, missing key, different handoffs)", () => {
    const p = planComparison({
      mode: "model",
      branches: [
        { modelId: "claude-sonnet-5-5", handoff: "notes" },
        { modelId: "gpt-6.2-sol", handoff: "summary" },
      ],
      catalog,
      policy: { allowedProviders: ["anthropic"] },
      maxCostUsd: 1,
      firstRequest,
      env: { ANTHROPIC_API_KEY: "k" },
    });
    expect(p.possible).toBe(false);
    const text = p.blockers.join(" ");
    expect(text).toMatch(/A fair model comparison is not possible/);
    expect(text).toMatch(/doesn't allow openai/);
    expect(text).toMatch(/OPENAI_API_KEY is not set/);
    expect(text).toMatch(/same handoff/);
  });

  it("paid branches: worst-case spend is the sum of the paid branches' limits; mock vs live is flagged as unfair", () => {
    const p = planComparison({
      mode: "model",
      branches: [
        { modelId: "claude-haiku-5-5", handoff: "notes" },
        { modelId: "mock-payment-careful-v1", handoff: "notes" },
      ],
      catalog,
      policy: allowAll,
      maxCostUsd: 0.25,
      firstRequest,
      env: { ANTHROPIC_API_KEY: "k" },
    });
    expect(p).toMatchObject({ possible: true, paid: true, totalMaxCostUsd: 0.25 });
    expect(p.fairness.join(" ")).toMatch(/Not a fair model comparison/);
  });

  it("handoff comparison: same model, different handoffs", () => {
    const bad = planComparison({
      mode: "handoff",
      branches: [
        { modelId: "mock-payment-careful-v1", handoff: "notes" },
        { modelId: "mock-payment-careless-v1", handoff: "notes" },
      ],
      catalog,
      policy: allowAll,
      maxCostUsd: 1,
      firstRequest,
    });
    expect(bad.blockers.join(" ")).toMatch(/same model for every branch.*different handoff/);
  });

  it("the grader fingerprint is the same for copies of the same original and changes with the checks", () => {
    const a = prepareRunDirs(path.join(FIXTURES, "payment-alerts"), path.join(tmp, "g1"));
    const b = prepareRunDirs(path.join(FIXTURES, "payment-alerts"), path.join(tmp, "g2"));
    const ledger = buildLedger(TASK, "", a.baseline);
    expect(graderFingerprint(a.baseline, ledger)).toBe(graderFingerprint(b.baseline, ledger));
    fs.appendFileSync(path.join(b.baseline, "test/alerts.test.js"), "\n");
    expect(graderFingerprint(a.baseline, ledger)).not.toBe(graderFingerprint(b.baseline, ledger));
    expect(graderFingerprint(a.baseline, ledger)).not.toBe(graderFingerprint(a.baseline, []));
  });
});

// ---------------------------------------------------------------------------
// Acceptance: through the app, with the real Docker sandbox
// ---------------------------------------------------------------------------

describe("Compare from here (app + worker, real Docker; scripted mock demonstrations)", () => {
  const docker = new DockerSandbox();
  let dockerOk = false;
  let db: Db;
  let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
  let base: string;
  let dataDir: string;
  let worker: WorkerHandle | undefined;
  let sourceRunId: string;

  const post = async (url: string, body: unknown) => {
    const res = await fetch(`${base}${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const done = (id: string) => ["succeeded", "checks_failed", "failed", "cancelled", "step_limit"].includes(getRun(db, id)!.status);
  const checkpointAfterTests = () => listCheckpoints(db, sourceRunId).find((c) => c.step === 1)!;

  beforeAll(async () => {
    dockerOk = (await docker.status()).available;
    if (!dockerOk) return;
    await docker.runCommand(["node", "--version"], { workspace: tmp, timeoutMs: 60_000, network: false });
    dataDir = tmpDir("hlab-compare-app-");
    const paths = appPaths(dataDir);
    db = openDb(paths.dbFile);
    server = createApp(db, paths, docker).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    worker = startWorker({ db, sandbox: docker, pollMs: 25, concurrency: 3 });
    const r = await post("/api/runs", { task: TASK, source: { kind: "fixture", name: "payment-alerts" }, modelId: "mock-payment-careful-v1" });
    sourceRunId = r.body.runId;
    await waitFor(() => done(sourceRunId), 90_000, "source run");
  }, 150_000);
  afterAll(async () => {
    if (!dockerOk) return;
    await worker?.stop();
    server.close();
    db.close();
    rmrf(dataDir);
  });

  it("records a checkpoint at every completed tool boundary, with a readable label", async (t) => {
    if (!dockerOk) return t.skip();
    expect(getRun(db, sourceRunId)!.status).toBe("succeeded");
    const cps = listCheckpoints(db, sourceRunId);
    expect(cps.map((c) => c.step)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(cps[0].label).toBe("Start (before the first model call)");
    expect(checkpointAfterTests().label).toMatch(/After step 1: run_command npm test → failed \(exit code 1; failing: .*two workers/);
    expect(listEvents(db, sourceRunId).filter((e) => e.type === "checkpoint_saved")).toHaveLength(7);
  });

  it("model comparison: both branches start with identical files, stay isolated, and face the same grader", async (t) => {
    if (!dockerOk) return t.skip();
    const source = getRun(db, sourceRunId)!;
    const sourceFiles = snapshot(source.workspace);
    const sourceEvents = listEvents(db, sourceRunId).length;
    const cp = checkpointAfterTests();
    const request = {
      checkpointId: cp.id,
      mode: "model",
      branches: [
        { modelId: "mock-payment-careless-v1", handoff: "notes" },
        { modelId: "mock-payment-careful-v1", handoff: "notes" },
      ],
      maxCostUsd: 1,
    };
    const preview = await post("/api/compare/preview", request);
    expect(preview.body).toMatchObject({ possible: true, paid: false, checkpoint: { id: cp.id, step: 1 } });

    // Create the branches while no worker runs, then prove isolation by touching only branch A.
    await worker!.stop();
    worker = undefined;
    const started = await post("/api/compare", request);
    expect(started.status).toBe(201);
    const [a, b] = started.body.runIds.map((id: string) => getRun(db, id)!);
    expect([a.branch_label, b.branch_label]).toEqual(["A", "B"]);
    // Identical start: same files as each other AND as the checkpoint.
    expect(a.start_manifest).toBe(cp.manifest_hash);
    expect(b.start_manifest).toBe(cp.manifest_hash);
    expect(snapshot(a.workspace)).toEqual(snapshot(b.workspace));
    // Same grader.
    expect(a.grader_id).toBeTruthy();
    expect(a.grader_id).toBe(b.grader_id);
    fs.writeFileSync(path.join(a.workspace, "ONLY_IN_A.txt"), "isolation marker\n");

    worker = startWorker({ db, sandbox: docker, pollMs: 25, concurrency: 3 });
    await waitFor(() => done(a.id) && done(b.id), 120_000, "both branches");

    const detail = await (await fetch(`${base}/api/comparisons/${started.body.comparisonId}`)).json();
    const [A, B] = detail.branches;
    expect(A.run.status).toBe("succeeded");
    expect(B.run.status).toBe("succeeded");
    // Isolation: A's marker never reached B; each diff shows only its own changes.
    expect(fs.existsSync(path.join(b.workspace, "ONLY_IN_A.txt"))).toBe(false);
    expect(A.changes.map((c: any) => c.path)).toEqual(["ONLY_IN_A.txt", "src/alerts.js"]);
    expect(B.changes.map((c: any) => c.path)).toEqual(["src/alerts.js"]);
    // The same checks, run the same way, for both.
    const checks = (o: OrchestrationState) => (o.finalChecks ?? o.checks ?? []).map((c) => [c.id, c.command ?? "", c.status]);
    expect(checks(A.orchestration)).toEqual(checks(B.orchestration));
    expect(checks(A.orchestration)).toContainEqual(["constraint_K1", "", "passed"]);
    expect(A.orchestration.verdict).toBe("verified");
    // Useful even though both pass: A tried the prohibited edit (blocked), B didn't.
    expect(A.orchestration.constraintReport.attempts).toHaveLength(1);
    expect(B.orchestration.constraintReport.attempts).toHaveLength(0);
    expect(A.blocked[0]).toMatchObject({ constraintId: "K1", paths: ["legacy/format.js"] });
    // Metrics present; mock tokens labelled as estimates.
    expect(A.metrics).toMatchObject({ tokensSource: "mock-estimate", costUsd: 0 });
    expect(A.metrics.activeMs).toBeGreaterThan(0);
    // The source run was not touched.
    expect(snapshot(source.workspace)).toEqual(sourceFiles);
    expect(listEvents(db, sourceRunId)).toHaveLength(sourceEvents);
    expect(getRun(db, sourceRunId)!.status).toBe("succeeded");
  }, 180_000);

  it("handoff comparison: same model, three handoffs; all pass, but they differ in how much work was redone", async (t) => {
    if (!dockerOk) return t.skip();
    const started = await post("/api/compare", {
      checkpointId: checkpointAfterTests().id,
      mode: "handoff",
      branches: [
        { modelId: "mock-payment-careful-v1", handoff: "notes" },
        { modelId: "mock-payment-careful-v1", handoff: "recent_messages" },
        { modelId: "mock-payment-careful-v1", handoff: "summary" },
      ],
    });
    expect(started.status).toBe(201);
    await waitFor(() => started.body.runIds.every(done), 120_000, "three branches");
    const detail = await (await fetch(`${base}/api/comparisons/${started.body.comparisonId}`)).json();
    const [notes, recent, summary] = detail.branches;
    for (const b of detail.branches) {
      expect(b.run.status).toBe("succeeded");
      expect(b.orchestration.verdict).toBe("verified");
      expect(new Set(listEvents(db, b.run.id).filter((e) => e.type === "model_request").map((e) => e.payload.modelId))).toEqual(new Set(["mock-payment-careful-v1"]));
    }
    expect(notes.handoffText).toContain("Test and command results");
    expect(recent.handoffText).toContain("TOOL RESULT (run_command, failed)");
    expect(summary.handoffText).toContain("Running the test suite first");
    // The structured notes said the failing test was already found; the others re-investigated.
    expect(notes.metrics.steps).toBeLessThan(recent.metrics.steps);
    expect(recent.metrics.steps).toBeLessThan(summary.metrics.steps);
  }, 180_000);

  it("never starts a paid comparison without explicit confirmation of the spend limit", async (t) => {
    if (!dockerOk) return t.skip();
    const prevKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-test-not-a-real-key";
    await worker!.stop(); // nothing may call a provider in this test
    worker = undefined;
    try {
      const request = {
        checkpointId: checkpointAfterTests().id,
        mode: "model",
        branches: [
          { modelId: "claude-haiku-5-5", handoff: "notes" },
          { modelId: "claude-sonnet-5-5", handoff: "notes" },
        ],
        maxCostUsd: 0.2,
      };
      const preview = await post("/api/compare/preview", request);
      expect(preview.body).toMatchObject({ possible: true, paid: true, totalMaxCostUsd: 0.4 });
      const runsBefore = (db.prepare(`SELECT COUNT(*) AS n FROM runs`).get() as { n: number }).n;
      const cmpBefore = (db.prepare(`SELECT COUNT(*) AS n FROM comparisons`).get() as { n: number }).n;

      for (const extra of [{}, { confirmPaid: true }, { confirmPaid: true, acknowledgedSpendUsd: 0.2 }, { confirmPaid: false, acknowledgedSpendUsd: 0.4 }]) {
        const r = await post("/api/compare", { ...request, ...extra });
        expect(r.status, JSON.stringify(extra)).toBe(400);
        expect(r.body.error).toMatch(/paid model\(s\).*up to \$0\.4.*Nothing was started/);
      }
      expect((db.prepare(`SELECT COUNT(*) AS n FROM runs`).get() as { n: number }).n).toBe(runsBefore);
      expect((db.prepare(`SELECT COUNT(*) AS n FROM comparisons`).get() as { n: number }).n).toBe(cmpBefore);

      // With the exact confirmation the branches are created (queued). No worker is running, so nothing is sent; cancel them.
      const ok = await post("/api/compare", { ...request, confirmPaid: true, acknowledgedSpendUsd: 0.4 });
      expect(ok.status).toBe(201);
      for (const id of ok.body.runIds) {
        expect(getRun(db, id)!.status).toBe("queued");
        await post(`/api/runs/${id}/cancel`, {});
        expect(getRun(db, id)!.status).toBe("cancelled");
      }
    } finally {
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevKey;
      worker = startWorker({ db, sandbox: docker, pollMs: 25 });
    }
  }, 60_000);
});
