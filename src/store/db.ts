import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import type { RunEvent } from "../core/harness";

// SQLite persistence. Shared by the web server and the worker process (WAL mode).

export type Db = Database.Database;

export const SCHEMA_VERSION = 23;

export const TERMINAL_STATUSES = ["succeeded", "failed", "cancelled", "step_limit", "time_limit", "budget_exceeded", "checks_failed"];

export interface RunRow {
  id: string;
  task: string;
  source_kind: "fixture" | "path" | "empty" | "chat";
  source_label: string;
  source_note: string | null;
  model_id: string;
  provider: string;
  status: string;
  settings: string; // JSON RunSettings
  run_dir: string;
  baseline: string;
  workspace: string;
  final_text: string | null;
  error: string | null;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  steps: number;
  attempts: number;
  cancel_requested: number;
  worker_id: string | null;
  worker_pid: number | null;
  heartbeat_at: number | null;
  /** JSON RouteDecision: why this model was chosen. */
  route: string | null;
  /** JSON DataPolicy: which providers may receive this run's data. */
  data_policy: string | null;
  model_calls: number;
  paused_reason: string | null;
  /** JSON OrchestrationState: strategy, phase, roles, checks, verdict. */
  orchestration: string | null;
  /** JSON Constraint[]: the pinned constraint ledger (exact wording + source + interpretation). */
  constraints: string | null;
  /** The user's separate rules text, verbatim (source "rules" in the ledger). */
  rules: string | null;
  /** Comparison branches (Milestone 6): which run and checkpoint this continues from. */
  parent_run_id: string | null;
  checkpoint_id: string | null;
  comparison_id: string | null;
  branch_label: string | null;
  handoff_kind: string | null;
  /** Exactly what the branch received besides the common opening messages. */
  handoff_text: string | null;
  /** Fingerprint of the checks this run is graded by (same ⇒ same grader). */
  grader_id: string | null;
  /** Manifest hash of the workspace the branch started from. */
  start_manifest: string | null;
  /** The provider connection (key or account) this run is pinned to (Milestone 9). Null = legacy run (environment key). */
  connection_id: string | null;
  /** Why a paused run is paused: needs_connection | auth | quota | unavailable | refused (Milestone 9). */
  pause_kind: string | null;
  /** "Empty folder" projects: the folder the user chose; each finished turn is copied there. Null = nothing is saved out. */
  output_dir: string | null;
  /** Follow-up turns (Milestone 10): JSON {state: pending|ready, block, minimal, stats, usage, inflight}. Null = no earlier messages handled this way (first turn, legacy follow-up). */
  chat_history: string | null;
  /** "Empty folder" turns: JSON {at, files, bytes} once the save folder was snapshotted at the start of this turn (never retaken on resume). */
  output_snapshot: string | null;
  /** Milestone 11: 1 = the user asked for an LLM review of THIS turn's file changes before they are saved to the folder. */
  review_before_save: number;
  /**
   * Milestone 11: JSON {state: held | saved | not_saved, reason, at, reviewId?, result?} when this turn's save to the
   * folder waited for the user's decision (review failed / uncertain / not completed). Null = the normal automatic save.
   */
  save_state: string | null;
  /** Milestone 15: input tokens served from the provider's prompt cache (sum over the turn's calls). */
  cached_tokens: number;
  /** Milestone 16: JSON TurnMemory (memory used, past-chat searches, what was saved). Null = memory not involved. */
  memory: string | null;
  /** Milestone 17: the VS Code folder this chat works on; every turn starts from a fresh snapshot of its saved files. Null = not an editor chat. */
  editor_folder: string | null;
  /** Milestone 17: JSON EditorSnapshotResult, set once when the turn's snapshot was taken (never retaken on resume). */
  editor_snapshot: string | null;
  /** Milestone 17: 1 = "Re-run checks on my files": no model, only the project's checks on a snapshot of the saved files. */
  check_only: number;
  /** Milestone 17: JSON TestedRecord: exactly which file versions the turn's final checks ran on. */
  tested: string | null;
  /** Milestone 19: this run is an alternative of that editor turn (same message and starting files, another model). Not a chat turn. */
  alternative_of: string | null;
  /** Milestone 19: on an editor turn, the alternative you chose to use instead (null = the turn's own result). */
  adopted_alt: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

export interface EventRow {
  id: number;
  run_id: string;
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  created_at: string;
}

export function openDb(file: string): Db {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.pragma("foreign_keys = ON");
  migrate(db);
  return db;
}

function migrate(db: Db): void {
  const version = db.pragma("user_version", { simple: true }) as number;
  if (version >= SCHEMA_VERSION) return;
  if (version < 2) migrateToV2(db, version);
  if (version < 3) migrateToV3(db);
  if (version < 4) migrateToV4(db);
  if (version < 5) migrateToV5(db);
  if (version < 6) migrateToV6(db);
  if (version < 7) migrateToV7(db);
  if (version < 8) migrateToV8(db);
  if (version < 9) db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS chat_turns (
      run_id TEXT PRIMARY KEY REFERENCES runs(id),
      previous_id TEXT NOT NULL UNIQUE REFERENCES runs(id),
      root_id TEXT NOT NULL REFERENCES runs(id),
      message TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chat_turns_root ON chat_turns(root_id);`);
    db.pragma("user_version = 9");
  }).immediate();
  if (version < 10) db.transaction(() => {
    const cols = db.prepare("PRAGMA table_info(runs)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "output_dir")) db.exec("ALTER TABLE runs ADD COLUMN output_dir TEXT;");
    db.pragma("user_version = 10");
  }).immediate();
  // Messages sent while a reply is still running: they wait here and go out, in order, when it finishes.
  if (version < 11) db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS chat_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      root_id TEXT NOT NULL REFERENCES runs(id),
      message TEXT NOT NULL,
      model_id TEXT,
      status TEXT NOT NULL DEFAULT 'waiting',
      run_id TEXT REFERENCES runs(id),
      error TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS chat_queue_root ON chat_queue(root_id, status);`);
    db.pragma("user_version = 11");
  }).immediate();
  // Milestone 10: ONE portable rolling summary per chat (keyed by the chat's first turn) + per-turn prepared history.
  if (version < 12) db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS chat_summaries (
      root_id TEXT PRIMARY KEY REFERENCES runs(id),
      summary TEXT NOT NULL,
      covered_turn_id TEXT NOT NULL REFERENCES runs(id),
      covered_turns INTEGER NOT NULL,
      version INTEGER NOT NULL,
      model_id TEXT,
      updated_at TEXT NOT NULL
    );`);
    const cols = db.prepare("PRAGMA table_info(runs)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "chat_history")) db.exec("ALTER TABLE runs ADD COLUMN chat_history TEXT;");
    db.pragma("user_version = 12");
  }).immediate();
  // Empty-folder turns start from a fresh snapshot of the save folder; this marks it as taken.
  if (version < 13) db.transaction(() => {
    const cols = db.prepare("PRAGMA table_info(runs)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "output_snapshot")) db.exec("ALTER TABLE runs ADD COLUMN output_snapshot TEXT;");
    db.pragma("user_version = 13");
  }).immediate();
  // Milestone 11: optional LLM review of a turn's file changes (before saving, or after the reply).
  if (version < 14) db.transaction(() => {
    const cols = db.prepare("PRAGMA table_info(runs)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "review_before_save")) db.exec("ALTER TABLE runs ADD COLUMN review_before_save INTEGER NOT NULL DEFAULT 0;");
    if (!cols.some((c) => c.name === "save_state")) db.exec("ALTER TABLE runs ADD COLUMN save_state TEXT;");
    const qcols = db.prepare("PRAGMA table_info(chat_queue)").all() as { name: string }[];
    if (!qcols.some((c) => c.name === "review_before_save")) db.exec("ALTER TABLE chat_queue ADD COLUMN review_before_save INTEGER NOT NULL DEFAULT 0;");
    db.exec(`CREATE TABLE IF NOT EXISTS change_reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES runs(id),
      diff_hash TEXT NOT NULL,
      trigger TEXT NOT NULL,
      source TEXT,
      status TEXT NOT NULL,
      verdict TEXT,
      effective TEXT,
      explanation TEXT,
      evidence TEXT,
      notes TEXT,
      files TEXT,
      model_id TEXT,
      calls INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      error TEXT,
      worker_id TEXT,
      created_at TEXT NOT NULL,
      finished_at TEXT,
      UNIQUE(run_id, diff_hash)
    );`);
    db.pragma("user_version = 14");
  }).immediate();
  // Milestone 12: portable chat context. Snapshots (export / new chat with import) are cached per
  // chat state; imported context is attached to a chat's root and loaded once per request.
  if (version < 15) db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS context_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      root_id TEXT NOT NULL,
      state_key TEXT NOT NULL,
      status TEXT NOT NULL,
      through_turn INTEGER NOT NULL DEFAULT 0,
      through_turn_id TEXT,
      pending_run_id TEXT,
      pending_turn INTEGER,
      summary_version INTEGER,
      budget_tokens INTEGER NOT NULL,
      markdown TEXT,
      tokens INTEGER NOT NULL DEFAULT 0,
      title TEXT,
      model_id TEXT,
      calls INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      redactions INTEGER NOT NULL DEFAULT 0,
      refreshed_id INTEGER,
      error TEXT,
      worker_id TEXT,
      created_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS context_snapshots_key ON context_snapshots(state_key);
    CREATE TABLE IF NOT EXISTS chat_imports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      root_id TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      covers TEXT NOT NULL,
      markdown TEXT NOT NULL,
      tokens INTEGER NOT NULL,
      source TEXT NOT NULL,
      source_chat_id TEXT,
      snapshot_id INTEGER,
      pending_run_id TEXT,
      condensed TEXT,
      condensed_tokens INTEGER,
      condensed_for TEXT,
      redactions INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );`);
    db.pragma("user_version = 15");
  }).immediate();
  if (version < 16) db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS attachments (
      run_id TEXT UNIQUE REFERENCES runs(id) ON DELETE CASCADE,
      queue_id INTEGER UNIQUE REFERENCES chat_queue(id) ON DELETE CASCADE,
      name TEXT NOT NULL, mime_type TEXT NOT NULL, bytes BLOB NOT NULL,
      CHECK ((run_id IS NULL) != (queue_id IS NULL))
    )`);
    db.pragma("user_version = 16");
  }).immediate();
  // Milestone 15: routing outcome log, model health (circuit breaker), cached tokens per turn.
  if (version < 17) db.transaction(() => {
    const cols = db.prepare("PRAGMA table_info(runs)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "cached_tokens")) db.exec(`ALTER TABLE runs ADD COLUMN cached_tokens INTEGER NOT NULL DEFAULT 0`);
    db.exec(`CREATE TABLE IF NOT EXISTS route_outcomes (
      run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
      chat_root TEXT,
      mode TEXT NOT NULL,
      basis TEXT NOT NULL,
      tier TEXT,
      score INTEGER,
      work_type TEXT,
      signals TEXT,
      preference TEXT,
      model_id TEXT NOT NULL,
      tie_break TEXT,
      sticky TEXT,
      status TEXT,
      verdict TEXT,
      cost_usd REAL,
      cached_tokens INTEGER,
      escalated_to TEXT,
      failover_to TEXT,
      user_switched_next INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      finished_at TEXT
    )`);
    db.exec(`CREATE TABLE IF NOT EXISTS model_health (
      model_id TEXT PRIMARY KEY,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      open_until INTEGER,
      last_error TEXT,
      last_failure_at TEXT,
      last_success_at TEXT
    )`);
    db.pragma("user_version = 17");
  }).immediate();
  // Milestone 16: memory across chats (entries + change log for undo), per-chat memory state, past-chat search index.
  if (version < 18) db.transaction(() => {
    const cols = db.prepare("PRAGMA table_info(runs)").all() as { name: string }[];
    if (!cols.some((c) => c.name === "memory")) db.exec(`ALTER TABLE runs ADD COLUMN memory TEXT`);
    db.exec(`CREATE TABLE IF NOT EXISTS memory_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      category TEXT NOT NULL,
      text TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      replaced_by INTEGER,
      origin TEXT NOT NULL,
      sensitive INTEGER NOT NULL DEFAULT 0,
      source_run TEXT,
      source_chat TEXT,
      note TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`);
    db.exec(`CREATE INDEX IF NOT EXISTS memory_entries_scope ON memory_entries(scope, status)`);
    db.exec(`CREATE TABLE IF NOT EXISTS memory_changes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT,
      op TEXT NOT NULL,
      origin TEXT NOT NULL,
      entry_id INTEGER,
      previous_id INTEGER,
      before TEXT,
      category TEXT,
      text TEXT,
      undone INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )`);
    db.exec(`CREATE INDEX IF NOT EXISTS memory_changes_run ON memory_changes(run_id)`);
    db.exec(`CREATE TABLE IF NOT EXISTS chat_memory (
      root_id TEXT PRIMARY KEY,
      incognito INTEGER NOT NULL DEFAULT 0,
      project TEXT,
      categories TEXT,
      system_text TEXT,
      version INTEGER,
      created_at TEXT NOT NULL
    )`);
    db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS chat_index USING fts5(run_id UNINDEXED, root_id UNINDEXED, project UNINDEXED, created_at UNINDEXED, content, tokenize='porter unicode61')`);
    // Existing chats become searchable at once (finished turns only; comparison branches are replays, not chats).
    const rows = db.prepare(`
      SELECT r.id, COALESCE(t.root_id, r.id) AS root_id, r.source_kind, r.source_label, COALESCE(t.message, r.task) AS message, r.final_text, r.created_at
      FROM runs r LEFT JOIN chat_turns t ON t.run_id = r.id
      WHERE r.comparison_id IS NULL AND r.status IN ('succeeded','failed','cancelled','step_limit','time_limit','budget_exceeded','checks_failed')
    `).all() as { id: string; root_id: string; source_kind: string; source_label: string; message: string; final_text: string | null; created_at: string }[];
    const insert = db.prepare(`INSERT INTO chat_index(run_id, root_id, project, created_at, content) VALUES (?, ?, ?, ?, ?)`);
    for (const r of rows) {
      const project = r.source_kind === "chat" ? "" : `${r.source_kind}:${r.source_label}`;
      insert.run(r.id, r.root_id, project, r.created_at, `${r.message}\n\n${(r.final_text ?? "").slice(0, 6000)}`);
    }
    db.pragma("user_version = 18");
  }).immediate();
  // Milestone 17: chats from the VS Code extension (a live folder, snapshotted at every turn start).
  if (version < 19) db.transaction(() => {
    const cols = new Set((db.prepare("PRAGMA table_info(runs)").all() as { name: string }[]).map((c) => c.name));
    if (!cols.has("editor_folder")) db.exec(`ALTER TABLE runs ADD COLUMN editor_folder TEXT`);
    if (!cols.has("editor_snapshot")) db.exec(`ALTER TABLE runs ADD COLUMN editor_snapshot TEXT`);
    if (!cols.has("check_only")) db.exec(`ALTER TABLE runs ADD COLUMN check_only INTEGER NOT NULL DEFAULT 0`);
    if (!cols.has("tested")) db.exec(`ALTER TABLE runs ADD COLUMN tested TEXT`);
    db.exec(`CREATE TABLE IF NOT EXISTS editor_discards (
      run_id TEXT NOT NULL,
      path TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (run_id, path)
    )`);
    db.exec(`CREATE INDEX IF NOT EXISTS runs_editor_folder ON runs(editor_folder)`);
    db.pragma("user_version = 19");
  }).immediate();
  // Milestone 18: the reply text a model is writing right now (display only; one row per run, deleted when the run ends).
  if (version < 20) db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS live_text (
      run_id TEXT PRIMARY KEY,
      request_id TEXT NOT NULL,
      text TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )`);
    db.pragma("user_version = 20");
  }).immediate();
  // Milestone 19 (VS Code): a second opinion from a model you pick (one review per diff AND reviewer;
  // '' = the turn's own model, as before), and alternatives of a turn on another model.
  if (version < 21) db.transaction(() => {
    db.exec(`CREATE TABLE change_reviews_v21 (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL REFERENCES runs(id),
      diff_hash TEXT NOT NULL,
      trigger TEXT NOT NULL,
      source TEXT,
      status TEXT NOT NULL,
      verdict TEXT,
      effective TEXT,
      explanation TEXT,
      evidence TEXT,
      notes TEXT,
      files TEXT,
      model_id TEXT,
      calls INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      error TEXT,
      worker_id TEXT,
      created_at TEXT NOT NULL,
      finished_at TEXT,
      reviewer TEXT NOT NULL DEFAULT '',
      UNIQUE(run_id, diff_hash, reviewer)
    )`);
    db.exec(`INSERT INTO change_reviews_v21 (id, run_id, diff_hash, trigger, source, status, verdict, effective, explanation, evidence, notes, files, model_id, calls, input_tokens, output_tokens, cost_usd, error, worker_id, created_at, finished_at)
             SELECT id, run_id, diff_hash, trigger, source, status, verdict, effective, explanation, evidence, notes, files, model_id, calls, input_tokens, output_tokens, cost_usd, error, worker_id, created_at, finished_at FROM change_reviews`);
    db.exec(`DROP TABLE change_reviews`);
    db.exec(`ALTER TABLE change_reviews_v21 RENAME TO change_reviews`);
    const cols = new Set((db.prepare("PRAGMA table_info(runs)").all() as { name: string }[]).map((c) => c.name));
    if (!cols.has("alternative_of")) db.exec(`ALTER TABLE runs ADD COLUMN alternative_of TEXT`);
    if (!cols.has("adopted_alt")) db.exec(`ALTER TABLE runs ADD COLUMN adopted_alt TEXT`);
    db.exec(`CREATE INDEX IF NOT EXISTS runs_alternative_of ON runs(alternative_of)`);
    db.pragma("user_version = 21");
  }).immediate();
  // Milestone 20 (VS Code): files and folders locked for the agent, per folder; and a context export
  // cut at an earlier turn ("Branch from here").
  if (version < 22) db.transaction(() => {
    db.exec(`CREATE TABLE IF NOT EXISTS editor_locks (
      folder TEXT NOT NULL COLLATE NOCASE,
      path TEXT NOT NULL COLLATE NOCASE,
      created_at TEXT NOT NULL,
      PRIMARY KEY (folder, path)
    )`);
    const cols = new Set((db.prepare("PRAGMA table_info(context_snapshots)").all() as { name: string }[]).map((c) => c.name));
    if (!cols.has("upto_turn_id")) db.exec(`ALTER TABLE context_snapshots ADD COLUMN upto_turn_id TEXT`);
    db.pragma("user_version = 22");
  }).immediate();
  // Milestone 22 (web Code): which workers run VS Code chats (the hosted service's worker doesn't),
  // and which folders VS Code has open right now (the extension reports them while connected).
  if (version < 23) db.transaction(() => {
    const cols = new Set((db.prepare("PRAGMA table_info(workers)").all() as { name: string }[]).map((c) => c.name));
    if (!cols.has("editor_runs")) db.exec(`ALTER TABLE workers ADD COLUMN editor_runs INTEGER NOT NULL DEFAULT 1`);
    db.exec(`CREATE TABLE IF NOT EXISTS editor_presence (
      folder TEXT PRIMARY KEY COLLATE NOCASE,
      last_seen INTEGER NOT NULL
    )`);
    db.pragma("user_version = 23");
  }).immediate();
}

/** Milestone 9: provider connections (no secrets here: those live in the encrypted secret store), app settings, run pinning. */
function migrateToV8(db: Db): void {
  db.transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS connections (
        id            TEXT PRIMARY KEY,
        provider      TEXT NOT NULL,
        method        TEXT NOT NULL,
        label         TEXT NOT NULL,
        status        TEXT NOT NULL,
        status_detail TEXT,
        account       TEXT,
        scopes        TEXT,
        project_id    TEXT,
        billing       TEXT,
        models        TEXT,
        meta          TEXT,
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS app_settings (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      ALTER TABLE runs ADD COLUMN connection_id TEXT;
      ALTER TABLE runs ADD COLUMN pause_kind TEXT;
    `);
    db.pragma("user_version = 8");
  })();
}

