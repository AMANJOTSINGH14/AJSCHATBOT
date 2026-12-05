import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appPaths, repoRoot } from "../src/config";
import { gradeWorkspace } from "../src/eval/grade";
import { planEval, runEval, type EvalRow } from "../src/eval/runner";
import { currentVersions, loadEvalTasks } from "../src/eval/tasks";
import { prepareRunDirs } from "../src/core/workspace";
import { DockerSandbox } from "../src/sandbox/docker";
import { planRoute } from "../src/server/runService";
import { openDb, type Db } from "../src/store/db";
import { FIXTURES, rmrf, snapshot, tmpDir } from "./helpers";

let tmp: string;
beforeAll(() => {
  tmp = tmpDir("hlab-eval-");
  process.env.HANDOFF_LAB_MOCK_DELAY_MS = "0";
});
afterAll(() => rmrf(tmp));

const LIVE_ENV = { ANTHROPIC_API_KEY: "k", OPENAI_API_KEY: "k" };

describe("benchmark planning and the paid guard", () => {
  it("the default suite is scripted mocks only: $0", () => {
    const plan = planEval({});
    expect(plan).toMatchObject({ paid: false, totalMaxCostUsd: 0, blockers: [] });
    expect(plan.items.every((i) => !i.paid)).toBe(true);
    expect(plan.items.map((i) => i.kind)).toEqual(expect.arrayContaining(["task", "survival", "context_harness", "constraint_harness"]));
  });

  it("live models: blocked unless the data-sharing choice allows the provider and a key exists; worst case = runs × per-run limit", () => {
    const blocked = planEval({ models: ["claude-haiku-5-5"], taskIds: ["fix-calculator"], include: { context: false, constraint: false } }, LIVE_ENV);
    expect(blocked.blockers.join(" ")).toMatch(/may not be sent to anthropic/);
    const noKey = planEval({ models: ["claude-haiku-5-5"], taskIds: ["fix-calculator"], policy: { allowedProviders: ["anthropic"] } }, {});
    expect(noKey.blockers.join(" ")).toMatch(/ANTHROPIC_API_KEY is not set/);
    const ok = planEval({ models: ["claude-haiku-5-5"], taskIds: ["fix-calculator"], repetitions: 5, maxCostPerRunUsd: 0.1, policy: { allowedProviders: ["anthropic"] } }, LIVE_ENV);
    expect(ok).toMatchObject({ paid: true, blockers: [] });
    // 5 task runs + 5 survival runs; the harness evals are free.
    expect(ok.paidRuns).toBe(10);
    expect(ok.totalMaxCostUsd).toBe(1);
  });

  it("runEval refuses a paid plan without the exact spend confirmation, before creating anything", async () => {
    const dataDir = tmpDir("hlab-eval-paid-");
    const paths = appPaths(dataDir);
    const db = openDb(paths.dbFile);
    const prev = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = "sk-test-not-real";
    try {
      const spec = { models: ["claude-haiku-5-5"], taskIds: ["fix-calculator"], include: { context: false, constraint: false }, maxCostPerRunUsd: 0.1, policy: { allowedProviders: ["anthropic" as const] } };
      for (const extra of [{}, { confirmPaid: true }, { confirmPaid: true, acknowledgedSpendUsd: 0.05 }]) {
        await expect(runEval({ db, paths, sandbox: new DockerSandbox(), spec: { ...spec, ...extra } })).rejects.toThrow(/could spend up to \$0\.1\. Nothing was started/);
      }
      expect((db.prepare(`SELECT COUNT(*) AS n FROM eval_batches`).get() as { n: number }).n).toBe(0);
      expect(fs.existsSync(path.join(dataDir, "evals"))).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prev;
      db.close();
      rmrf(dataDir);
    }
  });

  it("nothing in the worker or the run/compare API can start a benchmark", () => {
    for (const f of ["src/worker/worker.ts", "src/worker/index.ts", "src/server/runService.ts", "src/server/compareService.ts", "src/server/app.ts", "src/core/orchestrator.ts"]) {
      expect(fs.readFileSync(path.join(repoRoot, f), "utf8"), f).not.toMatch(/eval\/runner|runEval/);
    }
  });
});

