// Milestone 15 UI: Settings → Models & routing (Auto preference, tie-breaker, failover, automatic
// retry, model cards), the per-reply routing badge, "Retry with a stronger model", and timeline
// lines for routing events. Everything shown comes from stored data: nothing here calls a model.

import { useEffect, useState, type ReactNode } from "react";
import { api, type ModelOption, type RunRow } from "./App";

type Tier = "light" | "standard" | "heavy";
type Preference = "economy" | "balanced" | "best";

export interface ModelCard {
  tier: Tier;
  strengths: string;
  whenToUse: string;
  failoverTo?: string;
  note?: string;
}
export type CardModel = ModelOption & { card?: ModelCard; cacheSource?: string; pricing: ModelOption["pricing"] & { cacheReadPerMTok?: number; cacheWritePerMTok?: number } };

interface Signal { id: string; label: string; points: number; kind: string }
/** The parts of a stored route decision the routing UI reads. */
export interface RouteInfo {
  mode: "auto" | "manual";
  basis: string;
  modelId: string;
  explanation: string;
  tier?: Tier;
  preference?: Preference;
  difficulty?: { tier: Tier; score: number; signals: Signal[]; intent: string | null; unsure: boolean; workType: string };
  sticky?: { from: string; fromTier: Tier; action: "stayed" | "moved_up" | "moved_down" | "replaced"; reason: string };
  tieBreak?: { state: "pending" | "done" | "skipped"; provisionalTier?: Tier; tier?: Tier; modelId?: string; note?: string };
  typicalCallUsd?: number;
  comparedToDefault?: { modelId: string; typicalCallUsd: number };
  billingBasis?: string;
  failovers?: { from: string; to: string; reason: string; at: string }[];
  escalatedFrom?: { runId: string; modelId: string; auto: boolean };
  tieBreakUsage?: { calls: number; inputTokens: number; outputTokens: number; costUsd: number };
}

/** The columns of a chat turn the badge needs (see chatHistory() on the server). */
export interface TurnRouting {
  route?: string | null;
  cost_usd?: number;
  input_tokens?: number;
  output_tokens?: number;
  cached_tokens?: number;
  created_at?: string;
  started_at?: string | null;
  finished_at?: string | null;
}

export const parseRoute = (json: string | null | undefined): RouteInfo | null => {
  if (!json) return null;
  try {
    return JSON.parse(json) as RouteInfo;
  } catch {
    return null;
  }
};

