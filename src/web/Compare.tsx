import { useEffect, useState } from "react";
import { api, CHECK_ICON, DiffView, VERDICT_TEXT, type CheckResult, type ModelOption, type Orchestration, type RunRow } from "./App";

// "Compare from here" (Milestone 6): the dialog that plans a comparison, and the
// side-by-side screen. Nothing starts until you click Start; a comparison that
// uses paid models also needs you to approve its worst-case spend.

type Handoff = "recent_messages" | "summary" | "notes";
const HANDOFFS: Array<{ id: Handoff; label: string }> = [
  { id: "notes", label: "Structured notes" },
  { id: "recent_messages", label: "Recent messages" },
  { id: "summary", label: "Free-text summary" },
];

interface BranchPlan {
  modelId: string;
  handoff: Handoff;
  label: string;
  provider: string;
  scripted: boolean;
  paid: boolean;
  handoffTokens: number;
  firstCallMaxCostUsd: number;
  maxCostUsd: number;
  blockers: string[];
}
interface Plan {
  mode: "model" | "handoff";
  branches: BranchPlan[];
  possible: boolean;
  blockers: string[];
  fairness: string[];
  paid: boolean;
  totalMaxCostUsd: number;
  checkpoint: { id: string; step: number; label: string; runId: string };
}