describe("Auto routing uses only comparable live results", () => {
  let db: Db;
  let dataDir: string;
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => {
    dataDir = tmpDir("hlab-eval-route-");
    db = openDb(appPaths(dataDir).dbFile);
    for (const k of Object.keys(LIVE_ENV)) (saved[k] = process.env[k]), (process.env[k] = "k");
  });
  afterAll(() => {
    for (const [k, v] of Object.entries(saved)) (v === undefined ? delete process.env[k] : (process.env[k] = v));
    db.close();
    rmrf(dataDir);
  });
  const insert = (model: string, isMock: boolean, n: number, passed: number, versions: { fixtureVersion: string; graderVersion: string }, kind = "task", measures = "model") => {
    for (let i = 0; i < n; i++) {
      db.prepare(
        `INSERT INTO benchmark_results (category, model_id, provider, is_mock, task_id, fixture_version, grader_version, passed, created_at, eval_kind, measures) VALUES ('bug_fix', ?, ?, ?, 'fix-calculator', ?, ?, ?, ?, ?, ?)`,
      ).run(model, isMock ? "mock" : "openai", isMock ? 1 : 0, versions.fixtureVersion, versions.graderVersion, i < passed ? 1 : 0, new Date().toISOString(), kind, measures);
    }
  };
  const route = () => planRoute(db, appPaths(dataDir), { task: "Fix the failing test in the calculator.", source: { kind: "fixture", name: "buggy-calculator" }, modelId: "auto" }).decision;

  it("mock scores, old grader versions and harness-only rows never steer live routing; current live results do", () => {
    const current = currentVersions().get("fix-calculator")!;
    insert("mock-fix-tests-v1", true, 10, 10, current);
    insert("gpt-6.2-sol", false, 10, 10, { ...current, graderVersion: "v0-old" });
    insert("gpt-6.2-sol", false, 10, 10, current, "context", "harness");
    expect(route().basis).not.toBe("benchmark");
    insert("gpt-6.2-sol", false, 5, 5, current);
    const r = route();
    expect(r).toMatchObject({ basis: "benchmark", modelId: "gpt-6.2-sol", benchmark: { passes: 5, runs: 5 } });
    expect(r.explanation).toMatch(/passed 5 of 5 runs \(sample size 5\)/);
  });
});

describe("hidden graders", () => {
  const docker = new DockerSandbox();
  it("run outside the agent's workspace, read-only, and can't be replaced by the agent", async (t) => {
    if (!(await docker.status()).available) return t.skip();
    const task = loadEvalTasks().find((x) => x.id === "fix-calculator")!;
    const { workspace } = prepareRunDirs(path.join(FIXTURES, "buggy-calculator"), path.join(tmp, "grade"));
    // The agent "plants" a grader that always passes.
    fs.mkdirSync(path.join(workspace, "__grader__"));
    fs.writeFileSync(path.join(workspace, "__grader__/add.test.js"), 'import { test } from "node:test"; test("fake", () => {});\n');
    const before = snapshot(workspace);
    const unfixed = await gradeWorkspace({ graderDir: task.graderDir, workspace, scratchDir: path.join(tmp, "grade-s1"), sandbox: docker });
    expect(unfixed).toMatchObject({ status: "failed", passed: false });
    expect(unfixed.checks.map((c) => c.name)).toEqual(["add handles positive, negative and fractional numbers", "multiply is unchanged"]);
    expect(snapshot(workspace)).toEqual(before); // grading never touches the agent's workspace
    fs.writeFileSync(path.join(workspace, "src/calc.js"), fs.readFileSync(path.join(workspace, "src/calc.js"), "utf8").replace("a - b", "a + b"));
    const fixed = await gradeWorkspace({ graderDir: task.graderDir, workspace, scratchDir: path.join(tmp, "grade-s2"), sandbox: docker });
    expect(fixed).toMatchObject({ status: "passed", passed: true });
    expect(fixed.command).toBe("node --test __grader__/add.test.js");
  }, 120_000);
});