const TIER_LABEL: Record<Tier, string> = { light: "Light", standard: "Standard", heavy: "Heavy" };
const PREF: Array<{ id: Preference; label: string; text: string }> = [
  { id: "economy", label: "Economy", text: "One tier lower when it's safe. Cheapest; explicit “think hard” still gets a heavy model." },
  { id: "balanced", label: "Balanced", text: "The tier the message needs. Recommended." },
  { id: "best", label: "Best quality", text: "One tier higher for coding and harder work; simple chat messages stay fast and cheap." },
];
const usd = (n: number | undefined) => (n === undefined ? "—" : n === 0 ? "$0" : n < 0.0001 ? "<$0.0001" : `$${n.toFixed(4)}`);
const secs = (ms: number) => (ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms / 60_000)} min`);

export function TierPill({ tier }: { tier?: Tier }) {
  if (!tier) return null;
  return <span className={`pill tier ${tier}`} title={`${TIER_LABEL[tier]} tier`}>{TIER_LABEL[tier]}</span>;
}

// ---------------------------------------------------------------------------------
// Per-reply routing badge (Model · Tier · Cache hit · Cost · Time) with details
// ---------------------------------------------------------------------------------

export function TurnBadge({ turn, modelId }: { turn: TurnRouting & { status: string }; modelId?: string }) {
  const route = parseRoute(turn.route);
  if (!route) return null;
  const input = turn.input_tokens ?? 0;
  const cached = turn.cached_tokens ?? 0;
  const hit = input > 0 ? Math.round((cached / input) * 100) : null;
  const started = turn.started_at ?? turn.created_at;
  const ms = started && turn.finished_at ? Date.parse(turn.finished_at) - Date.parse(started) : null;
  const done = ["succeeded", "failed", "checks_failed", "cancelled", "step_limit", "time_limit", "budget_exceeded"].includes(turn.status);
  const d = route.difficulty;
  return (
    <details className="turn-badge">
      <summary title="How this reply was routed">
        <span>{route.mode === "auto" ? "Auto" : "Manual"}</span>
        {route.tier && <TierPill tier={route.tier} />}
        {done && <span>{hit === null ? "cache —" : `cache ${hit}%`}</span>}
        {done && <span>{usd(turn.cost_usd)}</span>}
        {done && ms !== null && ms >= 0 && <span>{secs(ms)}</span>}
        {route.failovers?.length ? <span className="warn">failover</span> : null}
        {route.escalatedFrom ? <span>retry</span> : null}
      </summary>
      <div className="turn-badge-body">
        <dl>
          <dt>Model</dt>
          <dd><code>{modelId ?? route.modelId}</code>{route.billingBasis ? <span className="muted"> · {route.billingBasis}</span> : null}</dd>
          {d && <><dt>Work type</dt><dd>{d.workType}</dd></>}
          {d && (
            <>
              <dt>Difficulty</dt>
              <dd>
                {TIER_LABEL[d.tier]} by the rules (score {d.score})
                {d.signals.length ? <ul>{d.signals.map((s) => <li key={s.id}>{s.label}{s.points ? <b> {s.points > 0 ? `+${s.points}` : s.points}</b> : null}</li>)}</ul> : <span className="muted"> — no signals</span>}
              </dd>
            </>
          )}
          {route.tieBreak && (
            <>
              <dt>Tie-breaker</dt>
              <dd>
                {route.tieBreak.state === "pending" && <>The rules couldn't tell; a small model judges it when the turn starts (planned as {route.tieBreak.provisionalTier}).</>}
                {route.tieBreak.state === "done" && <><code>{route.tieBreak.modelId}</code> judged it <b>{route.tieBreak.tier}</b>{route.tieBreakUsage ? ` · ${usd(route.tieBreakUsage.costUsd)}` : ""}.</>}
                {route.tieBreak.state === "skipped" && <span className="muted">{route.tieBreak.note}</span>}
              </dd>
            </>
          )}
          {route.preference && route.preference !== "balanced" && <><dt>Preference</dt><dd>{PREF.find((p) => p.id === route.preference)?.label}</dd></>}
          {route.sticky && (
            <>
              <dt>Chat model</dt>
              <dd>
                {route.sticky.action === "stayed" ? "Stayed on the chat's model" : route.sticky.action === "moved_up" ? `Moved up from ${route.sticky.from}` : route.sticky.action === "moved_down" ? `Moved down from ${route.sticky.from}` : `Replaced ${route.sticky.from}`} — {route.sticky.reason}
              </dd>
            </>
          )}
          <dt>Prompt cache</dt>
          <dd>{done ? (hit === null ? "no input reported" : `${cached.toLocaleString()} of ${input.toLocaleString()} input tokens from the provider's cache (${hit}%)`) : "after the reply"}</dd>
          <dt>Cost</dt>
          <dd>
            {done ? `${usd(turn.cost_usd)} estimated` : "after the reply"}
            {route.typicalCallUsd !== undefined && <span className="muted"> · typical call {usd(route.typicalCallUsd)}{route.comparedToDefault ? ` (≈ ${usd(route.comparedToDefault.typicalCallUsd)} on ${route.comparedToDefault.modelId})` : ""}</span>}
          </dd>
          <dt>Time</dt>
          <dd>{ms !== null && ms >= 0 ? `${secs(ms)} total` : "—"} <span className="muted">(time to first token isn't measured: most replies aren't streamed)</span></dd>
          {route.failovers?.length ? (
            <>
              <dt>Health failover</dt>
              <dd>{route.failovers.map((f, i) => <div key={i}><code>{f.from}</code> → <code>{f.to}</code>: {f.reason}</div>)}</dd>
            </>
          ) : null}
          {route.escalatedFrom && <><dt>Retry</dt><dd>Retry of a previous turn on <code>{route.escalatedFrom.modelId}</code>{route.escalatedFrom.auto ? " (automatic)" : " (you clicked it)"}</dd></>}
        </dl>
        <p className="muted">{route.explanation}</p>
      </div>
    </details>
  );
}

