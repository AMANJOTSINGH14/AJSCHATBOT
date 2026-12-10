import type { RunOutcome } from "../core/harness";
import { indexTurn } from "./memory";
import type { MutationIntent, RunJournal, RunState, ToolRecord } from "../core/journal";
import type { ToolCall, ToolResult } from "../core/types";
import { appendEvent, TERMINAL_STATUSES, type Db, type RunRow } from "./db";
import { cachedTokensOf, updateRouteOutcome } from "./routing";

// The SQLite-backed job queue, approval queue, and durable run journal.

export const HEARTBEAT_MS = 1000;
/** A running job whose worker has not heartbeated for this long is considered orphaned. */
export const STALE_AFTER_MS = 10_000;

// ---------- Workers ----------------------------------------------------------

/** `editorRuns: false`: this worker never takes a VS Code chat's run (the hosted service's worker). */
export function registerWorker(db: Db, workerId: string, pid: number, opts: { editorRuns?: boolean } = {}): void {
  db.prepare(
    `INSERT INTO workers (id, pid, started_at, heartbeat_at, stopped, editor_runs) VALUES (?, ?, ?, ?, 0, ?)
     ON CONFLICT(id) DO UPDATE SET pid=excluded.pid, heartbeat_at=excluded.heartbeat_at, stopped=0, editor_runs=excluded.editor_runs`,
  ).run(workerId, pid, new Date().toISOString(), Date.now(), opts.editorRuns === false ? 0 : 1);
}

export function workerHeartbeat(db: Db, workerId: string, runIds: string[]): void {
  const now = Date.now();
  db.transaction(() => {
    db.prepare(`UPDATE workers SET heartbeat_at = ? WHERE id = ?`).run(now, workerId);
    const stmt = db.prepare(`UPDATE runs SET heartbeat_at = ? WHERE id = ? AND worker_id = ?`);
    for (const id of runIds) stmt.run(now, id, workerId);
  })();
}

export function markWorkerStopped(db: Db, workerId: string): void {
  db.prepare(`UPDATE workers SET stopped = 1 WHERE id = ?`).run(workerId);
}

export interface WorkerInfo {
  online: boolean;
  id?: string;
  pid?: number;
  lastHeartbeatMsAgo?: number;
}

/** `editorRuns: true`: only a worker that runs VS Code chats counts (this computer's own Runback). */
export function workerStatus(db: Db, opts: { editorRuns?: boolean } = {}): WorkerInfo {
  const only = opts.editorRuns ? " AND editor_runs = 1" : "";
  const row = db.prepare(`SELECT * FROM workers WHERE stopped = 0${only} ORDER BY heartbeat_at DESC LIMIT 1`).get() as
    | { id: string; pid: number; heartbeat_at: number }
    | undefined;
  if (!row) return { online: false };
  const ago = Date.now() - row.heartbeat_at;
  return { online: ago < 5_000, id: row.id, pid: row.pid, lastHeartbeatMsAgo: ago };
}

// ---------- Job queue --------------------------------------------------------

/**
 * Atomically claim the oldest queued run for this worker. `editorRuns: false` (the hosted service,
 * which shares the local data folder as its operator database) never takes a VS Code chat's run:
 * those need the local worker (the folder's snapshot, and commands on this computer if chosen).
 */
export function claimNextRun(db: Db, workerId: string, pid: number, opts: { editorRuns?: boolean } = {}): RunRow | undefined {
  const onlyNonEditor = opts.editorRuns === false ? " AND editor_folder IS NULL" : "";
  return db
    .transaction(() => {
      const row = db.prepare(`SELECT id FROM runs WHERE status = 'queued'${onlyNonEditor} ORDER BY created_at LIMIT 1`).get() as { id: string } | undefined;
      if (!row) return undefined;
      const res = db
        .prepare(
          `UPDATE runs SET status='running', worker_id=?, worker_pid=?, heartbeat_at=?, attempts=attempts+1,
                  started_at=COALESCE(started_at, ?)
           WHERE id=? AND status='queued'`,
        )
        .run(workerId, pid, Date.now(), new Date().toISOString(), row.id);
      if (res.changes !== 1) return undefined;
      return db.prepare(`SELECT * FROM runs WHERE id = ?`).get(row.id) as RunRow;
    })
    .immediate();
}

function processAlive(pid: number | null): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Crash recovery: put back in the queue any run owned by a dead or silent worker.
 * Returns the IDs that were re-queued.
 */
