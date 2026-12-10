import type express from "express";
import { getRun, type Db } from "../store/db";
import { liveTextOf } from "../store/liveText";
import { EditorError, editorProgress } from "./editorService";

// Milestone 18: live push for the VS Code panel, as Server-Sent Events on
// GET /api/editor/runs/:id/stream (same token as every editor route).
//
//   event: progress   the same payload as /progress (new events, status, approvals); its id is the
//                     last event's seq, so a reconnect with Last-Event-ID resumes without duplicates
//   event: text       the reply text the model is writing: { requestId, from, text } (append at
//                     `from`; from 0 = replace)
//   event: end        the run finished; the server closes the stream
//
// The worker is another process, so this checks SQLite every POLL_MS (a few small indexed reads).

export const STREAM_POLL_MS = 150;
export const STREAM_HEARTBEAT_MS = 15_000;

export function streamEditorRun(db: Db, req: express.Request, res: express.Response, opts: { pollMs?: number; heartbeatMs?: number } = {}): void {
  const runId = req.params.id;
  if (!getRun(db, runId)) throw new EditorError("Run not found.", 404);
  const pollMs = opts.pollMs ?? STREAM_POLL_MS;
  const heartbeatMs = opts.heartbeatMs ?? STREAM_HEARTBEAT_MS;
  let afterSeq = Math.max(Number(req.get("last-event-id")) || 0, Number(req.query.afterSeq) || 0);

  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.write(`retry: 1000\n\n`);
  let lastWrite = Date.now();
  const write = (chunk: string) => {
    res.write(chunk);
    lastWrite = Date.now();
  };
  const send = (event: string, data: unknown, id?: number) => write(`${id !== undefined ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

  let lastSig = "";
  let sentText: { requestId: string; length: number } | null = null;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;
  const stop = () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
  };
  req.on("close", stop);
  res.on("error", stop);

  const tick = () => {
    if (stopped) return;
    try {
      const p = editorProgress(db, runId, afterSeq);
      // What the panel shows, without the heartbeat age that changes on every read.
      const sig = JSON.stringify([p.run, p.approvals, p.worker.online, p.heartbeatAgeMs !== null && p.heartbeatAgeMs > p.staleAfterMs]);
      if (p.events.length || sig !== lastSig) {
        afterSeq = p.events.reduce((m, e) => Math.max(m, e.seq), afterSeq);
        lastSig = sig;
        send("progress", { ...p, liveText: undefined }, afterSeq); // the text goes as "text" pieces
      }
      const live = p.terminal ? null : liveTextOf(db, runId);
      if (live && (live.requestId !== sentText?.requestId || live.text.length !== sentText.length)) {
        const from = sentText && live.requestId === sentText.requestId && live.text.length > sentText.length ? sentText.length : 0;
        send("text", { requestId: live.requestId, from, text: live.text.slice(from) });
        sentText = { requestId: live.requestId, length: live.text.length };
      }
      if (p.terminal) {
        send("end", { status: p.run.status });
        stop();
        res.end();
        return;
      }
      if (Date.now() - lastWrite >= heartbeatMs) write(`: ping\n\n`);
    } catch (err) {
      send("error", { error: (err as Error).message });
      stop();
      res.end();
      return;
    }
    timer = setTimeout(tick, pollMs);
  };
  tick();
}