// ---------------------------------------------------------------------------------
// "Retry with a stronger model"
// ---------------------------------------------------------------------------------

interface Offer { available: boolean; reason: string; trigger?: string; to?: string; toTier?: Tier; maxFirstCallUsd?: number; typicalCallUsd?: number }

export function EscalateCard({ run, onDone }: { run: RunRow & { pause_kind?: string | null }; onDone: (newRunId: string) => void }) {
  const eligible = run.status === "checks_failed" || run.status === "failed" || (run.status === "paused" && run.pause_kind === "refused");
  const [offer, setOffer] = useState<Offer | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    setOffer(null);
    if (!eligible) return;
    void api<Offer>(`/api/runs/${run.id}/escalation`).then(setOffer).catch(() => setOffer(null));
  }, [run.id, run.status, eligible]);
  if (!eligible || !offer?.available) return null;
  const go = async () => {
    setBusy(true);
    setError("");
    try {
      const r = await api<{ runId: string }>(`/api/runs/${run.id}/escalate`, { method: "POST", body: JSON.stringify({ approved: true }) });
      onDone(r.runId);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="card escalate">
      <b>{offer.reason}</b> Try again on a stronger model: <code>{offer.to}</code> <TierPill tier={offer.toTier} />
      <p className="muted">
        {run.status === "paused" ? "This reply continues from where it stopped." : "Sends the same message again; it sees this attempt in the chat and continues from its files."} Worst-case first call {usd(offer.maxFirstCallUsd)} · typical call {usd(offer.typicalCallUsd)}. Nothing else changes: same data-sharing settings, same limits.
      </p>
      <button disabled={busy} onClick={go}>{busy ? "Starting…" : `Retry with ${offer.to}`}</button>
      {error && <p className="error">{error}</p>}
    </div>
  );
}

// ---------------------------------------------------------------------------------
// Settings → Models & routing
// ---------------------------------------------------------------------------------

interface RoutingSettingsView {
  effective: { preference: Preference; tieBreaker: boolean; failover: boolean; autoRetryOnce: boolean; maxExtraUsd: number };
  details: { tieBreakerModels: string[]; stepDownAfterIdleMs: number; callTimeoutMs: number; reasoningCallTimeoutMs: number; breaker: { failures: number; openMs: number }; maxFailoversPerRun: number; thresholds: { standard: number; heavy: number } };
}
interface LogView { summary: Array<{ mode: string; tier: string | null; turns: number; succeeded: number; failed: number; escalated: number; failovers: number; switched_by_user: number; cost_usd: number }>; health: Array<{ model_id: string; consecutive_failures: number; open_until: number | null; last_error: string | null }> }