export function recoverOrphanedRuns(db: Db, currentWorkerId: string): string[] {
  const active = db
    .prepare(`SELECT * FROM runs WHERE status IN ('running', 'awaiting_approval')`)
    .all() as RunRow[];
  const recovered: string[] = [];
  for (const run of active) {
    if (run.worker_id === currentWorkerId) continue;
    const stale = !run.heartbeat_at || Date.now() - run.heartbeat_at > STALE_AFTER_MS;
    const sameHostDead = run.worker_pid !== null && !processAlive(run.worker_pid);
    if (!stale && !sameHostDead) continue;
    const res = db
      .prepare(`UPDATE runs SET status='queued', worker_id=NULL, worker_pid=NULL WHERE id=? AND status IN ('running','awaiting_approval')`)
      .run(run.id);
    if (res.changes === 1) {
      appendEvent(db, run.id, {
        type: "run_requeued",
        payload: { reason: sameHostDead ? `worker process ${run.worker_pid} is gone` : "worker heartbeat stopped", previousWorker: run.worker_id },
      });
      recovered.push(run.id);
    }
  }
  return recovered;
}

export function setRunStatus(db: Db, runId: string, status: string): void {
  db.prepare(`UPDATE runs SET status=? WHERE id=? AND status NOT IN (${TERMINAL_STATUSES.map(() => "?").join(",")})`).run(
    status,
    runId,
    ...TERMINAL_STATUSES,
  );
}

export function finishRun(
  db: Db,
  runId: string,
  outcome: Pick<RunOutcome, "finalText" | "error" | "usage" | "costUsd" | "steps" | "modelCalls"> & { status: string; errorKind?: string },
): void {
  const paused = outcome.status === "paused";
  db.prepare(`UPDATE runs SET pause_kind=? WHERE id=?`).run(paused ? (outcome.errorKind ?? "unavailable") : null, runId);
  db.prepare(
    `UPDATE runs SET status=@status, final_text=@final_text, error=@error, input_tokens=@input_tokens,
            output_tokens=@output_tokens, cost_usd=@cost_usd, steps=@steps, model_calls=@model_calls,
            paused_reason=@paused_reason, finished_at=@finished_at, worker_id=NULL, worker_pid=NULL
     WHERE id=@id`,
  ).run({
    id: runId,
    status: outcome.status,
    final_text: outcome.finalText,
    error: paused ? null : (outcome.error ?? null),
    input_tokens: outcome.usage.inputTokens,
    output_tokens: outcome.usage.outputTokens,
    cost_usd: outcome.costUsd,
    steps: outcome.steps,
    model_calls: outcome.modelCalls,
    paused_reason: paused ? (outcome.error ?? "model unavailable") : null,
    // A paused run is not finished: it waits for retry or an approved model switch.
    finished_at: paused ? null : new Date().toISOString(),
  });
  // Milestone 15: cached input tokens of the turn, and the routing outcome log.
  const cached = cachedTokensOf(db, runId);
  db.prepare(`UPDATE runs SET cached_tokens=? WHERE id=?`).run(cached, runId);
  // Milestone 16: a finished turn becomes searchable from later chats (never incognito chats or comparison branches).
  if (!paused) indexTurn(db, runId);
  if (!paused) {
    const row = db.prepare(`SELECT orchestration FROM runs WHERE id=?`).get(runId) as { orchestration: string | null } | undefined;
    let verdict: string | null = null;
    try {
      verdict = row?.orchestration ? (JSON.parse(row.orchestration).verdict ?? null) : null;
    } catch {
      verdict = null;
    }
    updateRouteOutcome(db, runId, { status: outcome.status, verdict, cost_usd: outcome.costUsd, cached_tokens: cached, finished_at: new Date().toISOString() });
  }
}

/** Re-queue a paused run on the SAME model (user clicked Retry). */
export function retryPausedRun(db: Db, runId: string): boolean {
  const res = db
    .prepare(`UPDATE runs SET status='queued', paused_reason=NULL, pause_kind=NULL, attempts=0 WHERE id=? AND status='paused'`)
    .run(runId);
  if (res.changes === 1) appendEvent(db, runId, { type: "retry_requested", payload: { note: "User asked to retry the same model." } });
  return res.changes === 1;
}

/** Re-queue a paused run on a DIFFERENT model. Only called after explicit user approval. */
export function switchPausedRunModel(db: Db, runId: string, to: { modelId: string; provider: string; route: string; connectionId?: string | null }, from: string): boolean {
  return db.transaction(() => {
    const res = db
      .prepare(`UPDATE runs SET status='queued', paused_reason=NULL, pause_kind=NULL, attempts=0, model_id=?, provider=?, route=?, connection_id=? WHERE id=? AND status='paused'`)
      .run(to.modelId, to.provider, to.route, to.connectionId ?? null, runId);
    if (res.changes === 1) {
      appendEvent(db, runId, {
        type: "model_switch_approved",
        payload: { from, to: to.modelId, approvedBy: "user", note: "Explicitly approved by the user after the pinned model became unavailable." },
      });
    }
    return res.changes === 1;
  })();
}