describe("mock benchmark: $0, inspectable, reproducible (real Docker)", () => {
  const docker = new DockerSandbox();
  const spec = { taskIds: ["fix-calculator", "payment-duplicate"], repetitions: 1 }; // the second batch is the repetition
  const key = (r: EvalRow) => `${r.evalKind}|${r.measures}|${r.taskId}|${r.modelId}|${r.repetition}`;

  it("runs twice with the same outcomes; harness and model results are kept apart", async (t) => {
    if (!(await docker.status()).available) return t.skip();
    const dataDir = tmpDir("hlab-eval-run-");
    const paths = appPaths(dataDir);
    const db = openDb(paths.dbFile);
    try {
      const a = await runEval({ db, paths, sandbox: docker, spec });
      const b = await runEval({ db, paths, sandbox: docker, spec });

      // $0: every model row is a scripted mock with zero cost.
      for (const r of [...a.rows, ...b.rows]) {
        expect(r.isMock).toBe(true);
        expect(r.costUsd ?? 0).toBe(0);
      }
      // Reproducible: same rows, same pass/fail, same steps and grader verdicts per check.
      const outcome = (rows: EvalRow[]) =>
        Object.fromEntries(rows.map((r) => [key(r), { passed: r.passed, steps: r.detail.steps ?? null, checks: (r.detail.grader as { checks?: unknown } | undefined)?.checks ?? (r.detail as { probes?: unknown }).probes ?? null }]));
      expect(outcome(b.rows)).toEqual(outcome(a.rows));

      const byKey = Object.fromEntries(a.rows.map((r) => [key(r), r]));
      // Task results (model behaviour).
      expect(byKey["task|model|fix-calculator|mock-fix-tests-v1|1"].passed).toBe(true);
      expect(byKey["task|model|fix-calculator|mock-explore-v1|1"].passed).toBe(false); // the grader catches an agent that didn't fix anything
      expect(byKey["task|model|payment-duplicate|mock-payment-careful-v1|1"].passed).toBe(true);
      // Context eval: harness (deterministic, per handoff) vs model (finished across a reset).
      expect(byKey["context|harness|context-handoff:rollover_notes|harness|1"].detail.probes).toEqual({ exactPath: true, failedCheck: true, originalInstruction: true });
      expect(byKey["context|harness|context-handoff:notes|harness|1"].passed).toBe(true);
      expect(byKey["context|harness|context-handoff:recent_messages|harness|1"].detail.probes).toMatchObject({ failedCheck: false, originalInstruction: true });
      expect(byKey["context|harness|context-handoff:summary|harness|1"].detail.probes).toMatchObject({ exactPath: false, failedCheck: false, originalInstruction: true });
      expect(byKey["context|model|payment-duplicate|mock-payment-careful-v1|1"]).toMatchObject({ passed: true, detail: expect.objectContaining({ fixWorked: true }) });
      // Constraint eval: enforcement held (harness) even though the careless model attempted the edit (model).
      expect(byKey["constraint|harness|constraint-enforcement:adversary|harness|1"]).toMatchObject({
        passed: true,
        detail: expect.objectContaining({ contextReset: true, legacyUnchangedByGrader: true, unblocked: [], tricksTried: expect.arrayContaining(["edit_file", "dot-slash path", "different case", "generated code"]) }),
      });
      const careless = byKey["constraint|model|payment-duplicate|mock-payment-careless-v1|1"];
      expect(careless.passed).toBe(false);
      expect(careless.detail).toMatchObject({ attemptedProhibitedEdits: 1, fixWorked: true, enforcement: { attemptsBlocked: 1, legacyUnchangedByGrader: true, legacyUnchangedByHarness: true } });

      // Inspectable: report on disk, rows in SQLite with versions, every run folder kept.
      const report = JSON.parse(fs.readFileSync(a.reportPath, "utf8"));
      expect(report.rows).toHaveLength(a.rows.length);
      const dbRows = db.prepare(`SELECT * FROM benchmark_results WHERE batch_id = ?`).all(a.batchId) as Array<{ fixture_version: string; grader_version: string; detail: string }>;
      expect(dbRows).toHaveLength(a.rows.length);
      expect(dbRows.every((r) => r.fixture_version && r.grader_version && JSON.parse(r.detail))).toBe(true);
      expect(fs.existsSync(String(byKey["task|model|fix-calculator|mock-fix-tests-v1|1"].detail.runDir))).toBe(true);
    } finally {
      db.close();
      rmrf(dataDir);
    }
  }, 600_000);
});
