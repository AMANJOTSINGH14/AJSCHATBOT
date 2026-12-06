import fs from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { appPaths } from "../src/config";
import { ConnectionStore } from "../src/connections/store";
import { effectiveVerdict, parseJudgeReply, runJudge, turnDiff } from "../src/core/changeReview";
import { runAgent, type RunEvent } from "../src/core/harness";
import { findModel } from "../src/core/models";
import { DEFAULT_SETTINGS, evaluatePermission } from "../src/core/policy";
import { MockJudge, mockJudgement } from "../src/core/providers/mockJudge";
import { ScriptedMockProvider } from "../src/core/providers/mock";
import { prepareRunDirs } from "../src/core/workspace";
import { createApp } from "../src/server/app";
import { requestReview } from "../src/server/reviewService";
import { enqueueRun } from "../src/server/runService";
import { getRun, listEvents, openDb, type Db } from "../src/store/db";
import { getReview, listReviews } from "../src/store/reviews";
import { reviewBeforeSave } from "../src/worker/changeReview";
import { startWorker, type WorkerHandle } from "../src/worker/worker";
import { emptyProject, FakeSandbox, rmrf, snapshot, tmpDir, waitFor } from "./helpers";

// Milestone 11: optional LLM review of a turn's file changes + file-edit safeguards.
// Everything here is deterministic: the scripted MockJudge (rule-based, labelled as such) and a fake
// Groq server that plays both the coding agent and the judge. No paid calls.

const NOTES = Array.from({ length: 10 }, (_, i) => `- note ${i + 1}: keep this`).join("\n") + "\n";

function dirs(files: Record<string, string>, after: Record<string, string | null>) {
  const tmp = tmpDir("hlab-review-");
  const src = path.join(tmp, "src");
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(src, f)), { recursive: true });
    fs.writeFileSync(path.join(src, f), c);
  }
  const { baseline, workspace } = prepareRunDirs(src, path.join(tmp, "run"));
  for (const [f, c] of Object.entries(after)) {
    if (c === null) fs.rmSync(path.join(workspace, f));
    else fs.writeFileSync(path.join(workspace, f), c);
  }
  return { tmp, baseline, workspace };
}

const BUDGET = { inputLimit: 100_000, outputReserve: 4_000, contextWindow: 104_000 };

