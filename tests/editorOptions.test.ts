import crypto from "node:crypto";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appPaths } from "../src/config";
import type { LiveProvider } from "../src/core/disclosure";
import { createApp } from "../src/server/app";
import { uncoveredTurns } from "../src/store/chatSummary";
import { getRun, listEvents, openDb } from "../src/store/db";
import { getReview } from "../src/store/reviews";
import { startWorker } from "../src/worker/worker";
import { anthropicStream, FakeHttp, oaiMessage, openaiResponse, type RecordedRequest } from "./fakeProviders";
import { FakeSandbox, rmrf, tmpDir, waitFor } from "./helpers";

// Milestone 19 acceptance, engine side: another model's try of a turn ("Try with…"), "Use this
// version" / "Switch back", "Retry on a stronger model" and second opinions, on VS Code chats.
// Scripted mocks and fake provider HTTP only: no network, $0.

const write = (root: string, rel: string, text: string) => {
  const f = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
};
const read = (root: string, rel: string) => fs.readFileSync(path.join(root, ...rel.split("/")), "utf8");
/** Every file under a folder with a hash of its bytes (to prove nothing was written). */
const hashes = (root: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) walk(abs);
      else out[path.relative(root, abs)] = crypto.createHash("sha256").update(fs.readFileSync(abs)).digest("hex");
    }
  };
  walk(root);
  return out;
};

const KEYS = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GROQ_API_KEY"];
const saved: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of [...KEYS, "HANDOFF_LAB_MOCK_DELAY_MS"]) saved[k] = process.env[k];
  for (const k of KEYS) delete process.env[k]; // nothing connected unless a test says so
  process.env.HANDOFF_LAB_MOCK_DELAY_MS = "20";
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const TERMINAL = ["succeeded", "failed", "checks_failed", "cancelled", "budget_exceeded", "step_limit", "time_limit", "paused"];

