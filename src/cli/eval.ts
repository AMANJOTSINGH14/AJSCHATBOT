import path from "node:path";
import { appPaths, repoRoot } from "../config";
import { LIVE_PROVIDERS, type LiveProvider } from "../core/disclosure";
import { loadDotEnv } from "../env";
import { planEval, runEval, type EvalRow, type EvalSpec } from "../eval/runner";
import { DockerSandbox } from "../sandbox/docker";
import { openDb } from "../store/db";
import { ConnectionStore } from "../connections/store";

// `npm run eval` — the optional benchmark. The ONLY way a benchmark starts.
//
//   npm run eval                                   $0 mock suite (every task with its scripted mocks)
//   npm run eval -- --reps 3 --tasks fix-calculator
//   npm run eval -- --models claude-haiku-5-5 --allow anthropic --reps 5 --max-cost-per-run 0.2
//        → prints the plan and the worst-case spend, starts NOTHING
//   ... --confirm-spend <exact total from the plan>  → runs it
//
// Results go to SQLite (benchmark_results, shown in the UI under Benchmarks) and to
// .data/evals/<batch>/report.json, with every run's folder kept for inspection.

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const list = (v?: string) => (v ? v.split(",").map((s) => s.trim()).filter(Boolean) : undefined);

async function main() {
  loadDotEnv();
  const only = arg("only");
  const spec: EvalSpec = {
    taskIds: list(arg("tasks")),
    models: list(arg("models")),
    repetitions: Number(arg("reps") ?? 1),
    include: only ? { tasks: only === "tasks", context: only === "context", constraint: only === "constraint" } : undefined,
    maxCostPerRunUsd: arg("max-cost-per-run") ? Number(arg("max-cost-per-run")) : undefined,
    policy: { allowedProviders: (list(arg("allow")) ?? []).filter((p): p is LiveProvider => LIVE_PROVIDERS.includes(p as LiveProvider)) },
    confirmPaid: arg("confirm-spend") !== undefined,
    acknowledgedSpendUsd: arg("confirm-spend") !== undefined ? Number(arg("confirm-spend")) : undefined,
  };
  const dataDirForPlan = arg("data-dir") ?? process.env.HANDOFF_LAB_DATA_DIR ?? path.join(repoRoot, ".data");
  const planDb = openDb(appPaths(dataDirForPlan).dbFile);
  const plan = planEval(spec, process.env, new ConnectionStore(planDb, dataDirForPlan));
  planDb.close();
  console.log(`Benchmark plan: ${plan.runs} run(s) in ${plan.items.length} item(s)`);
  for (const i of plan.items) console.log(`  ${i.kind.padEnd(18)} ${i.taskId.padEnd(18)} ${i.modelId.padEnd(26)} ×${i.repetitions}${i.paid ? "  (PAID)" : ""}`);
  if (plan.blockers.length) {
    console.error(`\nCannot run:\n  ${plan.blockers.join("\n  ")}`);
    process.exit(2);
  }
  if (plan.paid && arg("confirm-spend") === undefined) {
    console.log(`\n${plan.paidRuns} paid run(s), each limited to $${plan.maxCostPerRunUsd}: worst case $${plan.totalMaxCostUsd}.`);
    console.log(`Nothing was started. To run it, add:  --confirm-spend ${plan.totalMaxCostUsd}`);
    process.exit(2);
  }
  const dataDir = arg("data-dir") ?? process.env.HANDOFF_LAB_DATA_DIR ?? path.join(repoRoot, ".data");
  const paths = appPaths(dataDir);
  const db = openDb(paths.dbFile);
  const result = await runEval({ db, paths, sandbox: new DockerSandbox(), spec, log: (m) => console.log(m), connections: new ConnectionStore(db, dataDir) });
  console.log(`\n${summarize(result.rows)}\nReport: ${result.reportPath}\nBatch: ${result.batchId} (also under Benchmarks in the UI)`);
  db.close();
}

export function summarize(rows: EvalRow[]): string {
  const groups = new Map<string, EvalRow[]>();
  for (const r of rows) {
    const k = `${r.measures === "harness" ? "HARNESS (deterministic)" : "MODEL (measured)"} | ${r.evalKind} | ${r.taskId} | ${r.modelId}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  return [...groups]
    .map(([k, rs]) => {
      const pass = rs.filter((r) => r.passed).length;
      const tok = rs.every((r) => r.inputTokens !== null) ? ` · ${Math.round(rs.reduce((n, r) => n + (r.inputTokens ?? 0) + (r.outputTokens ?? 0), 0) / rs.length)} tokens/run` : "";
      const lat = rs.every((r) => r.latencyMs !== null) ? ` · ${(rs.reduce((n, r) => n + (r.latencyMs ?? 0), 0) / rs.length / 1000).toFixed(1)} s/run` : "";
      const cost = rs.every((r) => r.costUsd !== null) ? ` · $${rs.reduce((n, r) => n + (r.costUsd ?? 0), 0).toFixed(4)}` : "";
      return `${pass}/${rs.length} passed  ${k}${tok}${lat}${cost}`;
    })
    .join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]).includes(path.join("cli", "eval"))) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