/** Milestone 7: richer benchmark records (batch, repetition, kind, what is measured, inspectable detail). */
function migrateToV7(db: Db): void {
  db.transaction(() => {
    db.exec(`
      ALTER TABLE benchmark_results ADD COLUMN batch_id TEXT;
      ALTER TABLE benchmark_results ADD COLUMN repetition INTEGER NOT NULL DEFAULT 1;
      -- task | context | constraint
      ALTER TABLE benchmark_results ADD COLUMN eval_kind TEXT NOT NULL DEFAULT 'task';
      -- model: measured behaviour of a model; harness: deterministic property of the harness (model-independent)
      ALTER TABLE benchmark_results ADD COLUMN measures TEXT NOT NULL DEFAULT 'model';
      ALTER TABLE benchmark_results ADD COLUMN detail TEXT;
      CREATE TABLE IF NOT EXISTS eval_batches (
        id          TEXT PRIMARY KEY,
        created_at  TEXT NOT NULL,
        finished_at TEXT,
        status      TEXT NOT NULL,
        spec        TEXT NOT NULL,
        report_path TEXT
      );
    `);
    db.pragma("user_version = 7");
  })();
}

/** Milestone 6: checkpoints at tool boundaries, comparisons, branch runs. */
function migrateToV6(db: Db): void {
  db.transaction(() => {
    db.exec(`
      ALTER TABLE runs ADD COLUMN parent_run_id TEXT;
      ALTER TABLE runs ADD COLUMN checkpoint_id TEXT;
      ALTER TABLE runs ADD COLUMN comparison_id TEXT;
      ALTER TABLE runs ADD COLUMN branch_label TEXT;
      ALTER TABLE runs ADD COLUMN handoff_kind TEXT;
      ALTER TABLE runs ADD COLUMN handoff_text TEXT;
      ALTER TABLE runs ADD COLUMN grader_id TEXT;
      ALTER TABLE runs ADD COLUMN start_manifest TEXT;
      -- Immutable snapshots at completed tool boundaries. Contents live in <run_dir>/objects.
      CREATE TABLE IF NOT EXISTS checkpoints (
        id            TEXT PRIMARY KEY,
        run_id        TEXT NOT NULL REFERENCES runs(id),
        scope         TEXT NOT NULL,
        step          INTEGER NOT NULL,
        session       INTEGER NOT NULL,
        label         TEXT NOT NULL,
        file_count    INTEGER NOT NULL,
        manifest_hash TEXT NOT NULL,
        manifest      TEXT NOT NULL,
        state         TEXT NOT NULL,
        created_at    TEXT NOT NULL,
        UNIQUE (run_id, scope, step)
      );
      CREATE TABLE IF NOT EXISTS comparisons (
        id             TEXT PRIMARY KEY,
        source_run_id  TEXT NOT NULL REFERENCES runs(id),
        checkpoint_id  TEXT NOT NULL REFERENCES checkpoints(id),
        mode           TEXT NOT NULL,
        plan           TEXT NOT NULL,
        confirmed_paid INTEGER NOT NULL DEFAULT 0,
        created_at     TEXT NOT NULL
      );
    `);
    db.pragma("user_version = 6");
  })();
}