describe("the judge (scripted MockJudge, evidence-based)", () => {
  it("catches an unrelated NOTES.md rewrite next to the requested one-word change", async () => {
    const d = dirs({ "app.js": "<h1>Hello</h1>\n", "NOTES.md": NOTES }, { "app.js": "<h1>Hi</h1>\n", "NOTES.md": "Notes.\n" });
    try {
      const judge = new MockJudge();
      const r = await runJudge({ provider: judge, pricing: { inputPerMTok: 0, outputPerMTok: 0 }, input: { request: "In app.js, change 'Hello' to 'Hi'.", diff: turnDiff(d.baseline, d.workspace), finalReply: "Changed 'Hello' to 'Hi' in app.js.", checks: [] }, budget: BUDGET, remainingUsd: 1, maxRetries: 0 });
      expect(r).toMatchObject({ ok: true, verdict: "fail" });
      if (!r.ok) throw new Error("unreachable");
      expect(r.explanation).toMatch(/NOTES\.md/);
      expect(r.evidence.some((e) => e.file === "NOTES.md")).toBe(true);
      expect(r.usage.calls).toBe(1);
      // The ONE request holds the evidence: instruction, actual diff, final reply, checks; no tools.
      const req = judge.received[0];
      expect(req.tools).toEqual([]);
      const user = req.messages.find((m) => m.role === "user") as { content: string };
      expect(user.content).toContain("<request>\nIn app.js, change 'Hello' to 'Hi'.\n</request>");
      expect(user.content).toContain("-- note 1: keep this"); // the removed NOTES.md line, from the real diff
      expect(user.content).toContain("<final_reply>\nChanged 'Hello' to 'Hi' in app.js.\n</final_reply>");
      expect(user.content).toContain("<checks>\nNo automated checks were recorded");
    } finally {
      rmrf(d.tmp);
    }
  });

  it("passes a one-word replacement that matches the request and the reply", async () => {
    const d = dirs({ "app.js": "<h1>Hello</h1>\n", "NOTES.md": NOTES }, { "app.js": "<h1>Hi</h1>\n" });
    try {
      const r = await runJudge({ provider: new MockJudge(), pricing: { inputPerMTok: 0, outputPerMTok: 0 }, input: { request: "In app.js, change 'Hello' to 'Hi'.", diff: turnDiff(d.baseline, d.workspace), finalReply: "Changed 'Hello' to 'Hi' in app.js.", checks: [] }, budget: BUDGET, remainingUsd: 1, maxRetries: 0 });
      expect(r).toMatchObject({ ok: true, verdict: "pass", evidence: [{ file: "app.js" }] });
    } finally {
      rmrf(d.tmp);
    }
  });

  it("flags a reply that claims changes the diff doesn't contain, and a requested change that is missing", () => {
    const diff = "diff --git a/app.js b/app.js\n--- a/app.js\n+++ b/app.js\n@@ -1,1 +1,1 @@\n-<h1>Hello</h1>\n+<h1>Hey</h1>\n";
    const content = (reply: string) => `<request>\nIn app.js, change 'Hello' to 'Hi'.\n</request>\n<diff truncated="false">\n${diff}\n</diff>\n<final_reply>\n${reply}\n</final_reply>\n<checks>\nNo automated checks were recorded for this turn.\n</checks>`;
    expect(mockJudgement(content("Changed 'Hello' to 'Hi' in app.js."))).toMatchObject({ verdict: "fail", explanation: expect.stringMatching(/not in the diff/) });
  });

  it("facts outrank the judge: a failed check makes a Pass a Fail; a shortened diff can't Pass; bad JSON is Uncertain", () => {
    expect(effectiveVerdict("pass", { failedChecks: ["npm test"], truncated: false })).toMatchObject({ effective: "fail", notes: [expect.stringMatching(/does not override a failed check/)] });
    expect(effectiveVerdict("pass", { failedChecks: [], truncated: true })).toMatchObject({ effective: "uncertain" });
    expect(effectiveVerdict("fail", { failedChecks: [], truncated: true }).effective).toBe("fail");
    expect(parseJudgeReply("Looks fine to me!")).toMatchObject({ verdict: "uncertain", parsed: false });
    expect(parseJudgeReply('```json\n{"verdict":"PASS","explanation":"ok","evidence":[{"file":"a.js","note":"x"},{"bad":1}]}\n```')).toMatchObject({ verdict: "pass", evidence: [{ file: "a.js", note: "x" }], parsed: true });
  });

  it("never sends a review that the turn's remaining spend can't cover", async () => {
    const d = dirs({ "app.js": "a\n" }, { "app.js": "b\n" });
    try {
      const judge = new MockJudge();
      const r = await runJudge({ provider: judge, pricing: { inputPerMTok: 1000, outputPerMTok: 1000 }, input: { request: "x", diff: turnDiff(d.baseline, d.workspace), finalReply: "", checks: [] }, budget: BUDGET, remainingUsd: 0.0001, maxRetries: 0 });
      expect(r).toMatchObject({ ok: false, kind: "budget", usage: { calls: 0 } });
      expect(judge.received).toHaveLength(0);
    } finally {
      rmrf(d.tmp);
    }
  });
});

