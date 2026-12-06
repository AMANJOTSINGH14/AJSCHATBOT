import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { appPaths } from "../src/config";
import { DockerSandbox, type Sandbox } from "../src/sandbox/docker";
import { createApp } from "../src/server/app";
import { enqueueRun } from "../src/server/runService";
import { getRun, listEvents, openDb, type Db } from "../src/store/db";
import { listApprovals } from "../src/store/queue";
import { startWorker, type WorkerHandle } from "../src/worker/worker";
import { FakeSandbox, FIXTURES, rmrf, snapshot, tmpDir, waitFor, emptyProject } from "./helpers";

// Integration tests: HTTP API + SQLite queue + in-process worker.

beforeAll(() => {
  process.env.HANDOFF_LAB_MOCK_DELAY_MS = "20";
});

interface Env {
  db: Db;
  base: string;
  dataDir: string;
  worker?: WorkerHandle;
  startWorker(sandbox?: Sandbox): WorkerHandle;
  api<T = any>(method: string, url: string, body?: unknown): Promise<{ status: number; body: T }>;
  close(): Promise<void>;
}

const envs: Env[] = [];
afterEach(async () => {
  for (const e of envs.splice(0)) await e.close();
});

async function makeEnv(sandbox: Sandbox = new FakeSandbox()): Promise<Env> {
  const dataDir = tmpDir("hlab-worker-");
  const paths = appPaths(dataDir);
  const db = openDb(paths.dbFile);
  const server = createApp(db, paths, sandbox).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const env: Env = {
    db,
    base,
    dataDir,
    startWorker(sb = sandbox) {
      env.worker = startWorker({ db, sandbox: sb, pollMs: 25 });
      return env.worker;
    },
    async api(method, url, body) {
      const res = await fetch(base + url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, body: text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text };
    },
    async close() {
      await env.worker?.stop();
      server.close();
      db.close();
      rmrf(dataDir);
    },
  };
  envs.push(env);
  return env;
}

const status = (db: Db, id: string) => getRun(db, id)?.status;
const waitForStatus = (db: Db, id: string, want: string, ms = 20_000) =>
  waitFor(() => status(db, id) === want, ms, `run ${id} to be ${want} (is ${status(db, id)})`);