/** Milestone 5: pinned constraint ledger per run. */
function migrateToV5(db: Db): void {
  db.transaction(() => {
    db.exec(`
      ALTER TABLE runs ADD COLUMN constraints TEXT;
      ALTER TABLE runs ADD COLUMN rules TEXT;
    `);
    db.pragma("user_version = 5");
  })();
}

/** Milestone 4: orchestration state per run, and per-role agent state (journal scopes). */
function migrateToV4(db: Db): void {
  db.transaction(() => {
    db.exec(`
      ALTER TABLE runs ADD COLUMN orchestration TEXT;
      CREATE TABLE IF NOT EXISTS agent_state (
        run_id     TEXT NOT NULL REFERENCES runs(id),
        scope      TEXT NOT NULL,
        state      TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (run_id, scope)
      );
    `);
    db.pragma("user_version = 4");
  })();
}

function migrateToV2(db: Db, version: number): void {
  db.transaction(() => {
    // Milestone 1 demo tables had a different shape; keep them, renamed, rather than delete them.
    const hasOldRuns = db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='runs'`).get();
    if (version < 2 && hasOldRuns) {
      db.exec(`ALTER TABLE events RENAME TO legacy_m1_events; ALTER TABLE runs RENAME TO legacy_m1_runs;`);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS runs (
        id               TEXT PRIMARY KEY,
        task             TEXT NOT NULL,
        source_kind      TEXT NOT NULL,
        source_label     TEXT NOT NULL,
        source_note      TEXT,
        model_id         TEXT NOT NULL,
        provider         TEXT NOT NULL,
        status           TEXT NOT NULL,
        settings         TEXT NOT NULL,
        run_dir          TEXT NOT NULL,
        baseline         TEXT NOT NULL,
        workspace        TEXT NOT NULL,
        final_text       TEXT,
        error            TEXT,
        input_tokens     INTEGER NOT NULL DEFAULT 0,
        output_tokens    INTEGER NOT NULL DEFAULT 0,
        cost_usd         REAL NOT NULL DEFAULT 0,
        steps            INTEGER NOT NULL DEFAULT 0,
        attempts         INTEGER NOT NULL DEFAULT 0,
        cancel_requested INTEGER NOT NULL DEFAULT 0,
        worker_id        TEXT,
        worker_pid       INTEGER,
        heartbeat_at     INTEGER,
        created_at       TEXT NOT NULL,
        started_at       TEXT,
        finished_at      TEXT
      );
      CREATE INDEX IF NOT EXISTS runs_status ON runs(status);
      CREATE TABLE IF NOT EXISTS events (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id     TEXT NOT NULL REFERENCES runs(id),
        seq        INTEGER NOT NULL,
        type       TEXT NOT NULL,
        payload    TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE (run_id, seq)
      );
      -- Durable harness state, rewritten after every completed action.
      CREATE TABLE IF NOT EXISTS run_state (
        run_id     TEXT PRIMARY KEY REFERENCES runs(id),
        state      TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      -- Tool-call journal: makes retried steps safe against duplicate edits.
      CREATE TABLE IF NOT EXISTS tool_calls (
        run_id  TEXT NOT NULL REFERENCES runs(id),
        call_id TEXT NOT NULL,
        status  TEXT NOT NULL,
        intent  TEXT,
        result  TEXT,
        PRIMARY KEY (run_id, call_id)
      );
      CREATE TABLE IF NOT EXISTS approvals (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id     TEXT NOT NULL REFERENCES runs(id),
        call_id    TEXT NOT NULL,
        tool       TEXT NOT NULL,
        args       TEXT NOT NULL,
        reason     TEXT NOT NULL,
        status     TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        decided_at TEXT,
        UNIQUE (run_id, call_id)
      );
      CREATE TABLE IF NOT EXISTS workers (
        id           TEXT PRIMARY KEY,
        pid          INTEGER NOT NULL,
        started_at   TEXT NOT NULL,
        heartbeat_at INTEGER NOT NULL,
        stopped      INTEGER NOT NULL DEFAULT 0
      );
    `);
    db.pragma("user_version = 2");
  })();
}