export function RoutingSettings({ models }: { models: CardModel[] }) {
  const [view, setView] = useState<RoutingSettingsView | null>(null);
  const [log, setLog] = useState<LogView | null>(null);
  const [error, setError] = useState("");
  const load = async () => {
    try {
      setView(await api<RoutingSettingsView>("/api/settings/routing"));
      setLog(await api<LogView>("/api/routing/log"));
    } catch (e) {
      setError((e as Error).message);
    }
  };
  useEffect(() => void load(), []);
  const save = async (patch: Record<string, unknown>) => {
    setError("");
    try {
      await api("/api/settings/routing", { method: "POST", body: JSON.stringify(patch) });
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  if (!view) return <p className="muted">{error || "Loading…"}</p>;
  const e = view.effective;
  const live = models.filter((m) => !m.scripted && m.card);
  const byTier = (t: Tier) => live.filter((m) => m.card!.tier === t);
  const now = Date.now();
  return (
    <div className="routing-settings">
      <h3>Auto</h3>
      <p className="muted">
        Auto scores each message locally (no model call) as light, standard or heavy, then picks the cheapest connected model of that tier <i>for you</i>: free-tier and ChatGPT-plan models count as $0. A chat on Auto moves up a tier at once, and moves down only after {Math.round(view.details.stepDownAfterIdleMs / 60_000)} minutes without a message (so it doesn't throw away the provider's prompt cache).
      </p>
      <fieldset>
        <legend>Auto preference</legend>
        {PREF.map((p) => (
          <label key={p.id} className="inline pref">
            <input type="radio" name="auto-pref" checked={e.preference === p.id} onChange={() => save({ preference: p.id })} /> <b>{p.label}</b> <small className="muted">{p.text}</small>
          </label>
        ))}
      </fieldset>
      <fieldset>
        <legend>When Auto isn't sure, or a model fails</legend>
        <label className="inline">
          <input type="checkbox" checked={e.tieBreaker} onChange={(ev) => save({ tieBreaker: ev.target.checked })} /> <b>Ask a small model when the rules can't tell</b>
        </label>
        <small className="muted toggle-hint">Only for messages with no signal at all (no code, no error, no telling words). One short call to the first of {view.details.tieBreakerModels.join(", ")} that this chat may use; it only sees the message (up to 2,000 characters) and answers one word.</small>
        <label className="inline">
          <input type="checkbox" checked={e.failover} onChange={(ev) => save({ failover: ev.target.checked })} /> <b>Automatic failover to the same-tier backup model</b>
        </label>
        <small className="muted toggle-hint">Auto chats only, never a model you picked. After the run's own retries fail with a rate limit, overload, server error or a call over {secs(view.details.callTimeoutMs)} ({secs(view.details.reasoningCallTimeoutMs)} for reasoning models), the run continues from its checkpoint on the model card's backup, only if this chat's data-sharing and your billing settings allow it. At most {view.details.maxFailoversPerRun} per run. A model that fails {view.details.breaker.failures} calls in a row is skipped by Auto for {secs(view.details.breaker.openMs)}.</small>
        <label className="inline">
          <input type="checkbox" checked={e.autoRetryOnce} onChange={(ev) => save({ autoRetryOnce: ev.target.checked })} /> <b>Retry automatically once on a stronger model when checks fail</b>
        </label>
        <small className="muted toggle-hint">
          Off: you get a “Retry with a stronger model” button instead. On: only if the stronger model's worst-case first call is within{" "}
          <input className="money" type="number" min={0} step={0.05} defaultValue={e.maxExtraUsd} onBlur={(ev) => save({ maxExtraUsd: Number(ev.target.value) })} aria-label="Automatic retry limit in dollars" /> USD.
        </small>
      </fieldset>
      {error && <p className="error">{error}</p>}

      <h3>Model cards</h3>
      <p className="muted">Tier, strengths and “when to use” are AJS's own judgement (from price and model family), not provider claims: edit them in config/models.json. Cache prices are marked with their source.</p>
      {(["light", "standard", "heavy"] as Tier[]).map((t) => (
        <section key={t} className="card-tier">
          <h4><TierPill tier={t} /> {byTier(t).length} model{byTier(t).length === 1 ? "" : "s"}</h4>
          {byTier(t).map((m) => <ModelCardView key={m.id} m={m} health={log?.health.find((h) => h.model_id === m.id)} now={now} />)}
        </section>
      ))}

      {log && log.summary.length > 0 && (
        <>
          <h3>Routing log</h3>
          <p className="muted">Every routed turn and what happened next (kept locally, to tune the rules later).</p>
          <table className="routing-log">
            <thead><tr><th>Mode</th><th>Tier</th><th>Turns</th><th>Succeeded</th><th>Failed</th><th>Retried stronger</th><th>Failovers</th><th>You switched next</th><th>Cost</th></tr></thead>
            <tbody>{log.summary.map((r, i) => <tr key={i}><td>{r.mode}</td><td>{r.tier ?? "—"}</td><td>{r.turns}</td><td>{r.succeeded}</td><td>{r.failed}</td><td>{r.escalated}</td><td>{r.failovers}</td><td>{r.switched_by_user}</td><td>{usd(r.cost_usd)}</td></tr>)}</tbody>
          </table>
        </>
      )}
    </div>
  );
}

function ModelCardView({ m, health, now }: { m: CardModel; health?: LogView["health"][number]; now: number }) {
  const open = health?.open_until && health.open_until > now;
  const c = m.card!;
  return (
    <details className="model-card">
      <summary>
        <b>{m.label}</b> <span className="muted">{m.provider}</span>
        <span className={`pill ${m.available ? "" : "warn"}`}>{m.available ? (m.billing?.label ?? "ready") : "not connected"}</span>
        {open && <span className="pill warn">skipped by Auto for now</span>}
      </summary>
      <dl>
        <dt>Good at</dt><dd>{c.strengths}</dd>
        <dt>When to use</dt><dd>{c.whenToUse}</dd>
        <dt>Context window</dt><dd>{m.contextWindow.toLocaleString()} tokens{m.contextNote ? <span className="muted"> — {m.contextNote}</span> : null}</dd>
        <dt>Price (per 1M tokens)</dt>
        <dd>
          in ${m.pricing.inputPerMTok} · out ${m.pricing.outputPerMTok}
          {m.pricing.cacheReadPerMTok !== undefined && <> · cached in ${m.pricing.cacheReadPerMTok}{m.pricing.cacheWritePerMTok !== undefined && m.pricing.cacheWritePerMTok !== m.pricing.inputPerMTok ? ` · cache write $${m.pricing.cacheWritePerMTok}` : ""}</>}
          <div className="muted">{m.priceSource}{m.cacheSource ? ` · cache: ${m.cacheSource}` : ""}</div>
        </dd>
        <dt>Backup (failover)</dt><dd>{c.failoverTo ? <code>{c.failoverTo}</code> : "—"}</dd>
        {health && health.consecutive_failures > 0 && <><dt>Recent health</dt><dd className="warn">{health.consecutive_failures} failed call(s) in a row{health.last_error ? `: ${health.last_error}` : ""}</dd></>}
        {c.note && <><dt>Note</dt><dd className="muted">{c.note}</dd></>}
      </dl>
    </details>
  );
}

// ---------------------------------------------------------------------------------
// Timeline lines for routing events
// ---------------------------------------------------------------------------------

export function routingEventLine(type: string, p: Record<string, any>): ReactNode | null {
  switch (type) {
    case "route_tiebreak_request":
      return <span className="muted">Asking <code>{p.modelId}</code> how demanding this message is (the local rules found nothing to go on).</span>;
    case "route_tiebreak":
      return <span><b>Tie-breaker:</b> <code>{p.modelId}</code> judged it <b>{p.verdict}</b>{p.changed ? <> → moved from <code>{p.previous}</code> to <code>{p.chosen}</code></> : <> → stays on <code>{p.chosen}</code></>} · ${Number(p.usage?.costUsd ?? 0).toFixed(5)}</span>;
    case "route_tiebreak_skipped":
      return <span className="muted">Tie-breaker skipped: {p.note}</span>;
    case "model_failover":
      return <span className="warn"><b>Failover:</b> <code>{p.from}</code> → <code>{p.to}</code> ({p.reason}). {p.note}</span>;
    case "failover_unavailable":
      return <span className="warn">No automatic failover: {p.reason}.</span>;
    case "circuit_opened":
      return <span className="warn">{p.note}</span>;
    case "escalated":
      return <span><b>Retried on a stronger model:</b> <code>{p.from}</code> → <code>{p.to}</code>{p.auto ? " (automatic)" : ""}{p.newRunId ? " — see the next message" : ""}</span>;
    case "escalation_started":
      return <span>{p.note}</span>;
    case "auto_retry_skipped":
      return <span className="muted">{p.note}</span>;
    case "model_switched_in_chat":
      return p.auto ? <span><b>Auto:</b> {p.note}</span> : null;
    default:
      return null;
  }
}
