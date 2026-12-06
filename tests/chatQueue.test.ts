import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appPaths } from "../src/config";
import { renderTurn } from "../src/core/chatContext";
import { uncoveredTurns } from "../src/store/chatSummary";
import { cancelQueued, chatHistory, dispatchQueuedMessages, listQueue, postMessage } from "../src/server/chat";
import { createApp } from "../src/server/app";
import { enqueueRun } from "../src/server/runService";
import { getRun, listEvents, openDb } from "../src/store/db";
import { startWorker } from "../src/worker/worker";
import { FakeSandbox, rmrf, tmpDir, waitFor } from "./helpers";

// Sending while a reply is still running: the message is queued and goes out when the reply finishes.

let delay: string | undefined;
beforeAll(() => {
  delay = process.env.HANDOFF_LAB_MOCK_DELAY_MS;
});
afterAll(() => {
  if (delay === undefined) delete process.env.HANDOFF_LAB_MOCK_DELAY_MS;
  else process.env.HANDOFF_LAB_MOCK_DELAY_MS = delay;
});

describe("queued chat messages", () => {
  it("queue in order while a reply runs; wait while it is paused; go out after it ends, even at a limit", () => {
    const data = tmpDir();
    const db = openDb(":memory:");
    try {
      const paths = appPaths(data);
      const first = enqueueRun(db, paths, { task: "Explain closures", source: { kind: "chat" }, modelId: "mock-chat-v1", dataPolicy: { allowedProviders: [] } });
      const setStatus = (id: string, status: string, text: string | null = null) => db.prepare("UPDATE runs SET status=?, final_text=? WHERE id=?").run(status, text, id);
      setStatus(first.runId, "running");

      // Sending while it runs: queued, in order. Unknown models are refused right away.
      expect(postMessage(db, paths, first.runId, "Show an example")).toEqual({ queued: true, queueId: expect.any(Number), position: 1 });
      const second = postMessage(db, paths, first.runId, "And in Python?");
      expect(second).toMatchObject({ queued: true, position: 2 });
      expect(() => postMessage(db, paths, first.runId, "x", "no-such-model")).toThrow(/Unknown model/);
      expect(() => postMessage(db, paths, first.runId, "   ")).toThrow(/Enter a message/);
      expect(listQueue(db, first.runId).map((q) => q.message)).toEqual(["Show an example", "And in Python?"]);
      expect(listEvents(db, first.runId).filter((e) => e.type === "message_queued")).toHaveLength(2);

      // Still running, or paused (e.g. quota): nothing goes out.
      expect(dispatchQueuedMessages(db, paths)).toEqual([]);
      setStatus(first.runId, "paused");
      expect(dispatchQueuedMessages(db, paths)).toEqual([]);
      // A reply that ended at its spend limit is finished: the next message goes out with its own limit,
      // and the model is told the earlier reply was cut short.
      setStatus(first.runId, "budget_exceeded");
      const [turn2] = dispatchQueuedMessages(db, paths);
      expect(turn2).toBeDefined();
      expect(getRun(db, turn2)!.task).toBe("Show an example");
      expect(renderTurn(uncoveredTurns(db, turn2, null).at(-1)!)).toContain("(no reply: this turn ended budget exceeded)");
      expect(listEvents(db, turn2).some((e) => e.type === "queued_message_sent")).toBe(true);
      // Only ONE message per finished reply: the second waits for turn 2.
      expect(listQueue(db, first.runId).map((q) => q.message)).toEqual(["And in Python?"]);
      expect(dispatchQueuedMessages(db, paths)).toEqual([]);

      // Sending from the latest turn while messages are still queued keeps the order (queued, not sent ahead).
      setStatus(turn2, "succeeded", "Here is an example.");
      expect(postMessage(db, paths, turn2, "Thanks")).toMatchObject({ queued: true, position: 2 });
      const [turn3] = dispatchQueuedMessages(db, paths);
      expect(getRun(db, turn3)!.task).toContain("And in Python?");
      // Cancel the last one before it goes out.
      const last = listQueue(db, first.runId)[0];
      expect(cancelQueued(db, last.id)).toBe(true);
      setStatus(turn3, "succeeded", "Python version.");
      expect(dispatchQueuedMessages(db, paths)).toEqual([]);
      expect(chatHistory(db, first.runId).map((t) => t.message)).toEqual(["Explain closures", "Show an example", "And in Python?"]);

      // Nothing queued and the reply is finished: sent right away.
      expect(postMessage(db, paths, turn3, "One more")).toMatchObject({ queued: false, runId: expect.any(String) });

      // A message that can't be sent stays visible with the reason (never retried silently).
      const latest = chatHistory(db, first.runId).at(-1)!.id;
      setStatus(latest, "running");
      const bad = postMessage(db, paths, latest, "Use another model");
      db.prepare("UPDATE chat_queue SET model_id='model-removed-later' WHERE id=?").run((bad as { queueId: number }).queueId);
      setStatus(latest, "succeeded", "ok");
      expect(dispatchQueuedMessages(db, paths)).toEqual([]);
      expect(listQueue(db, latest)).toMatchObject([{ status: "failed", error: expect.stringMatching(/Unknown model/) }]);
    } finally {
      db.close();
      rmrf(data);
    }
  });

  it("through the app and worker: a message sent mid-reply is queued, then answered when the reply finishes", async () => {
    process.env.HANDOFF_LAB_MOCK_DELAY_MS = "150";
    const dataDir = tmpDir("hlab-queue-app-");
    const paths = appPaths(dataDir);
    const db = openDb(paths.dbFile);
    const sandbox = new FakeSandbox();
    const server = createApp(db, paths, sandbox).listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const worker = startWorker({ db, sandbox, pollMs: 25, dataDir });
    const post = async (url: string, body: unknown) => {
      const res = await fetch(`${base}${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: res.status, body: await res.json() };
    };
    try {
      const { body: started } = await post("/api/runs", { task: "Count to six.", source: { kind: "chat" }, modelId: "mock-slow-v1" });
      await waitFor(() => getRun(db, started.runId)!.status === "running", 10_000, "running");
      const queued = await post(`/api/runs/${started.runId}/messages`, { message: "Now say hello" });
      expect(queued.status).toBe(202);
      expect(queued.body).toMatchObject({ queued: true, position: 1 });
      const detail = await (await fetch(`${base}/api/runs/${started.runId}`)).json();
      expect(detail.queue).toMatchObject([{ message: "Now say hello", status: "waiting" }]);

      // The worker sends it as soon as the first reply finishes; the new turn is answered.
      const next = await waitFor(() => chatHistory(db, started.runId)[1], 30_000, "queued turn");
      expect(getRun(db, started.runId)!.status).toBe("succeeded");
      expect(next.message).toBe("Now say hello");
      await waitFor(() => ["succeeded", "failed"].includes(getRun(db, next.id)!.status), 30_000, "second reply");
      expect(getRun(db, next.id)!.status).toBe("succeeded");
      // Its earlier conversation was built when it was dispatched, against the reply that just finished.
      expect(JSON.parse(getRun(db, next.id)!.chat_history!).state).toBe("ready");
      expect(listEvents(db, next.id).find((e) => e.type === "chat_history_prepared")?.payload).toMatchObject({ verbatimTurns: 1, summaryCalls: 0 });
      const opening = JSON.parse((db.prepare("SELECT state FROM run_state WHERE run_id=?").get(next.id) as { state: string }).state).messages;
      expect(opening.find((m: { content: string }) => m.content.startsWith("[Chat history]")).content).toContain(`USER:\nCount to six.\nAJS:\n${getRun(db, started.runId)!.final_text}`);
      expect((await (await fetch(`${base}/api/runs/${next.id}`)).json()).queue).toEqual([]);
    } finally {
      await worker.stop();
      server.close();
      db.close();
      rmrf(dataDir);
      process.env.HANDOFF_LAB_MOCK_DELAY_MS = delay ?? "20";
    }
  });
});