/** Milestone 3: routing explanation, data policy, call counts, pause reason, benchmark results. */
function migrateToV3(db: Db): void {
  db.transaction(() => {
    db.exec(`
      ALTER TABLE runs ADD COLUMN route TEXT;
      ALTER TABLE runs ADD COLUMN data_policy TEXT;
      ALTER TABLE runs ADD COLUMN model_calls INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE runs ADD COLUMN paused_reason TEXT;
      -- Filled by the optional benchmark (Milestone 7). Empty is a valid state.
      CREATE TABLE IF NOT EXISTS benchmark_results (
        id              INTEGER PRIMARY KEY AUTOINCREMENT,
        category        TEXT NOT NULL,
        model_id        TEXT NOT NULL,
        provider        TEXT NOT NULL,
        is_mock         INTEGER NOT NULL,
        task_id         TEXT NOT NULL,
        fixture_version TEXT NOT NULL,
        grader_version  TEXT NOT NULL,
        passed          INTEGER NOT NULL,
        latency_ms      INTEGER,
        input_tokens    INTEGER,
        output_tokens   INTEGER,
        cost_usd        REAL,
        created_at      TEXT NOT NULL
      );
    `);
    db.pragma("user_version = 3");
  })();
}

export function insertRun(
  db: Db,
  run: Pick<
    RunRow,
    "id" | "task" | "source_kind" | "source_label" | "source_note" | "model_id" | "provider" | "settings" | "run_dir" | "baseline" | "workspace" | "route" | "data_policy"
  > &
    Partial<
      Pick<
        RunRow,
        "constraints" | "rules" | "parent_run_id" | "checkpoint_id" | "comparison_id" | "branch_label" | "handoff_kind" | "handoff_text" | "grader_id" | "start_manifest" | "connection_id" | "status" | "paused_reason" | "pause_kind" | "output_dir" | "chat_history" | "review_before_save" | "editor_folder" | "check_only"
      >
    >,
): void {
  db.prepare(
    `INSERT INTO runs (id, task, source_kind, source_label, source_note, model_id, provider, status, settings,
                       run_dir, baseline, workspace, route, data_policy, constraints, rules,
                       parent_run_id, checkpoint_id, comparison_id, branch_label, handoff_kind, handoff_text, grader_id, start_manifest,
                       connection_id, paused_reason, pause_kind, output_dir, chat_history, review_before_save, editor_folder, check_only, created_at)
     VALUES (@id, @task, @source_kind, @source_label, @source_note, @model_id, @provider, @status, @settings,
             @run_dir, @baseline, @workspace, @route, @data_policy, @constraints, @rules,
             @parent_run_id, @checkpoint_id, @comparison_id, @branch_label, @handoff_kind, @handoff_text, @grader_id, @start_manifest,
             @connection_id, @paused_reason, @pause_kind, @output_dir, @chat_history, @review_before_save, @editor_folder, @check_only, @created_at)`,
  ).run({
    editor_folder: null,
    check_only: 0,
    constraints: null,
    rules: null,
    parent_run_id: null,
    checkpoint_id: null,
    comparison_id: null,
    branch_label: null,
    handoff_kind: null,
    handoff_text: null,
    grader_id: null,
    start_manifest: null,
    connection_id: null,
    paused_reason: null,
    pause_kind: null,
    output_dir: null,
    chat_history: null,
    review_before_save: 0,
    status: "queued",
    ...run,
    created_at: new Date().toISOString(),
  });
}