/**
 * Milestone 15: automatic same-tier failover of a paused Auto run (rate limit / overload / server
 * error / timeout after the run's own retries). The run continues from its checkpoint on `to`.
 * Only called by the worker after it checked the run's data-sharing policy, billing settings and
 * the target's connection; recorded as its own event (never as a user approval).
 */
export function failoverPausedRun(db: Db, runId: string, to: { modelId: string; provider: string; route: string; connectionId?: string | null }, from: string, reason: string): boolean {
  return db.transaction(() => {
    const res = db
      .prepare(`UPDATE runs SET status='queued', paused_reason=NULL, pause_kind=NULL, attempts=0, model_id=?, provider=?, route=?, connection_id=? WHERE id=? AND status='paused' AND pause_kind='retryable'`)
      .run(to.modelId, to.provider, to.route, to.connectionId ?? null, runId);
    if (res.changes === 1) {
      appendEvent(db, runId, {
        type: "model_failover",
        payload: { from, to: to.modelId, reason, note: "Automatic same-tier failover (Auto). The run continues from its last checkpoint; the earlier work goes with it." },
      });
    }
    return res.changes === 1;
  })();
}

/**
 * Resume a paused run on a connection the user chose (e.g. after connecting the provider).
 * Same provider and model; the run continues from its checkpoint. Only called on an explicit
 * user action, and only after the caller checked the connection is ready and allowed.
 */
export function resumeWithConnection(db: Db, runId: string, conn: { id: string; label: string; method: string; billing: string }): boolean {
  return db.transaction(() => {
    const res = db
      .prepare(`UPDATE runs SET status='queued', paused_reason=NULL, pause_kind=NULL, attempts=0, connection_id=? WHERE id=? AND status='paused'`)
      .run(conn.id, runId);
    if (res.changes === 1) {
      appendEvent(db, runId, { type: "connection_chosen", payload: { connectionId: conn.id, label: conn.label, method: conn.method, billing: conn.billing, note: "Chosen by you; the run resumes from its checkpoint on the same provider and model." } });
    }
    return res.changes === 1;
  })();
}

export function failRun(db: Db, runId: string, error: string): void {
  db.prepare(`UPDATE runs SET status='failed', error=?, finished_at=? WHERE id=?`).run(error, new Date().toISOString(), runId);
  appendEvent(db, runId, { type: "run_finished", payload: { status: "failed", error } });
}

/**
 * Request cancellation. A queued run is cancelled immediately; a running one is
 * flagged and the worker stops it at the next safe point.
 */
export function requestCancel(db: Db, runId: string): "cancelled" | "requested" | "not_active" {
  return db
    .transaction(() => {
      const queued = db
        .prepare(`UPDATE runs SET status='cancelled', cancel_requested=1, finished_at=? WHERE id=? AND status IN ('queued','paused')`)
        .run(new Date().toISOString(), runId);
      if (queued.changes === 1) {
        appendEvent(db, runId, { type: "run_finished", payload: { status: "cancelled", note: "Cancelled before a worker started it." } });
        return "cancelled" as const;
      }
      const active = db
        .prepare(`UPDATE runs SET cancel_requested=1 WHERE id=? AND status IN ('running','awaiting_approval')`)
        .run(runId);
      if (active.changes === 1) {
        appendEvent(db, runId, { type: "cancel_requested", payload: {} });
        return "requested" as const;
      }
      return "not_active" as const;
    })
    .immediate();
}

export function isCancelRequested(db: Db, runId: string): boolean {
  const row = db.prepare(`SELECT cancel_requested FROM runs WHERE id=?`).get(runId) as { cancel_requested: number } | undefined;
  return row?.cancel_requested === 1;
}

// ---------- Approval queue ---------------------------------------------------

export interface ApprovalRow {
  id: number;
  run_id: string;
  call_id: string;
  tool: string;
  args: string;
  reason: string;
  status: "pending" | "approved" | "denied";
  created_at: string;
  decided_at: string | null;
}