describe("file-edit safeguards", () => {
  it("write_file on an existing file is a recoverable error; edit_file then makes the targeted change without asking", async () => {
    const d = dirs({ "NOTES.md": NOTES }, {});
    try {
      const events: RunEvent[] = [];
      let refused: unknown;
      const provider = new ScriptedMockProvider([
        () => ({ toolCalls: [{ name: "write_file", args: { path: "NOTES.md", content: "Notes.\n" } }] }),
        (_request, ctx) => {
          refused = ctx.lastToolResult;
          return { toolCalls: [{ name: "edit_file", args: { path: "NOTES.md", old_text: "note 3: keep this", new_text: "note 3: updated" } }] };
        },
        () => ({ toolCalls: [{ name: "write_file", args: { path: "NEW.md", content: "draft\n" } }] }),
        () => ({ toolCalls: [{ name: "write_file", args: { path: "NEW.md", content: "final\n" } }] }), // its own new file: allowed
        () => ({ text: "Done." }),
      ]);
      const out = await runAgent({ task: "Update note 3.", provider, workspaceRoot: d.workspace, constraints: { ledger: [], baselineRoot: d.baseline }, onEvent: (e) => events.push(e) });
      expect(refused).toMatchObject({ ok: false, output: expect.stringMatching(/already exists.*edit_file/s) });
      expect(out.status, out.error).toBe("succeeded");
      expect(fs.readFileSync(path.join(d.workspace, "NOTES.md"), "utf8")).toBe(NOTES.replace("note 3: keep this", "note 3: updated"));
      expect(fs.readFileSync(path.join(d.workspace, "NEW.md"), "utf8")).toBe("final\n");
      expect(events.filter((e) => e.type === "approval_requested")).toHaveLength(0); // the normal workflow never asks
    } finally {
      rmrf(d.tmp);
    }
  });

  it("a deliberate whole-file replacement is replace_file through the approval flow (denied → unchanged, approved → replaced)", async () => {
    expect(evaluatePermission({ id: "c", name: "replace_file", args: { path: "NOTES.md", content: "x", reason: "the format changed" } }, DEFAULT_SETTINGS)).toMatchObject({ decision: "ask", reason: expect.stringMatching(/WHOLE of "NOTES.md".*the format changed/) });
    expect(evaluatePermission({ id: "c", name: "edit_file", args: { path: "NOTES.md", old_text: "a", new_text: "b" } }, DEFAULT_SETTINGS).decision).toBe("allow");
    for (const decision of ["denied", "approved"] as const) {
      const d = dirs({ "NOTES.md": NOTES }, {});
      try {
        const provider = new ScriptedMockProvider([() => ({ toolCalls: [{ name: "replace_file", args: { path: "NOTES.md", content: "Fresh notes.\n", reason: "the user asked for new notes" } }] }), () => ({ text: "Done." })]);
        const asked: string[] = [];
        await runAgent({ task: "Rewrite NOTES.md from scratch.", provider, workspaceRoot: d.workspace, constraints: { ledger: [], baselineRoot: d.baseline }, approvals: { request: async (call) => (asked.push(call.name), decision) } });
        expect(asked).toEqual(["replace_file"]);
        expect(fs.readFileSync(path.join(d.workspace, "NOTES.md"), "utf8")).toBe(decision === "approved" ? "Fresh notes.\n" : NOTES);
      } finally {
        rmrf(d.tmp);
      }
    }
  });
});

describe("Team reviewer reuse and repaired diffs", () => {
  function teamRun(db: Db, data: string) {
    const paths = appPaths(data);
    const r = enqueueRun(db, paths, { task: "Rename add to sum in src/calc.js.", source: { kind: "fixture", name: "hello-service" }, modelId: "mock-explore-v1", dataPolicy: { allowedProviders: [] } });
    fs.writeFileSync(path.join(r.workspace, "CHANGED.md"), "the merged change\n");
    const hash = turnDiff(r.baseline, r.workspace).hash;
    const orchestration = { strategy: "team", review: { approve: true, issues: [], parsed: true }, reviewedDiffHash: hash, checks: [{ id: "existing", kind: "existing", label: "existing tests", status: "passed", detail: "ok", expected: "pass" }] };
    db.prepare("UPDATE runs SET status='succeeded', final_text='Done.', orchestration=? WHERE id=?").run(JSON.stringify(orchestration), r.runId);
    return r;
  }

  it("'Review changes' reuses a Team review of the same diff (no call); a diff changed afterwards (repair) gets a fresh judge review", () => {
    const data = tmpDir("hlab-team-review-");
    const db = openDb(":memory:");
    try {
      const r = teamRun(db, data);
      const first = requestReview(db, r.runId);
      expect(first).toMatchObject({ started: false, review: { source: "team_reviewer", status: "done", verdict: "pass", effective: "pass", calls: 0 } });
      expect(requestReview(db, r.runId).review.id).toBe(first.review.id); // same diff → same review
      fs.writeFileSync(path.join(r.workspace, "CHANGED.md"), "repaired after the review\n");
      const second = requestReview(db, r.runId);
      expect(second).toMatchObject({ started: true, review: { source: "judge", status: "queued", calls: 0 } });
      expect(listReviews(db, r.runId)).toHaveLength(2);
    } finally {
      db.close();
      rmrf(data);
    }
  });

  it("before saving: a valid Team review is reused with zero judge calls; after a repair the repaired diff is judged before publishing", async () => {
    const data = tmpDir("hlab-team-save-");
    const db = openDb(":memory:");
    try {
      const r = teamRun(db, data);
      const model = findModel("mock-explore-v1")!;
      const judge = new MockJudge();
      const ctx = (run = getRun(db, r.runId)!) => ({ db, run, model, judge, pricing: model.pricing, settings: DEFAULT_SETTINGS, remainingUsd: 1, signal: new AbortController().signal, emit: () => {}, status: "succeeded", workerId: "w1" });
      expect(await reviewBeforeSave(ctx())).toMatchObject({ publish: true });
      expect(judge.received).toHaveLength(0);
      fs.writeFileSync(path.join(r.workspace, "CHANGED.md"), "repaired after the review\n"); // the repair changed the diff
      const decision = await reviewBeforeSave(ctx());
      expect(judge.received).toHaveLength(1);
      expect("publish" in decision && decision.reviewId).toBeTruthy();
      expect(getReview(db, (decision as { reviewId: number }).reviewId)).toMatchObject({ source: "judge", status: "done", calls: 1 });
    } finally {
      db.close();
      rmrf(data);
    }
  });
});