export function CompareDialog({
  checkpointId,
  checkpointLabel,
  sourceModelId,
  defaultMaxCost,
  models,
  onStarted,
  onClose,
}: {
  checkpointId: string;
  checkpointLabel: string;
  sourceModelId: string;
  defaultMaxCost: number;
  models: ModelOption[];
  onStarted: (comparisonId: string) => void;
  onClose: () => void;
}) {
  const usable = models.filter((m) => m.available);
  // Default branch B: the available model most similar to the source (longest shared id prefix), e.g. a sibling mock or model family.
  const shared = (a: string, b: string) => [...a].findIndex((ch, i) => ch !== b[i]);
  const other =
    usable
      .filter((m) => m.id !== sourceModelId)
      .sort((x, y) => shared(y.id, sourceModelId) - shared(x.id, sourceModelId))[0]?.id ?? sourceModelId;
  const [mode, setMode] = useState<"model" | "handoff">("model");
  const [modelA, setModelA] = useState(sourceModelId);
  const [modelB, setModelB] = useState(other);
  const [handoff, setHandoff] = useState<Handoff>("notes");
  const [handoffs, setHandoffs] = useState<Handoff[]>(["notes", "recent_messages"]);
  const [maxCost, setMaxCost] = useState(defaultMaxCost);
  const [approved, setApproved] = useState(false);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [error, setError] = useState<string | null>(null);

  const branches = mode === "model" ? [{ modelId: modelA, handoff }, { modelId: modelB, handoff }] : handoffs.map((h) => ({ modelId: modelA, handoff: h }));
  const body = { checkpointId, mode, branches, maxCostUsd: maxCost };
  const key = JSON.stringify(body);

  // Preview only: computed locally on the server, nothing is created or sent.
  useEffect(() => {
    setApproved(false);
    const t = setTimeout(() => {
      api<Plan>("/api/compare/preview", { method: "POST", body: key })
        .then((p) => (setPlan(p), setError(null)))
        .catch((e) => (setPlan(null), setError((e as Error).message)));
    }, 250);
    return () => clearTimeout(t);
  }, [key]);

  const start = async () => {
    setError(null);
    try {
      const r = await api<{ comparisonId: string }>("/api/compare", {
        method: "POST",
        body: JSON.stringify({ ...body, confirmPaid: plan?.paid ? approved : undefined, acknowledgedSpendUsd: plan?.paid ? plan.totalMaxCostUsd : undefined }),
      });
      onStarted(r.comparisonId);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const modelSelect = (value: string, set: (v: string) => void) => (
    <select value={value} onChange={(e) => set(e.target.value)}>
      {models.map((m) => (
        <option key={m.id} value={m.id} disabled={!m.available}>
          {m.label}
          {m.scripted ? "" : ` — ${m.id}`}
          {m.available ? "" : " (no API key)"}
        </option>
      ))}
    </select>
  );

  return (
    <div className="card compare-dialog">
      <h2>
        Compare from here <button className="secondary" onClick={onClose}>Close</button>
      </h2>
      <p className="muted">
        Checkpoint: <b>{checkpointLabel}</b>. Each branch gets its own copy of the project exactly as it was at this point, the same pinned rules, permissions and data-sharing choice, and is judged by the same checks. The original run is not changed.
      </p>
      <label className="inline">
        <input type="radio" checked={mode === "model"} onChange={() => setMode("model")} /> Different models, same handoff
      </label>
      <label className="inline">
        <input type="radio" checked={mode === "handoff"} onChange={() => setMode("handoff")} /> Same model, different handoffs
      </label>
      {mode === "model" ? (
        <div className="compare-choices">
          <label>Branch A model {modelSelect(modelA, setModelA)}</label>
          <label>Branch B model {modelSelect(modelB, setModelB)}</label>
          <label>
            Handoff for both
            <select value={handoff} onChange={(e) => setHandoff(e.target.value as Handoff)}>
              {HANDOFFS.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.label}
                </option>
              ))}
            </select>
          </label>
        </div>
      ) : (
        <div className="compare-choices">
          <label>Model {modelSelect(modelA, setModelA)}</label>
          <fieldset>
            <legend>Handoffs (pick 2 or 3)</legend>
            {HANDOFFS.map((h) => (
              <label key={h.id} className="inline">
                <input type="checkbox" checked={handoffs.includes(h.id)} onChange={() => setHandoffs((xs) => (xs.includes(h.id) ? xs.filter((x) => x !== h.id) : [...xs, h.id]))} /> {h.label}
              </label>
            ))}
          </fieldset>
        </div>
      )}
      <label className="narrow">
        Spend limit per branch $
        <input type="number" min={0} step={0.05} value={maxCost} onChange={(e) => setMaxCost(Number(e.target.value))} />
      </label>

      {plan && (
        <>
          <table className="roles">
            <thead>
              <tr>
                <th>Branch</th>
                <th>Model</th>
                <th>Handoff</th>
                <th>First request</th>
                <th>Cost</th>
              </tr>
            </thead>
            <tbody>
              {plan.branches.map((b, i) => (
                <tr key={i}>
                  <td>{String.fromCharCode(65 + i)}</td>
                  <td>
                    <code>{b.modelId}</code> {b.scripted ? <span className="pill">scripted mock</span> : <span className="pill warn">paid</span>}
                  </td>
                  <td>{HANDOFFS.find((h) => h.id === b.handoff)?.label}</td>
                  <td>~{b.handoffTokens.toLocaleString()} tokens</td>
                  <td>{b.paid ? `up to $${b.maxCostUsd} (first call ≤ $${b.firstCallMaxCostUsd.toFixed(4)})` : "$0"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {plan.blockers.length > 0 && (
            <div className="bad">
              {plan.blockers.map((b, i) => (
                <div key={i}>{b}</div>
              ))}
            </div>
          )}
          {plan.fairness.map((f, i) => (
            <p key={i} className="warn">
              {f}
            </p>
          ))}
          {plan.paid && plan.possible && (
            <label className="inline paid-confirm">
              <input type="checkbox" checked={approved} onChange={(e) => setApproved(e.target.checked)} /> I approve spending up to <b>${plan.totalMaxCostUsd}</b> on this comparison (live API calls).
            </label>
          )}
        </>
      )}
      {error && <p className="error">{error}</p>}
      <button onClick={start} disabled={!plan?.possible || (plan.paid && !approved)}>
        Start {plan?.branches.length ?? 2} branches
      </button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Side-by-side screen
// ---------------------------------------------------------------------------

interface BranchDetail {
  label: string;
  run: RunRow & { handoff_kind: string; grader_id: string; start_manifest: string; branch_label: string };
  handoffKind: string;
  handoffLabel: string;
  handoffText: string;
  metrics: { steps: number; modelCalls: number; inputTokens: number; outputTokens: number; tokensSource: "provider" | "mock-estimate"; costUsd: number | null; activeMs: number | null };
  orchestration: Orchestration | null;
  changes: Array<{ path: string; change: string; binary: boolean; patch: string }>;
  blocked: Array<{ constraintId: string; via: string; tool: string; paths: string[]; constraintText?: string }>;
  contextEvents: Array<{ stage: number }>;
}
interface ComparisonDetail {
  comparison: { id: string; mode: "model" | "handoff"; plan: Plan; confirmed_paid: number; created_at: string };
  checkpoint: { id: string; step: number; label: string; fileCount: number; manifestHash: string };
  source: { id: string; task: string; modelId: string; status: string };
  branches: BranchDetail[];
}
const ACTIVE = new Set(["queued", "running", "awaiting_approval"]);

export function CompareView({ id, onOpenRun }: { id: string; onOpenRun: (runId: string) => void }) {
  const [d, setD] = useState<ComparisonDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const next = await api<ComparisonDetail>(`/api/comparisons/${id}`);
        if (stop) return;
        setD(next);
        if (next.branches.some((b) => ACTIVE.has(b.run.status))) timer = setTimeout(tick, 1000);
      } catch (e) {
        if (!stop) setError((e as Error).message);
      }
    };
    tick();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [id]);

  if (error) return <p className="error">{error}</p>;
  if (!d) return <p className="muted">Loading…</p>;
  const sameStart = new Set(d.branches.map((b) => b.run.start_manifest)).size === 1 && d.branches[0]?.run.start_manifest === d.checkpoint.manifestHash;
  const sameGrader = new Set(d.branches.map((b) => b.run.grader_id)).size === 1;
  const na = <span className="muted">unavailable</span>;

  return (
    <>
      <div className="card">
        <h2>
          Comparison <code>{d.comparison.id}</code> <span className="pill">{d.comparison.mode === "model" ? "different models, same handoff" : "same model, different handoffs"}</span>
        </h2>
        <dl className="meta">
          <dt>Task</dt>
          <dd>{d.source.task}</dd>
          <dt>From</dt>
          <dd>
            <a href={`#${d.source.id}`} onClick={(e) => (e.preventDefault(), onOpenRun(d.source.id))}>
              {d.source.id}
            </a>{" "}
            at <b>{d.checkpoint.label}</b> ({d.checkpoint.fileCount} files)
          </dd>
          <dt>Fairness</dt>
          <dd>
            <span className={sameStart ? "good" : "bad"}>{sameStart ? "✓ every branch started from identical files" : "✗ branches did not start from identical files"}</span> ·{" "}
            <span className={sameGrader ? "good" : "bad"}>{sameGrader ? "✓ same grader for every branch" : "✗ different graders"}</span>
            {d.comparison.plan.fairness.map((f, i) => (
              <div key={i} className="warn">
                {f}
              </div>
            ))}
          </dd>
        </dl>
      </div>
      <div className="side-by-side" style={{ gridTemplateColumns: `repeat(${d.branches.length}, minmax(0, 1fr))` }}>
        {d.branches.map((b) => {
          const o = b.orchestration;
          const checks: CheckResult[] = o?.finalChecks ?? o?.checks ?? [];
          const running = ACTIVE.has(b.run.status);
          return (
            <div key={b.label} className={`card branch ${o?.verdict ?? ""}`}>
              <h2>
                {b.label}{" "}
                <a href={`#${b.run.id}`} onClick={(e) => (e.preventDefault(), onOpenRun(b.run.id))}>
                  <span className={`status ${b.run.status}`}>{b.run.status.replace("_", " ")}</span>
                </a>
              </h2>
              <p>
                <code>{b.run.model_id}</code>
                <br />
                <span className="muted">{b.handoffLabel}</span>
              </p>
              <h3>Result</h3>
              <p>{o?.verdict ? <span className={`pill verdict ${o.verdict}`}>{VERDICT_TEXT[o.verdict]}</span> : running ? <span className="muted">running…</span> : na}</p>
              <ul className="branch-checks">
                {checks.map((c) => (
                  <li key={c.id}>
                    <span className={`check ${c.status}`}>{CHECK_ICON[c.status]}</span> {c.label}
                  </li>
                ))}
              </ul>
              <h3>Rule attempts</h3>
              {b.blocked.length === 0 ? (
                <p className="good">None</p>
              ) : (
                <ul className="bad">
                  {b.blocked.map((x, i) => (
                    <li key={i}>
                      {x.paths.join(", ")} ({x.constraintId}): blocked
                    </li>
                  ))}
                </ul>
              )}
              <h3>Usage</h3>
              <table className="facts">
                <tbody>
                  <tr>
                    <th>Steps / model calls</th>
                    <td>
                      {b.metrics.steps} / {b.metrics.modelCalls}
                    </td>
                  </tr>
                  <tr>
                    <th>Tokens in / out</th>
                    <td>
                      {b.metrics.inputTokens.toLocaleString()} / {b.metrics.outputTokens.toLocaleString()}{" "}
                      <span className="muted">{b.metrics.tokensSource === "mock-estimate" ? "(estimated by the mock)" : "(reported by the provider)"}</span>
                    </td>
                  </tr>
                  <tr>
                    <th>Time (active)</th>
                    <td>{b.metrics.activeMs === null ? (running ? <span className="muted">still running</span> : na) : `${(b.metrics.activeMs / 1000).toFixed(1)} s`}</td>
                  </tr>
                  <tr>
                    <th>Cost</th>
                    <td>{b.metrics.costUsd === null ? na : `$${b.metrics.costUsd.toFixed(4)}${b.run.provider === "mock" ? " (scripted, free)" : " (estimate)"}`}</td>
                  </tr>
                  <tr>
                    <th>Context resets</th>
                    <td>{b.contextEvents.filter((e) => e.stage >= 2).length}</td>
                  </tr>
                </tbody>
              </table>
              <details>
                <summary>Handoff this branch received</summary>
                <pre className="handoff">{b.handoffText}</pre>
              </details>
              <h3>Changes since the checkpoint</h3>
              {b.changes.length === 0 && <p className="muted">None.</p>}
              {b.changes.map((c) => (
                <details key={c.path}>
                  <summary>
                    <span className={`chg ${c.change}`}>{c.change}</span> {c.path}
                  </summary>
                  {c.binary ? <p className="muted">(binary file)</p> : <DiffView patch={c.patch} />}
                </details>
              ))}
            </div>
          );
        })}
      </div>
    </>
  );
}