export function appendEvent(db: Db, runId: string, event: RunEvent): void {
  // IMMEDIATE transaction: server and worker may both append for the same run.
  db.transaction(() => {
    const next = db.prepare(`SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM events WHERE run_id = ?`).get(runId) as { seq: number };
    db.prepare(`INSERT INTO events (run_id, seq, type, payload, created_at) VALUES (?, ?, ?, ?, ?)`).run(
      runId,
      next.seq,
      event.type,
      JSON.stringify(event.payload),
      new Date().toISOString(),
    );
  }).immediate();
}

export function getRun(db: Db, id: string): RunRow | undefined {
  return db.prepare(`SELECT * FROM runs WHERE id = ?`).get(id) as RunRow | undefined;
}

export function listRuns(db: Db, limit = 50): RunRow[] {
  return db.prepare(`SELECT * FROM runs ORDER BY created_at DESC LIMIT ?`).all(limit) as RunRow[];
}

export function listEvents(db: Db, runId: string, afterSeq = 0): EventRow[] {
  const rows = db.prepare(`SELECT * FROM events WHERE run_id = ? AND seq > ? ORDER BY seq`).all(runId, afterSeq) as Array<
    Omit<EventRow, "payload"> & { payload: string }
  >;
  return rows.map((r) => ({ ...r, payload: JSON.parse(r.payload) }));
}