describe("durable background runs", () => {
  it("keeps running with no browser attached; reopening shows the full state", async () => {
    const env = await makeEnv();
    env.startWorker();
    const created = await env.api("POST", "/api/runs", {
      task: "Write notes",
      source: { kind: "fixture", name: "hello-service" },
      modelId: "mock-explore-v1",
    });
    expect(created.status).toBe(201);
    const { runId } = created.body;

    // No client is polling. The worker finishes on its own.
    await waitForStatus(env.db, runId, "succeeded");

    // "Reopen the browser": a fresh request shows everything that happened.
    const list = await env.api("GET", "/api/runs");
    expect(list.body.map((r: any) => r.id)).toContain(runId);
    const detail = await env.api("GET", `/api/runs/${runId}`);
    const types = detail.body.events.map((e: any) => e.type);
    expect(types.slice(0, 6)).toEqual(["run_queued", "route_decided", "worker_claimed", "strategy_decided", "run_started", "context_gathered"]);
    expect(types.at(-1)).toBe("run_finished");
    expect(detail.body.changes.map((c: any) => c.path)).toEqual(["NOTES.md"]);
    expect(detail.body.changes[0].patch).toContain("+++ b/NOTES.md");

    const patch = await env.api("GET", `/api/runs/${runId}/patch`);
    expect(patch.body).toContain("diff --git a/NOTES.md b/NOTES.md");
  });

  it("a DENIED write leaves the original files unchanged (acceptance)", async () => {
    const env = await makeEnv();
    env.startWorker();
    const fixtureBefore = snapshot(path.join(FIXTURES, "hello-service"));
    const { body } = await env.api("POST", "/api/runs", {
      task: "Change the greeting",
      source: { kind: "fixture", name: "hello-service" },
      modelId: "mock-approval-v1",
      settings: { writePolicy: "ask" },
    });
    const runId = body.runId;

    // Deny every approval the run asks for (edit greet.js, CI file, npm install).
    for (let i = 0; i < 3; i++) {
      const pending = await waitFor(() => listApprovals(env.db, runId).find((a) => a.status === "pending"), 15_000, "approval");
      expect(status(env.db, runId)).toBe("awaiting_approval");
      const res = await env.api("POST", `/api/approvals/${pending.id}`, { decision: "denied" });
      expect(res.status).toBe(200);
    }
    await waitForStatus(env.db, runId, "succeeded");

    const run = getRun(env.db, runId)!;
    expect(listApprovals(env.db, runId).map((a) => [a.tool, a.status])).toEqual([
      ["edit_file", "denied"],
      ["write_file", "denied"],
      ["run_command", "denied"],
    ]);
    expect(snapshot(run.workspace)).toEqual(fixtureBefore); // agent copy unchanged
    expect(snapshot(path.join(FIXTURES, "hello-service"))).toEqual(fixtureBefore); // original unchanged
    expect((await env.api("GET", `/api/runs/${runId}`)).body.changes).toEqual([]);
    expect(run.final_text).toMatch(/edit_file: NOT done/);
  });

  it("an approved write is applied to the copy only", async () => {
    const env = await makeEnv();
    env.startWorker();
    const { body } = await env.api("POST", "/api/runs", {
      task: "Change the greeting",
      source: { kind: "fixture", name: "hello-service" },
      modelId: "mock-approval-v1",
      settings: { writePolicy: "ask" },
    });
    const decisions = ["approved", "denied", "denied"];
    for (const decision of decisions) {
      const p = await waitFor(() => listApprovals(env.db, body.runId).find((a) => a.status === "pending"), 15_000, "approval");
      await env.api("POST", `/api/approvals/${p.id}`, { decision });
    }
    await waitForStatus(env.db, body.runId, "succeeded");
    const detail = (await env.api("GET", `/api/runs/${body.runId}`)).body;
    expect(detail.changes.map((c: any) => c.path)).toEqual(["src/greet.js"]);
    expect(fs.readFileSync(path.join(FIXTURES, "hello-service/src/greet.js"), "utf8")).toContain("Hello");
  });

  it("cancels running and queued runs", async () => {
    const env = await makeEnv();
    process.env.HANDOFF_LAB_MOCK_DELAY_MS = "150";
    try {
      // Queued (no worker yet): cancelled immediately.
      const q = enqueueRun(env.db, appPaths(env.dataDir), { task: "x", source: emptyProject(), modelId: "mock-slow-v1" });
      expect((await env.api("POST", `/api/runs/${q.runId}/cancel`)).body.result).toBe("cancelled");
      expect(status(env.db, q.runId)).toBe("cancelled");

      env.startWorker();
      const r = enqueueRun(env.db, appPaths(env.dataDir), { task: "x", source: emptyProject(), modelId: "mock-slow-v1" });
      await waitFor(() => listEvents(env.db, r.runId).some((e) => e.type === "tool_result"), 15_000, "first tool result");
      expect((await env.api("POST", `/api/runs/${r.runId}/cancel`)).body.result).toBe("requested");
      await waitForStatus(env.db, r.runId, "cancelled");
      // The worker never claimed the queued-then-cancelled run.
      expect(listEvents(env.db, q.runId).some((e) => e.type === "worker_claimed")).toBe(false);
    } finally {
      process.env.HANDOFF_LAB_MOCK_DELAY_MS = "20";
    }
  });

  it("a pending approval survives a worker restart and is not duplicated", async () => {
    const env = await makeEnv();
    const w1 = env.startWorker();
    const { runId } = enqueueRun(env.db, appPaths(env.dataDir), {
      task: "x",
      source: { kind: "fixture", name: "hello-service" },
      modelId: "mock-approval-v1",
      settings: { writePolicy: "ask" },
    });
    const first = await waitFor(() => listApprovals(env.db, runId)[0], 15_000, "approval");
    await w1.stop(); // graceful stop: run is re-queued
    expect(status(env.db, runId)).toBe("queued");

    // Decide while no worker is running, then start a new worker.
    await env.api("POST", `/api/approvals/${first.id}`, { decision: "approved" });
    env.startWorker();
    for (let i = 0; i < 2; i++) {
      const p = await waitFor(() => listApprovals(env.db, runId).find((a) => a.status === "pending"), 15_000, "approval");
      await env.api("POST", `/api/approvals/${p.id}`, { decision: "denied" });
    }
    await waitForStatus(env.db, runId, "succeeded");
    expect(listApprovals(env.db, runId)).toHaveLength(3);
    const types = listEvents(env.db, runId).map((e) => e.type);
    expect(types).toContain("run_interrupted");
    expect(types).toContain("run_resumed");
    expect(fs.readFileSync(path.join(getRun(env.db, runId)!.workspace, "src/greet.js"), "utf8")).toContain("Hi, ${name}!");
  });

  it("fails a run that keeps crashing its worker instead of looping forever", async () => {
    const env = await makeEnv();
    const { runId } = enqueueRun(env.db, appPaths(env.dataDir), { task: "x", source: emptyProject(), modelId: "mock-explore-v1" });
    env.db.prepare(`UPDATE runs SET attempts = 5 WHERE id = ?`).run(runId);
    env.startWorker();
    await waitForStatus(env.db, runId, "failed");
    expect(getRun(env.db, runId)!.error).toMatch(/crash loop/);
  });
});

