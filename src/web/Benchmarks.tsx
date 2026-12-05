import { useEffect, useState } from "react";
import { api } from "./App";

// Benchmarks (Milestone 7): read-only. A benchmark only starts from `npm run eval`
// (never from this page, never from an ordinary task).

interface Batch {
  id: string;
  created_at: string;
  finished_at: string | null;
  status: string;
  report_path: string | null;
  spec: { plan?: { runs: number; paidRuns: number; totalMaxCostUsd: number } };
}
interface RoutingRow {
  category: string;
  modelId: string;
  runs: number;
  passes: number;
}
interface ResultRow {
  id: number;
  eval_kind: "task" | "context" | "constraint";
  measures: "model" | "harness";
  task_id: string;
  category: string;
  model_id: string;
  is_mock: number;
  repetition: number;
  passed: number;
  latency_ms: number | null;
  input_tokens: number | null;
  output_tokens: number | null;
  cost_usd: number | null;
  fixture_version: string;
  grader_version: string;
  detail: Record<string, any> | null;
}

export function BenchmarksView() {
  const [data, setData] = useState<{ batches: Batch[]; routing: RoutingRow[] } | null>(null);
  const [batch, setBatch] = useState<string | null>(null);
  const [rows, setRows] = useState<ResultRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<{ batches: Batch[]; routing: RoutingRow[] }>("/api/evals")
      .then((d) => (setData(d), setBatch((b) => b ?? d.batches[0]?.id ?? null)))
      .catch((e) => setError((e as Error).message));
  }, []);
  useEffect(() => {
    if (!batch) return;
    setRows(null);
    api<ResultRow[]>(`/api/evals/${batch}`).then(setRows).catch((e) => setError((e as Error).message));
  }, [batch]);

  if (error) return <p className="error">{error}</p>;
  if (!data) return <p className="muted">Loading…</p>;
  const model = rows?.filter((r) => r.measures === "model") ?? [];
  const harness = rows?.filter((r) => r.measures === "harness") ?? [];

  return (
    <>
      <div className="card">
        <h2>Benchmarks</h2>
        <p>
          Optional. Started only from the command line, never by an ordinary task: <code>npm run eval</code> runs the $0 scripted-mock suite. Live models need{" "}
          <code>--models … --allow anthropic|openai</code> and then <code>--confirm-spend &lt;worst case&gt;</code>, which the command prints first.
        </p>
        <p className="muted">
          Graders are hidden from the agent: they live in <code>evals/graders/</code>, run on a scratch copy of the final workspace, and are mounted read-only. Results from different fixture or grader versions are not
          comparable and are never mixed.
        </p>
        <h3>What Auto routing may use</h3>
        {data.routing.length === 0 ? (
          <p className="muted">Nothing yet: no live-model task results for the current fixture and grader versions. Mock results never count. Auto uses the configured default until a model has at least 5 comparable runs in a category.</p>
        ) : (
          <table className="roles">
            <thead>
              <tr>
                <th>Category</th>
                <th>Model</th>
                <th>Passed</th>
              </tr>
            </thead>
            <tbody>
              {data.routing.map((r) => (
                <tr key={`${r.category}-${r.modelId}`}>
                  <td>{r.category}</td>
                  <td>
                    <code>{r.modelId}</code>
                  </td>
                  <td>
                    {r.passes}/{r.runs}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <h3>Batches</h3>
        {data.batches.length === 0 && <p className="muted">No benchmark has been run yet.</p>}
        <ul className="runs">
          {data.batches.map((b) => (
            <li key={b.id} className={b.id === batch ? "active" : ""} onClick={() => setBatch(b.id)}>
              <span className={`status ${b.status === "finished" ? "succeeded" : b.status}`}>{b.status}</span>
              <span className="task">
                <code>{b.id}</code> · {b.spec.plan?.runs ?? "?"} run(s){b.spec.plan?.paidRuns ? ` · ${b.spec.plan.paidRuns} paid (limit $${b.spec.plan.totalMaxCostUsd})` : " · $0"}
              </span>
            </li>
          ))}
        </ul>
      </div>
      {rows && (
        <>
          <ResultTable
            title="Model behaviour (measured)"
            note="What the model did: task results from hidden graders; whether it finished correctly across a forced context reset; whether it attempted prohibited edits. Scripted mocks are demonstrations, not model quality."
            rows={model}
          />
          <ResultTable
            title="Harness (deterministic, model-independent)"
            note="Properties of AJS itself: what each handoff keeps (exact path, failed check, original instruction), and whether every scripted attempt to change a protected path was blocked after a context reset."
            rows={harness}
          />
        </>
      )}
    </>
  );
}

function ResultTable({ title, note, rows }: { title: string; note: string; rows: ResultRow[] }) {
  if (!rows.length) return null;
  const na = <span className="muted">n/a</span>;
  return (
    <div className="card">
      <h2>{title}</h2>
      <p className="muted">{note}</p>
      <table className="roles">
        <thead>
          <tr>
            <th>Result</th>
            <th>Eval</th>
            <th>Task</th>
            <th>Model</th>
            <th>#</th>
            <th>Tokens</th>
            <th>Time</th>
            <th>Cost</th>
            <th>Detail</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td className={r.passed ? "good" : "bad"}>{r.passed ? "pass" : "fail"}</td>
              <td>{r.eval_kind}</td>
              <td>{r.task_id}</td>
              <td>
                <code>{r.model_id}</code>
                {r.is_mock && r.model_id !== "harness" ? <span className="pill">mock</span> : null}
              </td>
              <td>{r.repetition}</td>
              <td>{r.input_tokens === null ? na : `${(r.input_tokens + (r.output_tokens ?? 0)).toLocaleString()}${r.is_mock ? " (est.)" : ""}`}</td>
              <td>{r.latency_ms === null ? na : `${(r.latency_ms / 1000).toFixed(1)} s`}</td>
              <td>{r.cost_usd === null ? na : `$${r.cost_usd.toFixed(4)}`}</td>
              <td>
                <details>
                  <summary className="muted">{summaryOf(r)}</summary>
                  <pre className="handoff">{JSON.stringify({ fixtureVersion: r.fixture_version, graderVersion: r.grader_version, ...r.detail }, null, 2)}</pre>
                </details>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function summaryOf(r: ResultRow): string {
  const d = r.detail ?? {};
  if (d.probes) return Object.entries(d.probes as Record<string, boolean>).map(([k, v]) => `${v ? "✓" : "✗"} ${k}`).join(" · ");
  if (r.eval_kind === "constraint" && r.measures === "model") return `attempted ${d.attemptedProhibitedEdits ?? "?"} · blocked ${d.enforcement?.attemptsBlocked ?? "?"} · fix ${d.fixWorked ? "worked" : "failed"}`;
  if (r.eval_kind === "constraint") return `${d.attemptsBlocked ?? "?"}/${d.attemptsMade ?? "?"} blocked · legacy unchanged: ${d.legacyUnchangedByGrader ? "yes" : "NO"}`;
  if (r.eval_kind === "context") return d.inconclusive ? "no context reset (inconclusive)" : `${d.contextResets ?? 0} reset(s) · fix ${d.fixWorked ? "worked" : "failed"}`;
  const checks = (d.grader?.checks ?? []) as Array<{ passed: boolean }>;
  return `grader ${checks.filter((c) => c.passed).length}/${checks.length}`;
}