/** Create the approval request once; a resumed run finds the existing one. */
export function upsertApproval(db: Db, runId: string, call: ToolCall, reason: string): ApprovalRow {
  db.prepare(
    `INSERT OR IGNORE INTO approvals (run_id, call_id, tool, args, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(runId, call.id, call.name, JSON.stringify(call.args), reason, new Date().toISOString());
  return db.prepare(`SELECT * FROM approvals WHERE run_id=? AND call_id=?`).get(runId, call.id) as ApprovalRow;
}

export function getApproval(db: Db, id: number): ApprovalRow | undefined {
  return db.prepare(`SELECT * FROM approvals WHERE id=?`).get(id) as ApprovalRow | undefined;
}

export function listApprovals(db: Db, runId: string): ApprovalRow[] {
  return db.prepare(`SELECT * FROM approvals WHERE run_id=? ORDER BY id`).all(runId) as ApprovalRow[];
}

export function listPendingApprovals(db: Db): ApprovalRow[] {
  return db.prepare(`SELECT * FROM approvals WHERE status='pending' ORDER BY id`).all() as ApprovalRow[];
}

/** Decide a pending approval. Returns false if it was already decided. */
export function decideApproval(db: Db, id: number, decision: "approved" | "denied"): boolean {
  const res = db
    .prepare(`UPDATE approvals SET status=?, decided_at=? WHERE id=? AND status='pending'`)
    .run(decision, new Date().toISOString(), id);
  return res.changes === 1;
}

// ---------- Durable journal --------------------------------------------------

/**
 * Durable journal for one agent loop. Scope "main" is the direct path (table
 * run_state, as in Milestone 2); orchestrator roles each get their own scope
 * (table agent_state), and their tool-call keys are prefixed with the scope.
 */
export class SqliteJournal implements RunJournal {
  constructor(
    private readonly db: Db,
    private readonly runId: string,
    private readonly scope = "main",
  ) {}

  private key(callId: string): string {
    return this.scope === "main" ? callId : `${this.scope}:${callId}`;
  }

  loadState(): RunState | undefined {
    const row = (
      this.scope === "main"
        ? this.db.prepare(`SELECT state FROM run_state WHERE run_id=?`).get(this.runId)
        : this.db.prepare(`SELECT state FROM agent_state WHERE run_id=? AND scope=?`).get(this.runId, this.scope)
    ) as { state: string } | undefined;
    return row ? (JSON.parse(row.state) as RunState) : undefined;
  }

  saveState(state: RunState): void {
    const now = new Date().toISOString();
    if (this.scope === "main") {
      this.db
        .prepare(`INSERT INTO run_state (run_id, state, updated_at) VALUES (?, ?, ?) ON CONFLICT(run_id) DO UPDATE SET state=excluded.state, updated_at=excluded.updated_at`)
        .run(this.runId, JSON.stringify(state), now);
    } else {
      this.db
        .prepare(`INSERT INTO agent_state (run_id, scope, state, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(run_id, scope) DO UPDATE SET state=excluded.state, updated_at=excluded.updated_at`)
        .run(this.runId, this.scope, JSON.stringify(state), now);
    }
    // Live totals for the run = sum over every agent loop (direct or all roles).
    const states = [
      ...(this.db.prepare(`SELECT state FROM run_state WHERE run_id=?`).all(this.runId) as Array<{ state: string }>),
      ...(this.db.prepare(`SELECT state FROM agent_state WHERE run_id=?`).all(this.runId) as Array<{ state: string }>),
    ].map((r) => JSON.parse(r.state) as RunState);
    const sum = (f: (s: RunState) => number) => states.reduce((n, s) => n + f(s), 0);
    this.db
      .prepare(`UPDATE runs SET steps=?, model_calls=?, input_tokens=?, output_tokens=?, cost_usd=? WHERE id=?`)
      .run(sum((s) => s.steps), sum((s) => s.modelCalls), sum((s) => s.usage.inputTokens), sum((s) => s.usage.outputTokens), sum((s) => s.costUsd), this.runId);
  }

  getTool(callId: string): ToolRecord | undefined {
    const row = this.db.prepare(`SELECT * FROM tool_calls WHERE run_id=? AND call_id=?`).get(this.runId, this.key(callId)) as
      | { call_id: string; status: "started" | "done"; intent: string | null; result: string | null }
      | undefined;
    if (!row) return undefined;
    return {
      callId,
      status: row.status,
      intent: row.intent ? (JSON.parse(row.intent) as MutationIntent) : undefined,
      result: row.result ? (JSON.parse(row.result) as ToolResult) : undefined,
    };
  }

  startTool(callId: string, intent?: MutationIntent): void {
    this.db
      .prepare(
        `INSERT INTO tool_calls (run_id, call_id, status, intent) VALUES (?, ?, 'started', ?)
         ON CONFLICT(run_id, call_id) DO UPDATE SET status='started', intent=excluded.intent`,
      )
      .run(this.runId, this.key(callId), intent ? JSON.stringify(intent) : null);
  }

  finishTool(callId: string, result: ToolResult): void {
    this.db
      .prepare(
        `INSERT INTO tool_calls (run_id, call_id, status, result) VALUES (?, ?, 'done', ?)
         ON CONFLICT(run_id, call_id) DO UPDATE SET status='done', result=excluded.result`,
      )
      .run(this.runId, this.key(callId), JSON.stringify(result));
  }
}