async function makeEnv(opts: { fetchFor?: (p: LiveProvider) => typeof fetch; exitCode?: (workspace: string) => number } = {}) {
  const dataDir = tmpDir("hlab-m19-");
  const folder = tmpDir("hlab-m19-folder-");
  write(folder, "package.json", JSON.stringify({ name: "x", scripts: { test: "node --test" } }));
  write(folder, "app.js", "export const a = 1;\n");
  write(folder, "util.js", "export const u = 1;\n");
  write(folder, "test/app.test.js", "// the project's own test (run by the fake sandbox)\n");
  const paths = appPaths(dataDir);
  const db = openDb(paths.dbFile);
  const sandbox = new FakeSandbox((_argv, o) => ({ exitCode: opts.exitCode?.(o.workspace) ?? 0, stdout: "ok" }));
  const server = createApp(db, paths, sandbox, undefined, { guard: { token: "t" } }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const worker = startWorker({ db, sandbox, pollMs: 20, dataDir, ...(opts.fetchFor ? { providerDeps: { fetchFor: opts.fetchFor } } : {}) });
  const api = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(base + url, { method, headers: { authorization: "Bearer t", "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* a file */
    }
    return { status: res.status, json, text };
  };
  const finished = (runId: string) =>
    waitFor(() => {
      const r = getRun(db, runId);
      return r && TERMINAL.includes(r.status) ? r : undefined;
    }, 20_000, `run ${runId}`);
  return {
    db,
    folder,
    api,
    finished,
    async close() {
      await worker.stop();
      server.close();
      db.close();
      rmrf(dataDir);
      rmrf(folder);
    },
  };
}

describe("Try with another model: an alternative of a turn", () => {
  it("starts from the turn's starting files and leaves the turn alone; Use this version / Switch back; deleted with the chat", async () => {
    const env = await makeEnv();
    const { api, db, folder, finished } = env;
    try {
      const started = await api("POST", "/api/editor/chats", { folder, message: "edit app.js", modelId: "mock-editor-v1" });
      expect(started.status).toBe(201);
      const chat = started.json.runId as string;
      const t1 = await finished(chat);
      expect(t1.status).toBe("succeeded");
      const before = { final: t1.final_text, app: read(t1.workspace, "app.js") };

      let options = await api("GET", `/api/editor/chats/${chat}/options`);
      expect(options.json).toMatchObject({ turnId: chat, adopted: null, tryBlocked: null, alternatives: [], escalation: { available: false } });
      expect(options.json.turn).toMatchObject({ modelId: "mock-editor-v1", status: "succeeded", verdict: "verified", files: 1 });

      // Your folder changes after the turn; the alternative still starts from the turn's starting files.
      write(folder, "util.js", "export const u = 'mine';\n");
      write(folder, "new.js", "new\n");

      expect((await api("POST", `/api/editor/chats/${chat}/alternatives`, {})).status).toBe(400);
      expect((await api("POST", `/api/editor/chats/${chat}/alternatives`, { modelId: "auto" })).status).toBe(400);
      expect((await api("POST", `/api/editor/chats/${chat}/alternatives`, { modelId: "nope-1" })).status).toBe(404);
      const offline = await api("POST", `/api/editor/chats/${chat}/alternatives`, { modelId: "claude-opus-5-5" });
      expect(offline.status).toBe(409); // Anthropic isn't connected here
      expect(offline.json.error).toMatch(/can't be used/);

      const tried = await api("POST", `/api/editor/chats/${chat}/alternatives`, { modelId: "mock-editor-alt-v1" });
      expect(tried.status).toBe(202);
      expect(tried.json).toMatchObject({ modelId: "mock-editor-alt-v1", of: chat });
      const alt = await finished(tried.json.runId);
      expect(alt).toMatchObject({ status: "succeeded", alternative_of: chat, model_id: "mock-editor-alt-v1" });
      expect(alt.final_text).toBe("Done: changed app.js. (as mock-editor-alt-v1)");
      // Exactly the turn's starting files: your later edits aren't there, and the files are shared (hard links).
      expect(read(alt.baseline, "util.js")).toBe("export const u = 1;\n");
      expect(fs.existsSync(path.join(alt.baseline, "new.js"))).toBe(false);
      expect(fs.statSync(path.join(alt.baseline, "app.js")).ino).toBe(fs.statSync(path.join(t1.baseline, "app.js")).ino);
      expect(read(alt.workspace, "app.js")).toBe("export const a = 1;\n// edited by mock-editor-alt-v1\n");
      expect(JSON.parse(alt.editor_snapshot!)).toMatchObject({ forkOf: chat });
      expect(listEvents(db, alt.id).map((e) => e.type)).toEqual(expect.arrayContaining(["alternative_started", "editor_snapshot", "tested_recorded"]));
      // The turn itself is untouched.
      const t1after = getRun(db, chat)!;
      expect(t1after).toMatchObject({ final_text: before.final, adopted_alt: null, status: "succeeded" });
      expect(read(t1.workspace, "app.js")).toBe(before.app);
      // Not a chat turn: the chat still has one turn, the folder's chat list doesn't show it, no memory state of its own.
      expect((await api("GET", `/api/editor/chats/${chat}`)).json.turns).toHaveLength(1);
      expect((await api("GET", `/api/editor/chats?folder=${encodeURIComponent(folder)}`)).json.map((c: { id: string }) => c.id)).toEqual([chat]);
      expect(db.prepare(`SELECT COUNT(*) AS n FROM chat_memory WHERE root_id=?`).get(alt.id)).toEqual({ n: 0 });

      // Listed with status, verdict, files and cost; its changes and diff open.
      options = await api("GET", `/api/editor/chats/${chat}/options`);
      expect(options.json.alternatives).toEqual([expect.objectContaining({ runId: alt.id, modelId: "mock-editor-alt-v1", status: "succeeded", verdict: "verified", files: 1, costUsd: 0 })]);
      const altChanges = await api("GET", `/api/editor/chats/${chat}/alternatives/${alt.id}/changes`);
      expect(altChanges.json).toMatchObject({ runId: alt.id, applyAllowed: false });
      expect(altChanges.json.files.map((f: { path: string; change: string }) => [f.path, f.change])).toEqual([["app.js", "modified"]]);
      expect((await api("GET", `/api/editor/runs/${alt.id}/file?path=app.js&side=agent`)).text).toBe("export const a = 1;\n// edited by mock-editor-alt-v1\n");
      expect((await api("GET", `/api/editor/chats/${chat}/alternatives/${chat}/changes`)).status).toBe(404); // the turn isn't its own try

      // "Use this version": Changes, Apply and what was tested follow it.
      expect((await api("POST", `/api/editor/chats/${chat}/adopt`, { runId: alt.id })).json).toEqual({ turnId: chat, adopted: alt.id });
      expect((await api("GET", `/api/editor/chats/${chat}/changes`)).json).toMatchObject({ runId: alt.id, applyAllowed: true });
      expect((await api("POST", `/api/editor/chats/${chat}/compare-tested`, {})).json.tested).toMatchObject({ runId: alt.id, kind: "agent" });
      // "Switch back", then use it again.
      expect((await api("POST", `/api/editor/chats/${chat}/adopt`, { runId: null })).json).toEqual({ turnId: chat, adopted: null });
      expect((await api("GET", `/api/editor/chats/${chat}/changes`)).json.runId).toBe(chat);
      expect((await api("POST", `/api/editor/chats/${chat}/compare-tested`, {})).json.tested.runId).toBe(chat);
      expect((await api("POST", `/api/editor/chats/${chat}/adopt`, { runId: alt.id })).status).toBe(200);
      expect(listEvents(db, chat).map((e) => e.type)).toEqual(expect.arrayContaining(["alternative_requested", "alternative_adopted", "alternative_switched_back"]));

      // Refused while a reply runs.
      db.prepare("UPDATE runs SET status='running' WHERE id=?").run(chat);
      expect((await api("POST", `/api/editor/chats/${chat}/adopt`, { runId: null })).status).toBe(409);
      expect((await api("POST", `/api/editor/chats/${chat}/alternatives`, { modelId: "mock-editor-alt-v1" })).status).toBe(409);
      expect((await api("POST", `/api/editor/chats/${chat}/second-opinion`, { reviewer: "mock-editor-alt-v1" })).status).toBe(409);
      db.prepare("UPDATE runs SET status='succeeded' WHERE id=?").run(chat);

      // The next message continues from the version in use: its unapplied change is carried and its reply is the history.
      const sent = await api("POST", `/api/editor/chats/${chat}/messages`, { message: "edit util.js" });
      const t2 = await finished(sent.json.runId);
      expect(t2.status).toBe("succeeded");
      expect(JSON.parse(t2.editor_snapshot!)).toMatchObject({ fromRunId: alt.id, carried: ["app.js"] });
      expect(read(t2.workspace, "app.js")).toBe("export const a = 1;\n// edited by mock-editor-alt-v1\n");
      expect(uncoveredTurns(db, t2.id, null).map((t) => t.reply)).toEqual(["Done: changed app.js. (as mock-editor-alt-v1)"]);
      expect(JSON.parse(t2.chat_history!).block).toContain("(as mock-editor-alt-v1)");
      // An older turn now: its tries can't be used anymore.
      expect((await api("POST", `/api/editor/chats/${chat}/adopt`, { runId: alt.id })).status).toBe(404);

      // A try of a turn that continued earlier unapplied changes starts with those same changes.
      const alt2 = await finished((await api("POST", `/api/editor/chats/${chat}/alternatives`, { modelId: "mock-editor-alt-v1" })).json.runId);
      expect(JSON.parse(alt2.editor_snapshot!)).toMatchObject({ forkOf: t2.id, carried: ["app.js"] });
      expect(read(alt2.workspace, "app.js")).toBe("export const a = 1;\n// edited by mock-editor-alt-v1\n");
      expect(read(alt2.workspace, "util.js")).toBe("export const u = 'mine';\n// edited by mock-editor-alt-v1\n");
      expect(read(alt2.baseline, "util.js")).toBe(read(t2.baseline, "util.js"));

      // Deleting the chat deletes its tries too (rows and AJS's own copies).
      const del = await api("DELETE", `/api/chats/${chat}`);
      expect(del.json.deleted).toEqual(expect.arrayContaining([chat, t2.id, alt.id, alt2.id]));
      expect(getRun(db, alt.id)).toBeUndefined();
      expect(fs.existsSync(alt.run_dir)).toBe(false);
    } finally {
      await env.close();
    }
  }, 60_000);

  it("an incognito chat's alternative is incognito too (no saved memory, no memory of its own)", async () => {
    const env = await makeEnv();
    const { api, db, folder, finished } = env;
    try {
      const chat = (await api("POST", "/api/editor/chats", { folder, message: "edit app.js", modelId: "mock-editor-v1", incognito: true })).json.runId as string;
      await finished(chat);
      const alt = await finished((await api("POST", `/api/editor/chats/${chat}/alternatives`, { modelId: "mock-editor-alt-v1" })).json.runId);
      expect(alt.status).toBe("succeeded");
      expect(JSON.parse(alt.memory!)).toMatchObject({ incognito: true });
      expect(db.prepare(`SELECT COUNT(*) AS n FROM chat_memory WHERE root_id=?`).get(alt.id)).toEqual({ n: 0 });
      expect(db.prepare(`SELECT COUNT(*) AS n FROM chat_index WHERE run_id=?`).get(alt.id)).toEqual({ n: 0 });
    } finally {
      await env.close();
    }
  }, 40_000);
});

describe("A try that needs you", () => {
  it("shows its approval requests in the options (Deny lets it finish), and a try can be stopped without touching the turn", async () => {
    const env = await makeEnv();
    const { api, db, folder, finished } = env;
    const pending = (runId: string) =>
      waitFor(() => db.prepare(`SELECT id FROM approvals WHERE run_id=? AND status='pending'`).get(runId) as { id: number } | undefined, 20_000, `an approval request of ${runId}`);
    try {
      // "run app.js" → `node app.js`, which waits for your approval (Approve: Ask is the default).
      const chat = (await api("POST", "/api/editor/chats", { folder, message: "run app.js", modelId: "mock-editor-v1" })).json.runId as string;
      expect((await api("POST", `/api/editor/runs/${chat}/approvals/${(await pending(chat)).id}`, { decision: "denied" })).status).toBe(200);
      expect((await finished(chat)).status).toBe("succeeded");

      const altId = (await api("POST", `/api/editor/chats/${chat}/alternatives`, { modelId: "mock-editor-alt-v1" })).json.runId as string;
      await pending(altId);
      const shown = (await api("GET", `/api/editor/chats/${chat}/options`)).json.alternatives[0];
      expect(shown).toMatchObject({ runId: altId, status: "awaiting_approval" });
      expect(shown.approvals).toEqual([expect.objectContaining({ tool: "run_command", args: expect.objectContaining({ command: "node app.js" }) })]);
      expect((await api("POST", `/api/editor/runs/${altId}/approvals/${shown.approvals[0].id}`, { decision: "denied" })).status).toBe(200);
      expect((await finished(altId)).status).toBe("succeeded");
      expect((await api("GET", `/api/editor/chats/${chat}/options`)).json.alternatives[0].approvals).toEqual([]);

      // Stop a try that is still waiting: it ends cancelled, the turn is unchanged.
      const slowId = (await api("POST", `/api/editor/chats/${chat}/alternatives`, { modelId: "mock-editor-slow-v1" })).json.runId as string;
      await pending(slowId);
      expect((await api("POST", `/api/editor/runs/${slowId}/cancel`)).status).toBe(200);
      expect((await finished(slowId)).status).toBe("cancelled");
      expect(getRun(db, chat)).toMatchObject({ status: "succeeded", adopted_alt: null });
      // A cancelled try can still be listed but not used.
      expect((await api("GET", `/api/editor/chats/${chat}/options`)).json.alternatives.map((a: { status: string }) => a.status)).toEqual(["succeeded", "cancelled"]);
      expect((await api("POST", `/api/editor/chats/${chat}/adopt`, { runId: slowId })).status).toBe(409);
    } finally {
      await env.close();
    }
  }, 60_000);
});

describe("Second opinion and retry offers with scripted models", () => {
  it("a picked model reviews the changes read-only; same model reuses its result, another is a new review; no stronger scripted model", async () => {
    // The project's checks fail on the agent's version only (on the turn's original files they pass, so it's the agent's failure).
    const env = await makeEnv({ exitCode: (workspace) => (path.basename(workspace) === "original" ? 0 : 1) });
    const { api, db, folder, finished } = env;
    try {
      const chat = (await api("POST", "/api/editor/chats", { folder, message: "edit app.js", modelId: "mock-editor-v1" })).json.runId as string;
      const t1 = await finished(chat);
      expect(t1.status).toBe("checks_failed");
      expect((await api("GET", `/api/editor/chats/${chat}/options`)).json.escalation).toEqual({ available: false, reason: "Scripted demo models have no stronger version." });

      const folderBefore = hashes(folder);
      const copyBefore = hashes(t1.workspace);
      expect((await api("POST", `/api/editor/chats/${chat}/second-opinion`, {})).status).toBe(400);
      expect((await api("POST", `/api/editor/chats/${chat}/second-opinion`, { reviewer: "nope-1" })).status).toBe(404);
      expect((await api("POST", `/api/editor/chats/${chat}/second-opinion`, { reviewer: "gpt-5.4-mini" })).status).toBe(409); // OpenAI isn't connected
      const first = await api("POST", `/api/editor/chats/${chat}/second-opinion`, { reviewer: "mock-editor-alt-v1" });
      expect(first.status).toBe(202);
      expect(first.json).toMatchObject({ runId: chat, reviewer: "mock-editor-alt-v1", reused: false });
      const done = await waitFor(() => {
        const r = getReview(db, first.json.reviewId);
        return r && ["done", "failed"].includes(r.status) ? r : undefined;
      }, 20_000, "second opinion");
      expect(done).toMatchObject({ status: "done", reviewer: "mock-editor-alt-v1", source: "judge" });
      expect(["pass", "fail", "uncertain"]).toContain(done.verdict);

      // Same model on the same diff: its saved result. Another model: a new review.
      const again = await api("POST", `/api/editor/chats/${chat}/second-opinion`, { reviewer: "mock-editor-alt-v1" });
      expect(again.json).toMatchObject({ reviewId: first.json.reviewId, reused: true, status: "done" });
      const other = await api("POST", `/api/editor/chats/${chat}/second-opinion`, { reviewer: "mock-editor-slow-v1" });
      expect(other.json.reviewId).not.toBe(first.json.reviewId);
      await waitFor(() => getReview(db, other.json.reviewId)?.status === "done", 20_000, "second review");
      const shown = (await api("GET", `/api/editor/chats/${chat}/options`)).json;
      expect(shown.reviewedRunId).toBe(chat);
      expect(shown.reviews.map((r: { reviewer: string; status: string }) => [r.reviewer, r.status])).toEqual([
        ["mock-editor-alt-v1", "done"],
        ["mock-editor-slow-v1", "done"],
      ]);
      expect(shown.reviews[0].explanation).toBeTruthy();
      // Read-only: nothing was written to your folder or to the agent's copy.
      expect(hashes(folder)).toEqual(folderBefore);
      expect(hashes(t1.workspace)).toEqual(copyBefore);
    } finally {
      await env.close();
    }
  }, 60_000);
});

describe("Retry on a stronger model and a second opinion through fake provider HTTP", () => {
  it("offer with costs → one click → the next turn on the stronger model; the reviewer's provider alone gets the diff", async () => {
    const hasToolResult = (body: any) => JSON.stringify(body.messages ?? []).includes('"tool_result"');
    const http = {
      anthropic: new FakeHttp((req: RecordedRequest) => {
        if (req.body.model === "claude-haiku-5-5") return anthropicStream([{ text: ["partial…"] }], { stop: "max_tokens" });
        if (!hasToolResult(req.body)) return anthropicStream([{ tool: { id: "tu_1", name: "write_file", input: { path: "notes.txt", content: "from the stronger model\n" } } }]);
        return anthropicStream([{ text: ["Wrote ", "notes.txt."] }]);
      }),
      openai: new FakeHttp(() =>
        openaiResponse([oaiMessage('{"verdict": "pass", "explanation": "notes.txt is the file that was asked for.", "evidence": [{"file": "notes.txt", "note": "added"}]}')]),
      ),
    };
    process.env.ANTHROPIC_API_KEY = "sk-ant-m19-fake-4321"; // only Anthropic for now: the offer is deterministic
    const env = await makeEnv({ fetchFor: (p) => http[p as "anthropic" | "openai"].fetch });
    const { api, db, folder, finished } = env;
    try {
      const chat = (await api("POST", "/api/editor/chats", { folder, message: "create notes.txt", modelId: "claude-haiku-5-5" })).json.runId as string;
      const t1 = await finished(chat);
      expect(t1.status).toBe("failed");
      expect(t1.error).toMatch(/output limit/);

      const offer = (await api("GET", `/api/editor/chats/${chat}/options`)).json.escalation;
      expect(offer).toMatchObject({ available: true, trigger: "output_limit", to: "claude-sonnet-5-5", toTier: "standard" });
      expect(offer.maxFirstCallUsd).toBeGreaterThan(0);
      expect(offer.typicalCallUsd).toBeGreaterThan(0);
      expect((await api("POST", `/api/editor/chats/${chat}/escalate`, {})).status).toBe(400); // needs the explicit click
      const esc = await api("POST", `/api/editor/chats/${chat}/escalate`, { approved: true });
      expect(esc.status).toBe(202);
      expect(esc.json).toMatchObject({ modelId: "claude-sonnet-5-5", resumed: false });
      const t2 = await finished(esc.json.runId);
      expect(t2).toMatchObject({ status: "succeeded", model_id: "claude-sonnet-5-5", final_text: "Wrote notes.txt." });
      expect(db.prepare(`SELECT previous_id, message FROM chat_turns WHERE run_id=?`).get(t2.id)).toEqual({ previous_id: chat, message: "create notes.txt" });
      expect(read(t2.workspace, "notes.txt")).toBe("from the stronger model\n");
      expect((await api("GET", `/api/editor/chats/${chat}`)).json.turns).toHaveLength(2);
      expect((await api("GET", `/api/editor/chats/${chat}/options`)).json.escalation.available).toBe(false); // it worked

      // Second opinion from another provider: only OpenAI receives the diff, and only for this review.
      process.env.OPENAI_API_KEY = "sk-oai-m19-fake-1234";
      const policyBefore = getRun(db, t2.id)!.data_policy;
      const anthropicCalls = http.anthropic.requests.length;
      const asked = await api("POST", `/api/editor/chats/${chat}/second-opinion`, { reviewer: "gpt-5.4-mini" });
      expect(asked.status).toBe(202);
      const review = await waitFor(() => {
        const r = getReview(db, asked.json.reviewId);
        return r && ["done", "failed"].includes(r.status) ? r : undefined;
      }, 20_000, "second opinion");
      expect(review).toMatchObject({ status: "done", verdict: "pass", reviewer: "gpt-5.4-mini" });
      expect(http.openai.requests).toHaveLength(1);
      expect(http.openai.requests[0].body.model).toBe("gpt-5.4-mini");
      expect(http.openai.requests[0].rawBody).toContain("notes.txt");
      expect(http.anthropic.requests.length).toBe(anthropicCalls);
      expect(getRun(db, t2.id)!.data_policy).toBe(policyBefore);
      expect(fs.existsSync(path.join(folder, "notes.txt"))).toBe(false); // read-only
    } finally {
      await env.close();
      delete process.env.ANTHROPIC_API_KEY;
      delete process.env.OPENAI_API_KEY;
    }
  }, 60_000);
});
