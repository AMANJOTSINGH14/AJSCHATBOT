import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appPaths } from "../src/config";
import { createApp } from "../src/server/app";
import { getRun, listEvents, openDb } from "../src/store/db";
import { LiveTextWriter, liveTextOf } from "../src/store/liveText";
import { startWorker } from "../src/worker/worker";
import { FakeSandbox, rmrf, tmpDir, waitFor } from "./helpers";

// Milestone 18: live push for the VS Code panel (Server-Sent Events) and the reply text while it's written.

type SseEvent = { event: string; id?: number; data: any };

/** Read a Server-Sent Events stream until it ends, `stopWhen` says so, or `ms` passes. */
async function readSse(url: string, headers: Record<string, string>, stopWhen: (events: SseEvent[]) => boolean = () => false, ms = 20_000): Promise<{ status: number; events: SseEvent[] }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  const res = await fetch(url, { headers, signal: ctrl.signal });
  const events: SseEvent[] = [];
  if (!res.ok || !res.body) {
    clearTimeout(timer);
    return { status: res.status, events };
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const e: Partial<SseEvent> = {};
        for (const line of block.split("\n")) {
          if (line.startsWith("id: ")) e.id = Number(line.slice(4));
          else if (line.startsWith("event: ")) e.event = line.slice(7);
          else if (line.startsWith("data: ")) e.data = JSON.parse(line.slice(6));
        }
        if (e.event) events.push(e as SseEvent);
      }
      if (stopWhen(events)) break;
    }
  } catch {
    // aborted
  } finally {
    clearTimeout(timer);
    ctrl.abort();
  }
  return { status: res.status, events };
}

let delay: string | undefined;
beforeAll(() => {
  delay = process.env.HANDOFF_LAB_MOCK_DELAY_MS;
});
afterAll(() => {
  if (delay === undefined) delete process.env.HANDOFF_LAB_MOCK_DELAY_MS;
  else process.env.HANDOFF_LAB_MOCK_DELAY_MS = delay;
});

describe("Milestone 18: live text store", () => {
  it("writes at most every interval, a new request replaces the text, and close removes it", async () => {
    const dir = tmpDir("rb-live-");
    const db = openDb(path.join(dir, "db.sqlite"));
    try {
      const w = new LiveTextWriter(db, "run1", 100);
      w.push("r1", "Hel");
      expect(liveTextOf(db, "run1")?.text).toBe("Hel"); // first piece: written at once
      w.push("r1", "lo");
      expect(liveTextOf(db, "run1")?.text).toBe("Hel"); // throttled
      await waitFor(() => (liveTextOf(db, "run1")?.text === "Hello" ? true : undefined), 2000, "throttled write");
      w.push("r2", "New");
      await waitFor(() => (liveTextOf(db, "run1")?.requestId === "r2" ? true : undefined), 2000, "new request");
      expect(liveTextOf(db, "run1")?.text).toBe("New");
      w.close();
      expect(liveTextOf(db, "run1")).toBeNull();
      w.push("r3", "ignored after close");
      expect(liveTextOf(db, "run1")).toBeNull();
    } finally {
      db.close();
      rmrf(dir);
    }
  });
});

describe("Milestone 18: GET /api/editor/runs/:id/stream", () => {
  it("pushes events in order and the reply text in pieces; resumes after a reconnect without duplicates; needs the token; ends with the run", async () => {
    process.env.HANDOFF_LAB_MOCK_DELAY_MS = "900";
    const dataDir = tmpDir("rb-stream-app-");
    const folder = tmpDir("rb-stream-folder-");
    execFileSync("git", ["init", "-q", folder], { windowsHide: true });
    fs.writeFileSync(path.join(folder, "app.js"), "export const a = 1;\n");
    const paths = appPaths(dataDir);
    const db = openDb(paths.dbFile);
    const sandbox = new FakeSandbox(() => ({ exitCode: 0, stdout: "ok" }));
    const server = createApp(db, paths, sandbox, undefined, { guard: { token: "t" }, editorStream: { pollMs: 40, heartbeatMs: 300 } }).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const worker = startWorker({ db, sandbox, pollMs: 25, dataDir });
    const auth = { authorization: "Bearer t" };
    try {
      const started = await fetch(`${base}/api/editor/chats`, { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ folder, message: "edit app.js", modelId: "mock-editor-v1" }) });
      expect(started.status).toBe(201);
      const runId = ((await started.json()) as { runId: string }).runId;

      expect((await readSse(`${base}/api/editor/runs/${runId}/stream`, { authorization: "Bearer wrong" })).status).toBe(401);
      expect((await readSse(`${base}/api/editor/runs/nope/stream`, auth)).status).toBe(404);

      // First connection: read until the first text piece and a few events, then drop it.
      const first = await readSse(`${base}/api/editor/runs/${runId}/stream`, auth, (ev) => ev.some((e) => e.event === "text") && ev.filter((e) => e.event === "progress" && e.data.events.length).length >= 2);
      const lastId = Math.max(...first.events.filter((e) => e.event === "progress").map((e) => e.id ?? 0));
      expect(lastId).toBeGreaterThan(0);
      // Reconnect where we left off, as EventSource does (Last-Event-ID), and read to the end.
      const second = await readSse(`${base}/api/editor/runs/${runId}/stream`, { ...auth, "last-event-id": String(lastId) }, (ev) => ev.some((e) => e.event === "end"));
      expect(second.events.at(-1)).toMatchObject({ event: "end", data: { status: "succeeded" } });

      const seqs = [...first.events, ...second.events].filter((e) => e.event === "progress").flatMap((e) => (e.data.events as Array<{ seq: number }>).map((x) => x.seq));
      const all = listEvents(db, runId, 0).map((e) => e.seq);
      expect(seqs).toEqual(all); // every event once, in order, across the reconnect

      // The reply text arrived in several pieces while it was written, appended in order per model call.
      const texts = [...first.events, ...second.events].filter((e) => e.event === "text").map((e) => e.data as { requestId: string; from: number; text: string });
      expect(texts.length).toBeGreaterThan(2);
      const byRequest = new Map<string, string>();
      for (const t of texts) {
        const prev = t.from === 0 ? "" : (byRequest.get(t.requestId) ?? "");
        expect(prev.length).toBe(t.from);
        byRequest.set(t.requestId, prev + t.text);
      }
      const replies = listEvents(db, runId, 0).filter((e) => e.type === "model_response").map((e) => (e.payload as { text: string }).text);
      // Each streamed text equals (or, if dropped mid-call, starts) that call's final text.
      for (const text of byRequest.values()) expect(replies.some((r) => r.startsWith(text) && text.length > 0)).toBe(true);
      expect(byRequest.size).toBeGreaterThan(1);
      // Finished: the in-progress text is gone; a stream opened now just ends.
      expect(liveTextOf(db, runId)).toBeNull();
      const after = await readSse(`${base}/api/editor/runs/${runId}/stream`, auth, (ev) => ev.some((e) => e.event === "end"));
      expect(after.events.map((e) => e.event)).toEqual(["progress", "end"]);
      expect(getRun(db, runId)?.status).toBe("succeeded");
    } finally {
      await worker.stop();
      server.close();
      db.close();
      rmrf(dataDir);
      rmrf(folder);
    }
  });
});
