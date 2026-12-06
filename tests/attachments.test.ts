import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";
import { appPaths } from "../src/config";
import { ConnectionStore } from "../src/connections/store";
import { toAnthropicMessages } from "../src/core/providers/anthropic";
import { toOpenAIInput } from "../src/core/providers/openai";
import { createApp } from "../src/server/app";
import { validateAttachment } from "../src/store/attachments";
import { getRun, openDb } from "../src/store/db";
import { startWorker } from "../src/worker/worker";
import { FakeSandbox, rmrf, tmpDir, waitFor } from "./helpers";

const png = { name: "pixel.png", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jWQAAAABJRU5ErkJggg==" };
const pdf = { name: "notes.pdf", mimeType: "application/pdf", data: Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF").toString("base64") };

it.each([png, pdf])("encodes $name in OpenAI and Claude's native input formats", input => {
  const { data, ...attachment } = validateAttachment(input)!;
  const message = { role: "user" as const, content: "Explain this", attachment };
  const isPdf = attachment.mimeType === "application/pdf";
  const url = `data:${attachment.mimeType};base64,${data}`;
  const media = isPdf ? { type: "input_file", filename: attachment.name, file_data: url } : { type: "input_image", detail: "auto", image_url: url };
  expect(toOpenAIInput([message], "test", data).input).toEqual([{ role: "user", content: [{ type: "input_text", text: "Explain this" }, media] }]);
  expect(toAnthropicMessages([message], "test", data).messages[0].content).toContainEqual({
    type: isPdf ? "document" : "image", source: { type: "base64", media_type: attachment.mimeType, data },
  });
});

it("delivers uploads and queued attachments through the worker and scopes reuse to the chat", async () => {
  const dataDir = tmpDir("hlab-attachments-");
  const paths = appPaths(dataDir);
  const db = openDb(paths.dbFile);
  const sandbox = new FakeSandbox();
  const store = new ConnectionStore(db, dataDir);
  store.saveKey("gemini", "test-private-gemini-credential");
  const server = createApp(db, paths, sandbox).listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (url: string, body: unknown) => {
    const response = await fetch(base + url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const bodies: string[] = [];
  let worker: ReturnType<typeof startWorker> | undefined;
  const request = { task: "Read this", modelId: "gemini-3.5-flash-lite", dataPolicy: { allowedProviders: ["gemini"] }, source: { kind: "chat" } };
  try {
    for (const bad of [{ ...png, name: "../pixel.png" }, { ...png, data: pdf.data }, { ...png, data: "====" }, { ...pdf, data: Buffer.from("%PDF-1.4\ntest-private-gemini-credential").toString("base64") }, { ...pdf, data: "A".repeat(5600000) }]) {
      expect((await post("/api/runs", { ...request, attachment: bad })).status).toBe(400);
    }
    expect((await post("/api/runs", { ...request, modelId: "openai/gpt-oss-120b", attachment: png })).body.error).toMatch(/text only/);
    expect(db.prepare("SELECT id FROM runs").all()).toEqual([]);
    const first = await post("/api/runs", { ...request, attachment: png });
    expect(first.status).toBe(201);
    const root = first.body.runId;
    const url = `/api/runs/${root}/messages`;
    const queued = await post(url, { message: "Read this PDF", attachment: pdf });
    expect(queued.status).toBe(202);
    const cancelled = await post(url, { message: "Cancel me", attachment: pdf });
    await fetch(base + `/api/queue/${cancelled.body.queueId}`, { method: "DELETE" });
    const fetchFor = () => (async (_url: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return Response.json({ candidates: [{ content: { role: "model", parts: [{ text: "Done" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 1 } });
    });
    worker = startWorker({ db, sandbox, dataDir, pollMs: 20, providerDeps: { fetchFor } });
    const second = await waitFor(() => {
      const row = db.prepare("SELECT run_id FROM chat_queue WHERE id=?").get(queued.body.queueId) as { run_id: string };
      return row.run_id && getRun(db, row.run_id)?.status === "succeeded" && row.run_id;
    });
    const detail = await (await fetch(base + `/api/runs/${second}`)).json();
    expect(detail.turns.map((t: { attachment_name: string }) => t.attachment_name)).toEqual([png.name, pdf.name]);
    expect(JSON.stringify(detail)).not.toContain(pdf.data);
    const reuse = await post(`/api/runs/${second}/messages`, { message: "Look again", attachment: { fromTurn: root } });
    await waitFor(() => getRun(db, reuse.body.runId)?.status === "succeeded");
    expect(bodies.map(b => JSON.parse(b).contents.flatMap((m: { parts: { inlineData?: unknown }[] }) => m.parts.flatMap(p => p.inlineData ? [p.inlineData] : [])))).toEqual([png, pdf, png].map(({ mimeType, data }) => [{ mimeType, data }]));
    const other = await post("/api/runs", request);
    expect((await post(`/api/runs/${other.body.runId}/messages`, { message: "Reuse", attachment: { fromTurn: root } })).status).toBe(400);
    expect((await fetch(base + `/api/chats/${root}`, { method: "DELETE" })).ok).toBe(true);
    expect(db.prepare("SELECT name FROM attachments").all()).toEqual([]);
  } finally {
    await worker?.stop();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
    rmrf(dataDir);
  }
});