// ---------------------------------------------------------------------------
// Through the app + worker. The "provider" is a fake Groq server: a tiny coding agent, and the judge
// (it answers change-review requests with the same rule-based judgement as the MockJudge).
// ---------------------------------------------------------------------------

const KEYS = ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GROQ_API_KEY"];
const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const k of KEYS) (savedEnv[k] = process.env[k]), delete process.env[k];
});
afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) (v === undefined ? delete process.env[k] : (process.env[k] = v));
});

const MODEL = "openai/gpt-oss-20b";
const TASK = "In app.js, change 'Hello' to 'Hi'.";

function fakeGroq() {
  let n = 0;
  const state = { careless: false, agentRequests: 0, judgeRequests: [] as Array<{ system: string; user: string; tools: unknown }>, hold: undefined as undefined | { hit: () => void; go: Promise<void> } };
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const answer = (message: Record<string, unknown>) =>
    json({ id: `c${++n}`, object: "chat.completion", created: 0, model: MODEL, choices: [{ index: 0, finish_reason: message.tool_calls ? "tool_calls" : "stop", message: { role: "assistant", content: null, ...message } }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } });
  const call = (name: string, args: Record<string, unknown>) => answer({ tool_calls: [{ id: `call_${++n}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
  const fetchFn = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    const msgs = body.messages as Array<{ role: string; content: string | null }>;
    if (String(msgs[0]?.content ?? "").startsWith("[Change review]")) {
      const user = String(msgs.find((m) => m.role === "user")?.content ?? "");
      state.judgeRequests.push({ system: String(msgs[0].content), user, tools: body.tools });
      return answer({ content: JSON.stringify(mockJudgement(user)) });
    }
    state.agentRequests++;
    const task = String(msgs.find((m) => m.role === "user" && !String(m.content).startsWith("[Chat history]"))?.content ?? "");
    const done = msgs.filter((m) => m.role === "tool").length;
    if (/Create app\.js/.test(task)) {
      const steps = [() => call("write_file", { path: "app.js", content: "<h1>Hello</h1>\n" }), () => call("write_file", { path: "NOTES.md", content: NOTES })];
      return steps[done]?.() ?? answer({ content: "Created app.js and NOTES.md." });
    }
    if (task === TASK) {
      const steps = [() => call("edit_file", { path: "app.js", old_text: "Hello", new_text: "Hi" })];
      // The careless agent also "tidies" NOTES.md: a targeted-looking edit that replaces the whole file.
      if (state.careless) steps.push(() => call("read_file", { path: "NOTES.md" }), () => call("edit_file", { path: "NOTES.md", old_text: NOTES.trimEnd(), new_text: "Notes." }));
      if (steps[done]) return steps[done]();
      if (state.hold) {
        const h = state.hold;
        state.hold = undefined;
        h.hit();
        await h.go;
      }
      return answer({ content: "Changed 'Hello' to 'Hi' in app.js." });
    }
    return answer({ content: "OK." });
  }) as typeof fetch;
  const hold = () => {
    let hit!: () => void;
    let release!: () => void;
    const reached = new Promise<void>((r) => (hit = r));
    const go = new Promise<void>((r) => (release = r));
    state.hold = { hit, go };
    return { reached, release };
  };
  return { fetchFn, state, hold };
}

async function startApp(dataDir: string, fetchFn: typeof fetch) {
  const paths = appPaths(dataDir);
  const db = openDb(paths.dbFile);
  new ConnectionStore(db, dataDir).saveKey("groq", "gsk_change_review_test_1");
  const sandbox = new FakeSandbox();
  const server: Server = createApp(db, paths, sandbox).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const worker: WorkerHandle = startWorker({ db, sandbox, pollMs: 20, dataDir, providerDeps: { fetchFor: () => fetchFn } });
  const post = async (url: string, body: unknown = {}) => {
    const res = await fetch(`${base}${url}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const done = (id: string) => waitFor(() => !["queued", "running"].includes(getRun(db, id)!.status) && getRun(db, id)!, 20_000, id);
  const detail = async (id: string) => (await fetch(`${base}/api/runs/${id}`)).json();
  return { db, post, done, detail, stop: async () => (await worker.stop(), server.close(), db.close()) };
}

const events = (db: Db, id: string, type: string) => listEvents(db, id).filter((e) => e.type === type).map((e) => e.payload);
const read = (dir: string, f: string) => fs.readFileSync(path.join(dir, f), "utf8");

async function withChat(fn: (app: Awaited<ReturnType<typeof startApp>>, agent: ReturnType<typeof fakeGroq>, folder: string, first: string) => Promise<void>) {
  const dataDir = tmpDir("hlab-cr-");
  const { outputDir: folder } = emptyProject();
  const agent = fakeGroq();
  const app = await startApp(dataDir, agent.fetchFn);
  try {
    const r = await app.post("/api/runs", { task: "Create app.js and NOTES.md.", source: { kind: "empty", outputDir: folder }, modelId: MODEL, settings: { orchestration: "direct" }, dataPolicy: { allowedProviders: ["groq"] } });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const first = await app.done(r.body.runId);
    expect(first.status, String(first.error)).toBe("succeeded");
    expect(read(folder, "NOTES.md")).toBe(NOTES);
    await fn(app, agent, folder, first.id);
  } finally {
    await app.stop();
    rmrf(dataDir);
    rmrf(path.dirname(folder));
  }
}

describe("change reviews through the app (fake Groq agent + judge)", () => {
  it("the default Direct turn makes zero judge calls and saves as before", async () => {
    await withChat(async (app, agent, folder, first) => {
      const r = await app.post(`/api/runs/${first}/messages`, { message: TASK });
      const turn = await app.done(r.body.runId);
      expect(turn.status).toBe("succeeded");
      expect(agent.state.judgeRequests).toHaveLength(0);
      expect(listReviews(app.db, turn.id)).toHaveLength(0);
      expect(turn.review_before_save).toBe(0);
      expect(turn.save_state).toBeNull();
      expect(read(folder, "app.js")).toBe("<h1>Hi</h1>\n");
      expect(events(app.db, turn.id, "change_review_started")).toHaveLength(0);
    });
  });

  it("Review before saving: an unrelated NOTES.md rewrite is caught, nothing is saved, the user decides; a queued message waits for that decision", async () => {
    await withChat(async (app, agent, folder, first) => {
      agent.state.careless = true;
      const before = snapshot(folder);
      const agentBefore = agent.state.agentRequests;
      const r = await app.post(`/api/runs/${first}/messages`, { message: TASK, reviewBeforeSave: true });
      const turn = await app.done(r.body.runId);
      expect(turn.status).toBe("succeeded");
      expect(turn.review_before_save).toBe(1);
      // One judge request through the run's own Groq connection, holding the real evidence.
      expect(agent.state.judgeRequests).toHaveLength(1);
      const j = agent.state.judgeRequests[0];
      expect(j.user).toContain(`<request>\n${TASK}\n</request>`);
      expect(j.user).toMatch(/modified NOTES\.md/);
      expect(j.user).toContain("-- note 1: keep this");
      expect(j.user).toContain("<final_reply>\nChanged 'Hello' to 'Hi' in app.js.\n</final_reply>");
      expect(j.tools ?? []).toEqual([]);
      expect(events(app.db, turn.id, "provider_transmission").length).toBe(agent.state.agentRequests - agentBefore + 1);
      // Verdict + nothing published.
      const [review] = listReviews(app.db, turn.id);
      expect(review).toMatchObject({ trigger: "before_save", source: "judge", status: "done", verdict: "fail", effective: "fail", calls: 1, input_tokens: 100, output_tokens: 10 });
      expect(review.explanation).toMatch(/NOTES\.md/);
      expect(snapshot(folder)).toEqual(before);
      expect(JSON.parse(turn.save_state!)).toMatchObject({ state: "held", reviewId: review.id });
      // Counted in the turn's totals (agent calls + the judge call).
      expect(turn.model_calls).toBe(agent.state.agentRequests - agentBefore + 1);
      expect(turn.cost_usd).toBeGreaterThan(0);
      // Proposed changes still has both files; the detail view shows the verdict for this exact diff.
      const d = await app.detail(turn.id);
      expect(d.changes.map((c: { path: string }) => c.path)).toEqual(["NOTES.md", "app.js"]);
      expect(d.reviews[0]).toMatchObject({ diff_hash: d.diffHash, effective: "fail" });
      expect(d.saveState).toMatchObject({ state: "held" });
      // A message sent now waits for the decision (and asks for its own review).
      const q = await app.post(`/api/runs/${turn.id}/messages`, { message: "Thanks. Add a footer.", reviewBeforeSave: true });
      expect(q.status).toBe(202);
      await new Promise((res) => setTimeout(res, 200));
      expect(app.db.prepare("SELECT COUNT(*) AS n FROM chat_turns WHERE previous_id=?").get(turn.id)).toEqual({ n: 0 });
      // "Keep unsaved": folder untouched, the queued message goes out with ITS own review flag.
      expect((await app.post(`/api/runs/${turn.id}/keep-unsaved`)).status).toBe(200);
      expect(snapshot(folder)).toEqual(before);
      const nextId = await waitFor(() => app.db.prepare("SELECT run_id FROM chat_turns WHERE previous_id=?").get(turn.id) as { run_id: string } | undefined, 20_000, "queued turn");
      const next = await app.done(nextId.run_id);
      expect(next.review_before_save).toBe(1);
      expect(read(next.baseline, "NOTES.md")).toBe(NOTES); // starts from the folder, which kept the user's notes
    });
  });

  it("Review before saving: a one-word change passes; a VS Code edit made during the run survives the Pass; unrelated agent changes are saved", async () => {
    await withChat(async (app, agent, folder, first) => {
      const hold = agent.hold();
      const r = await app.post(`/api/runs/${first}/messages`, { message: TASK, reviewBeforeSave: true });
      await hold.reached; // the agent has edited app.js and is about to reply
      fs.writeFileSync(path.join(folder, "app.js"), "<h1>Hello from VS Code</h1>\n"); // saved by the user meanwhile
      hold.release();
      const turn = await app.done(r.body.runId);
      const [review] = listReviews(app.db, turn.id);
      expect(review).toMatchObject({ verdict: "pass", effective: "pass" });
      expect(read(folder, "app.js")).toBe("<h1>Hello from VS Code</h1>\n"); // the user's version is kept
      expect(read(folder, "NOTES.md")).toBe(NOTES);
      expect(events(app.db, turn.id, "saved_to_folder")[0]).toMatchObject({ conflicts: ["app.js"], reviewId: review.id });
      expect(JSON.parse(getReview(app.db, review.id)!.notes!)).toEqual([expect.stringMatching(/except app\.js.*your version was kept/)]);
      expect(JSON.parse(turn.save_state!)).toMatchObject({ state: "saved", result: { conflicts: ["app.js"] } });
      const d = await app.detail(turn.id);
      expect(d.changes.map((c: { path: string }) => c.path)).toEqual(["app.js"]); // the agent's version stays in Proposed changes

      // An unrelated agent change is published normally after a Pass.
      const r2 = await app.post(`/api/runs/${turn.id}/messages`, { message: "Create app.js and NOTES.md.", reviewBeforeSave: true });
      const t2 = await app.done(r2.body.runId);
      expect(t2.status).toBe("succeeded");
    });
  });

  it("'Review changes' after the reply is read-only, runs once despite double clicks, and shows the saved verdict afterwards", async () => {
    await withChat(async (app, agent, folder, first) => {
      agent.state.careless = true;
      const r = await app.post(`/api/runs/${first}/messages`, { message: TASK });
      const turn = await app.done(r.body.runId);
      const disk = () => ({ folder: snapshot(folder), workspace: snapshot(turn.workspace), baseline: snapshot(turn.baseline) });
      const before = disk();
      const callsBefore = turn.model_calls;
      // Double click / reload: two requests at once → one review, one call.
      const [a, b] = await Promise.all([app.post(`/api/runs/${turn.id}/review`), app.post(`/api/runs/${turn.id}/review`)]);
      expect([a.status, b.status].sort()).toEqual([200, 202]);
      expect(a.body.review.id).toBe(b.body.review.id);
      const done = await waitFor(() => getReview(app.db, a.body.review.id)!.status === "done" && getReview(app.db, a.body.review.id)!, 20_000, "review");
      expect(done).toMatchObject({ trigger: "after_reply", verdict: "fail", calls: 1 });
      expect(agent.state.judgeRequests).toHaveLength(1);
      expect(disk()).toEqual(before); // read-only: nothing on disk changed
      expect(getRun(app.db, turn.id)!.save_state).toBeNull();
      expect(getRun(app.db, turn.id)!.model_calls).toBe(callsBefore + 1);
      // Asking again shows the saved verdict: no new call.
      const again = await app.post(`/api/runs/${turn.id}/review`);
      expect(again).toMatchObject({ status: 200, body: { started: false, review: { id: done.id, status: "done" } } });
      expect(agent.state.judgeRequests).toHaveLength(1);
    });
  });

  it("a delayed save after a held review keeps the user's own edits (conflict) and writes the rest", async () => {
    await withChat(async (app, agent, folder, first) => {
      agent.state.careless = true;
      const r = await app.post(`/api/runs/${first}/messages`, { message: TASK, reviewBeforeSave: true });
      const turn = await app.done(r.body.runId);
      expect(JSON.parse(turn.save_state!).state).toBe("held");
      fs.writeFileSync(path.join(folder, "NOTES.md"), `${NOTES}- my own note\n`); // edited in VS Code before deciding
      const saved = await app.post(`/api/runs/${turn.id}/save-changes`);
      expect(saved.status).toBe(200);
      expect(saved.body).toMatchObject({ written: ["app.js"], conflicts: ["NOTES.md"] });
      expect(read(folder, "app.js")).toBe("<h1>Hi</h1>\n");
      expect(read(folder, "NOTES.md")).toBe(`${NOTES}- my own note\n`);
      expect(JSON.parse(getRun(app.db, turn.id)!.save_state!)).toMatchObject({ state: "saved", delayed: true });
      expect((await app.post(`/api/runs/${turn.id}/save-changes`)).status).toBe(409); // decided once
    });
  });

  it("Just chat and turns without file changes are never reviewed; the toggle is refused where nothing is saved automatically", async () => {
    const data = tmpDir("hlab-cr-none-");
    const db = openDb(":memory:");
    try {
      const paths = appPaths(data);
      const chat = enqueueRun(db, paths, { task: "Hi", source: { kind: "chat" }, modelId: "mock-chat-v1", dataPolicy: { allowedProviders: [] } });
      db.prepare("UPDATE runs SET status='succeeded' WHERE id=?").run(chat.runId);
      expect(() => requestReview(db, chat.runId)).toThrow(/Just chat/);
      const fixture = enqueueRun(db, paths, { task: "Look around.", source: { kind: "fixture", name: "hello-service" }, modelId: "mock-explore-v1", dataPolicy: { allowedProviders: [] } });
      db.prepare("UPDATE runs SET status='succeeded' WHERE id=?").run(fixture.runId);
      expect(() => requestReview(db, fixture.runId)).toThrow(/changed no files/);
      expect(() => enqueueRun(db, paths, { task: "Fix it.", source: { kind: "fixture", name: "hello-service" }, modelId: "mock-explore-v1", reviewBeforeSave: true })).toThrow(/only to Empty-folder projects/);
      expect(listReviews(db, chat.runId)).toHaveLength(0);
    } finally {
      db.close();
      rmrf(data);
    }
  });
});
