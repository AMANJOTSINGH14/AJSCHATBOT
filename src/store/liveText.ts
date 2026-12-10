import type { Db } from "./db";

// Milestone 18: the text a model is writing right now, so the VS Code panel can show the reply
// while it's written. Display only: never an event, never part of the conversation, and the row is
// deleted when the run ends (the finished reply is in the run's events and final text as before).

/** At most this many writes per second per run (the panel doesn't need more). */
export const LIVE_TEXT_INTERVAL_MS = 250;
const MAX_CHARS = 200_000;

export interface LiveText {
  requestId: string;
  text: string;
  updatedAt: number;
}

export function liveTextOf(db: Db, runId: string): LiveText | null {
  const row = db.prepare(`SELECT request_id, text, updated_at FROM live_text WHERE run_id=?`).get(runId) as { request_id: string; text: string; updated_at: number } | undefined;
  return row ? { requestId: row.request_id, text: row.text, updatedAt: row.updated_at } : null;
}

export function clearLiveText(db: Db, runId: string): void {
  db.prepare(`DELETE FROM live_text WHERE run_id=?`).run(runId);
}

/** Collects text pieces in memory and writes the current text at most every LIVE_TEXT_INTERVAL_MS. */
export class LiveTextWriter {
  private requestId = "";
  private text = "";
  private dirty = false;
  private lastWrite = 0;
  private timer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(
    private readonly db: Db,
    private readonly runId: string,
    private readonly intervalMs = LIVE_TEXT_INTERVAL_MS,
  ) {}

  push(requestId: string, delta: string): void {
    if (this.closed) return;
    if (requestId !== this.requestId) {
      // A new model call (or a retry): its text replaces the previous one.
      this.requestId = requestId;
      this.text = "";
    }
    if (this.text.length < MAX_CHARS) this.text += delta.slice(0, MAX_CHARS - this.text.length);
    this.dirty = true;
    const wait = this.lastWrite + this.intervalMs - Date.now();
    if (wait <= 0) this.flush();
    else this.timer ??= setTimeout(() => this.flush(), wait);
  }

  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.closed || !this.dirty) return;
    this.dirty = false;
    this.lastWrite = Date.now();
    try {
      this.db
        .prepare(`INSERT INTO live_text(run_id, request_id, text, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(run_id) DO UPDATE SET request_id=excluded.request_id, text=excluded.text, updated_at=excluded.updated_at`)
        .run(this.runId, this.requestId, this.text, this.lastWrite);
    } catch {
      // Display only: never fail a run over it.
    }
  }

  /** The run ended: stop writing and remove the row. */
  close(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.closed = true;
    try {
      clearLiveText(this.db, this.runId);
    } catch {
      // the database may already be closed
    }
  }
}