export interface BenchmarkRow {
  category: string;
  model_id: string;
  is_mock: number;
  runs: number;
  passes: number;
}

/**
 * Per (category, model) aggregates for the router. Works on an empty table.
 * Only task results that measure a MODEL count (not harness-only evals), and,
 * when `current` is given, only results from the current fixture and grader
 * versions (older versions are not comparable). Mock rows are returned flagged;
 * the router never uses them for live routing.
 */
export function benchmarkSummaries(
  db: Db,
  current?: Map<string, { fixtureVersion: string; graderVersion: string }>,
): Array<{ category: string; modelId: string; isMock: boolean; runs: number; passes: number }> {
  const all = db
    .prepare(`SELECT category, model_id, is_mock, task_id, fixture_version, grader_version, passed FROM benchmark_results WHERE eval_kind = 'task' AND measures = 'model'`)
    .all() as Array<{ category: string; model_id: string; is_mock: number; task_id: string; fixture_version: string; grader_version: string; passed: number }>;
  const groups = new Map<string, BenchmarkRow>();
  for (const r of all) {
    const v = current?.get(r.task_id);
    if (current && (!v || v.fixtureVersion !== r.fixture_version || v.graderVersion !== r.grader_version)) continue;
    const key = `${r.category} ${r.model_id} ${r.is_mock}`;
    const g = groups.get(key) ?? { category: r.category, model_id: r.model_id, is_mock: r.is_mock, runs: 0, passes: 0 };
    g.runs++;
    g.passes += r.passed;
    groups.set(key, g);
  }
  const rows = [...groups.values()];
  return rows.map((r) => ({ category: r.category, modelId: r.model_id, isMock: r.is_mock === 1, runs: r.runs, passes: r.passes ?? 0 }));
}

