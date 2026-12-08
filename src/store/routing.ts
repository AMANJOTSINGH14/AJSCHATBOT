// Milestone 15 storage: Auto routing preferences (per install), model health for the
// circuit breaker, and the routing outcome log (decision → what happened). Local only.

import type { RouteDecision, RoutingPrefs } from "../core/router";
import { PREFERENCES } from "../core/router";
import type { Db } from "./db";

// ---- preferences (Settings → Models & routing) -----------------------------------

const PREFS_KEY = "routing_prefs";

export function getRoutingPrefs(db: Db): RoutingPrefs {
  const row = db.prepare(`SELECT value FROM app_settings WHERE key=?`).get(PREFS_KEY) as { value: string } | undefined;
  if (!row) return {};
  try {
    return JSON.parse(row.value) as RoutingPrefs;
  } catch {
    return {};
  }
}

/** Validates and merges a partial update; returns the stored preferences. */
export function setRoutingPrefs(db: Db, patch: Record<string, unknown>): RoutingPrefs {
  const next: RoutingPrefs = { ...getRoutingPrefs(db) };
  if (patch.preference !== undefined) {
    if (!PREFERENCES.includes(patch.preference as never)) throw new Error(`Auto preference must be one of: ${PREFERENCES.join(", ")}.`);
    next.preference = patch.preference as RoutingPrefs["preference"];
  }
  for (const k of ["tieBreaker", "failover", "autoRetryOnce"] as const) {
    if (patch[k] !== undefined) {
      if (typeof patch[k] !== "boolean") throw new Error(`${k} must be true or false.`);
      next[k] = patch[k] as boolean;
    }
  }
  if (patch.maxExtraUsd !== undefined) {
    const n = Number(patch.maxExtraUsd);
    if (!Number.isFinite(n) || n < 0 || n > 100) throw new Error("The automatic retry limit must be between $0 and $100.");
    next.maxExtraUsd = n;
  }
  db.prepare(`INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(PREFS_KEY, JSON.stringify(next));
  return next;
}

// ---- model health (circuit breaker) -------------------------------------------------

export interface HealthRow {
  model_id: string;
  consecutive_failures: number;
  open_until: number | null;
  last_error: string | null;
  last_failure_at: string | null;
  last_success_at: string | null;
}

/** A failed call (rate limit, overload, server error, timeout). Opens the breaker after `failures` in a row. */
export function recordCallFailure(db: Db, modelId: string, error: string, breaker: { failures: number; openMs: number }, now = Date.now()): HealthRow {
  return db.transaction(() => {
    db.prepare(
      `INSERT INTO model_health (model_id, consecutive_failures, last_error, last_failure_at) VALUES (?, 1, ?, ?)
       ON CONFLICT(model_id) DO UPDATE SET consecutive_failures = consecutive_failures + 1, last_error = excluded.last_error, last_failure_at = excluded.last_failure_at`,
    ).run(modelId, error.slice(0, 300), new Date(now).toISOString());
    const row = db.prepare(`SELECT * FROM model_health WHERE model_id=?`).get(modelId) as HealthRow;
    if (row.consecutive_failures >= breaker.failures) {
      db.prepare(`UPDATE model_health SET open_until=? WHERE model_id=?`).run(now + breaker.openMs, modelId);
      row.open_until = now + breaker.openMs;
    }
    return row;
  }).immediate();
}

export function recordCallSuccess(db: Db, modelId: string, now = Date.now()): void {
  db.prepare(
    `INSERT INTO model_health (model_id, consecutive_failures, last_success_at) VALUES (?, 0, ?)
     ON CONFLICT(model_id) DO UPDATE SET consecutive_failures = 0, open_until = NULL, last_success_at = excluded.last_success_at`,
  ).run(modelId, new Date(now).toISOString());
}

/** For the router: is this model's breaker open right now, and why. */
export function healthCheck(db: Db, now = Date.now()): (modelId: string) => { open: boolean; reason: string } | undefined {
  const rows = db.prepare(`SELECT * FROM model_health WHERE open_until IS NOT NULL AND open_until > ?`).all(now) as HealthRow[];
  const open = new Map(rows.map((r) => [r.model_id, r]));
  return (modelId) => {
    const r = open.get(modelId);
    if (!r) return undefined;
    const secs = Math.max(1, Math.ceil((r.open_until! - now) / 1000));
    return { open: true, reason: `temporarily skipped: ${r.consecutive_failures} failed calls in a row (${r.last_error ?? "error"}); tried again in ${secs} s` };
  };
}

export function listHealth(db: Db): HealthRow[] {
  return db.prepare(`SELECT * FROM model_health ORDER BY model_id`).all() as HealthRow[];
}

// ---- routing outcome log ------------------------------------------------------------

export function recordRouteDecision(db: Db, runId: string, chatRoot: string | null, d: RouteDecision): void {
  db.prepare(
    `INSERT INTO route_outcomes (run_id, chat_root, mode, basis, tier, score, work_type, signals, preference, model_id, tie_break, sticky, created_at)
     VALUES (@run_id, @chat_root, @mode, @basis, @tier, @score, @work_type, @signals, @preference, @model_id, @tie_break, @sticky, @created_at)
     ON CONFLICT(run_id) DO UPDATE SET basis=excluded.basis, tier=excluded.tier, score=excluded.score, work_type=excluded.work_type, signals=excluded.signals,
       preference=excluded.preference, model_id=excluded.model_id, tie_break=excluded.tie_break, sticky=excluded.sticky`,
  ).run({
    run_id: runId,
    chat_root: chatRoot,
    mode: d.mode,
    basis: d.basis,
    tier: d.tier ?? null,
    score: d.difficulty?.score ?? null,
    work_type: d.difficulty?.workType ?? d.classification?.label ?? null,
    signals: d.difficulty ? JSON.stringify(d.difficulty.signals) : null,
    preference: d.preference ?? null,
    model_id: d.modelId,
    tie_break: d.tieBreak ? JSON.stringify(d.tieBreak) : null,
    sticky: d.sticky ? JSON.stringify(d.sticky) : null,
    created_at: new Date().toISOString(),
  });
}

export function updateRouteOutcome(db: Db, runId: string, patch: Partial<{ status: string; verdict: string | null; cost_usd: number; cached_tokens: number; escalated_to: string; failover_to: string; model_id: string; finished_at: string; user_switched_next: number }>): void {
  const keys = Object.keys(patch);
  if (!keys.length) return;
  db.prepare(`UPDATE route_outcomes SET ${keys.map((k) => `${k}=@${k}`).join(", ")} WHERE run_id=@run_id`).run({ ...patch, run_id: runId });
}

export function routeLog(db: Db, limit = 200) {
  const rows = db.prepare(`SELECT * FROM route_outcomes ORDER BY created_at DESC LIMIT ?`).all(limit) as Record<string, unknown>[];
  const summary = db.prepare(
    `SELECT mode, tier, COUNT(*) AS turns,
            SUM(CASE WHEN status='succeeded' THEN 1 ELSE 0 END) AS succeeded,
            SUM(CASE WHEN status IN ('failed','checks_failed') THEN 1 ELSE 0 END) AS failed,
            SUM(CASE WHEN escalated_to IS NOT NULL THEN 1 ELSE 0 END) AS escalated,
            SUM(CASE WHEN failover_to IS NOT NULL THEN 1 ELSE 0 END) AS failovers,
            SUM(user_switched_next) AS switched_by_user,
            ROUND(SUM(COALESCE(cost_usd,0)), 6) AS cost_usd
     FROM route_outcomes GROUP BY mode, tier ORDER BY mode, tier`,
  ).all();
  return { rows, summary };
}

/** Cached input tokens of a turn: summed from its model_response events (every role, every call). */
export function cachedTokensOf(db: Db, runId: string): number {
  const rows = db.prepare(`SELECT payload FROM events WHERE run_id=? AND type='model_response'`).all(runId) as { payload: string }[];
  let n = 0;
  for (const r of rows) {
    try {
      const u = JSON.parse(r.payload).usage ?? {};
      n += (u.cacheReadTokens ?? 0) + (u.cachedTokens ?? 0);
    } catch {
      /* ignore malformed */
    }
  }
  return n;
}