describe("sources", () => {
  it("accepts empty folders and local folders; rejects bad paths", async () => {
    const env = await makeEnv();
    env.startWorker();
    // An empty project needs a save folder before the chat starts; none, relative, or non-empty is refused.
    const noFolder = await env.api("POST", "/api/runs", { task: "start", source: { kind: "empty" }, modelId: "mock-explore-v1" });
    expect(noFolder.status).toBe(400);
    expect(noFolder.body.error).toMatch(/Choose the folder/);
    expect((await env.api("POST", "/api/runs", { task: "x", source: { kind: "empty", outputDir: "relative/dir" }, modelId: "mock-explore-v1" })).status).toBe(400);
    const used = tmpDir("hlab-used-");
    fs.writeFileSync(path.join(used, "keep.txt"), "mine");
    expect((await env.api("POST", "/api/runs", { task: "x", source: { kind: "empty", outputDir: used }, modelId: "mock-explore-v1" })).body.error).toMatch(/not empty/);
    expect((await env.api("POST", "/api/runs", { task: "x", source: { kind: "empty", outputDir: path.join(env.dataDir, "p") }, modelId: "mock-explore-v1" })).body.error).toMatch(/data directory/);
    rmrf(used);

    const project = emptyProject();
    expect(fs.existsSync(project.outputDir)).toBe(false);
    const empty = await env.api("POST", "/api/runs", { task: "start", source: project, modelId: "mock-explore-v1" });
    expect(fs.existsSync(project.outputDir)).toBe(true); // created when the chat starts
    await waitForStatus(env.db, empty.body.runId, "succeeded");
    expect((await env.api("GET", `/api/runs/${empty.body.runId}`)).body.changes.map((c: any) => c.path)).toEqual(["NOTES.md"]);
    // The finished turn is saved into the chosen folder.
    expect(fs.readFileSync(path.join(project.outputDir, "NOTES.md"), "utf8")).toBe(fs.readFileSync(path.join(getRun(env.db, empty.body.runId)!.workspace, "NOTES.md"), "utf8"));
    expect(listEvents(env.db, empty.body.runId).find((e) => e.type === "saved_to_folder")?.payload).toMatchObject({ written: ["NOTES.md"], conflicts: [] });
    rmrf(path.dirname(project.outputDir));

    const local = tmpDir("hlab-local-");
    try {
      fs.writeFileSync(path.join(local, "main.py"), "print('hi')\n");
      const before = snapshot(local);
      const r = await env.api("POST", "/api/runs", { task: "notes", source: { kind: "path", path: local }, modelId: "mock-explore-v1" });
      await waitForStatus(env.db, r.body.runId, "succeeded");
      expect(snapshot(local)).toEqual(before); // the user's folder is never written
      expect(fs.readFileSync(path.join(getRun(env.db, r.body.runId)!.workspace, "NOTES.md"), "utf8")).toContain("- main.py");
    } finally {
      rmrf(local);
    }

    expect((await env.api("POST", "/api/runs", { task: "x", source: { kind: "path", path: "relative/dir" }, modelId: "mock-explore-v1" })).status).toBe(400);
    expect((await env.api("POST", "/api/runs", { task: "x", source: { kind: "path", path: env.dataDir }, modelId: "mock-explore-v1" })).body.error).toMatch(/data directory/);
    expect((await env.api("POST", "/api/runs", { task: "", source: emptyProject(), modelId: "mock-explore-v1" })).status).toBe(400);
    expect((await env.api("POST", "/api/runs", { task: "x", source: emptyProject(), modelId: "gpt-nope" })).status).toBe(400);
  });

  it("a Local folder or Empty-folder path that doesn't exist (or isn't a folder) is refused clearly, before and on send; no chat is created", async () => {
    const env = await makeEnv();
    const base = tmpDir("hlab-missing-");
    try {
      const file = path.join(base, "notes.txt");
      fs.writeFileSync(file, "a file, not a folder");
      const before = (env.db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n;
      const cases: Array<[unknown, RegExp]> = [
        [{ kind: "path", path: path.join(base, "no-such-repo") }, /Folder not found: .*no-such-repo/],
        [{ kind: "path", path: file }, /Folder not found: .*notes\.txt/],
        [{ kind: "path", path: "" }, /must be absolute/],
        [{ kind: "empty", outputDir: path.join(base, "missing-parent", "my-app") }, /parent folder does not exist: .*missing-parent/],
        [{ kind: "empty", outputDir: file }, /Not a folder: .*notes\.txt/],
        [{ kind: "empty", outputDir: "   " }, /Choose the folder/],
      ];
      for (const [source, message] of cases) {
        // The pre-send check (what the UI shows while typing) and the send itself give the same clear reason.
        const preview = await env.api("POST", "/api/route/preview", { task: "x", source, modelId: "mock-explore-v1" });
        expect(preview.status, JSON.stringify(source)).toBe(400);
        expect(preview.body.error).toMatch(message);
        const sent = await env.api("POST", "/api/runs", { task: "x", source, modelId: "mock-explore-v1" });
        expect(sent.status, JSON.stringify(source)).toBe(400);
        expect(sent.body.error).toMatch(message);
      }
      expect((env.db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n).toBe(before); // nothing half-made
      expect(fs.existsSync(path.join(base, "missing-parent"))).toBe(false); // and no folders created
    } finally {
      rmrf(base);
    }
  });
});

const docker = new DockerSandbox();
const dockerStatus = await docker.status();

describe.skipIf(!dockerStatus.available)("end to end with the real Docker sandbox", () => {
  it("runs failing tests, patches the bug, and verifies with a passing test run", async () => {
    const env = await makeEnv(docker);
    env.startWorker(docker);
    const { body } = await env.api("POST", "/api/runs", {
      task: "Fix the failing test",
      source: { kind: "fixture", name: "buggy-calculator" },
      modelId: "mock-fix-tests-v1",
    });
    await waitForStatus(env.db, body.runId, "succeeded", 120_000);
    const run = getRun(env.db, body.runId)!;
    expect(run.final_text).toBe("Fixed: add() now adds, and the test suite passes in the sandbox.");
    const results = listEvents(env.db, body.runId).filter((e) => e.type === "tool_result" && e.payload.name === "run_command");
    expect(results.map((e) => e.payload.ok)).toEqual([false, true]);
    const detail = (await env.api("GET", `/api/runs/${body.runId}`)).body;
    expect(detail.changes.map((c: any) => c.path)).toEqual(["src/calc.js"]);
    expect(fs.readFileSync(path.join(FIXTURES, "buggy-calculator/src/calc.js"), "utf8")).toContain("a - b");
  }, 150_000);
});