// ---------------------------------------------------------------------------
// Checkpoints (Milestone 6)
// ---------------------------------------------------------------------------

export interface CheckpointRow {
  id: string;
  run_id: string;
  scope: string;
  step: number;
  session: number;
  label: string;
  file_count: number;
  manifest_hash: string;
  manifest: string;
  state: string;
  created_at: string;
}

/** Insert once per (run, scope, step): a resumed run reaching the same boundary again doesn't duplicate it. */
export function insertCheckpoint(db: Db, row: Omit<CheckpointRow, "created_at">): boolean {
  const r = db
    .prepare(
      `INSERT OR IGNORE INTO checkpoints (id, run_id, scope, step, session, label, file_count, manifest_hash, manifest, state, created_at)
       VALUES (@id, @run_id, @scope, @step, @session, @label, @file_count, @manifest_hash, @manifest, @state, @created_at)`,
    )
    .run({ ...row, created_at: new Date().toISOString() });
  return r.changes > 0;
}

export function getCheckpoint(db: Db, id: string): CheckpointRow | undefined {
  return db.prepare(`SELECT * FROM checkpoints WHERE id = ?`).get(id) as CheckpointRow | undefined;
}

export function listCheckpoints(db: Db, runId: string): Array<Omit<CheckpointRow, "manifest" | "state">> {
  return db
    .prepare(`SELECT id, run_id, scope, step, session, label, file_count, manifest_hash, created_at FROM checkpoints WHERE run_id = ? ORDER BY step`)
    .all(runId) as Array<Omit<CheckpointRow, "manifest" | "state">>;
}

export interface ComparisonRow {
  id: string;
  source_run_id: string;
  checkpoint_id: string;
  mode: string;
  plan: string;
  confirmed_paid: number;
  created_at: string;
}

export function getComparison(db: Db, id: string): ComparisonRow | undefined {
  return db.prepare(`SELECT * FROM comparisons WHERE id = ?`).get(id) as ComparisonRow | undefined;
}

export function listComparisons(db: Db, limit = 50): ComparisonRow[] {
  return db.prepare(`SELECT * FROM comparisons ORDER BY created_at DESC LIMIT ?`).all(limit) as ComparisonRow[];
}
