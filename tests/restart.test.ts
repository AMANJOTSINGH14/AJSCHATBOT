import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { appPaths, repoRoot } from "../src/config";
import { SLOW_STEPS } from "../src/core/providers/mockScenarios";
import { enqueueRun } from "../src/server/runService";
import { getRun, listEvents, openDb } from "../src/store/db";
import { rmrf, tmpDir, waitFor, emptyProject } from "./helpers";

// Acceptance: restarting the worker resumes safely.
// The worker runs as a REAL separate process and is killed with SIGKILL
// (no shutdown handlers run), exactly like a crash.

const dataDir = tmpDir("hlab-restart-");
const db = openDb(appPaths(dataDir).dbFile);
const children: ChildProcess[] = [];

function spawnWorker(): ChildProcess {
  const child = spawn(process.execPath, ["--import", "tsx", path.join(repoRoot, "src/worker/index.ts")], {
    cwd: repoRoot,
    env: { ...process.env, HANDOFF_LAB_DATA_DIR: dataDir, HANDOFF_LAB_MOCK_DELAY_MS: "400" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", () => {});
  child.stderr?.on("data", (d) => process.stderr.write(`[worker stderr] ${d}`));
  children.push(child);
  return child;
}

afterAll(() => {
  for (const c of children) c.kill("SIGKILL");
  db.close();
  rmrf(dataDir);
});

describe("worker crash recovery (separate process, SIGKILL)", () => {
  it("re-queues the orphaned run and finishes it without duplicate or lost edits", async () => {
    const { runId, workspace } = enqueueRun(db, appPaths(dataDir), {
      task: "Count to six",
      source: emptyProject(),
      modelId: "mock-slow-v1",
    });

    const first = spawnWorker();
    // Let it complete a few edits, then kill it hard.
    await waitFor(() => listEvents(db, runId).filter((e) => e.type === "tool_result").length >= 3, 60_000, "3 tool results");
    const exited = new Promise((r) => first.once("exit", r));
    first.kill("SIGKILL");
    await exited;

    const orphaned = getRun(db, runId)!;
    expect(["running", "awaiting_approval"]).toContain(orphaned.status);
    const countAtCrash = fs.readFileSync(path.join(workspace, "progress.txt"), "utf8");
    expect(countAtCrash).toMatch(/^count: \d\n$/);

    spawnWorker();
    await waitFor(() => getRun(db, runId)!.status === "succeeded", 60_000, "run to succeed after restart");

    const run = getRun(db, runId)!;
    const events = listEvents(db, runId);
    const types = events.map((e) => e.type);
    expect(types).toContain("run_requeued");
    expect(types).toContain("run_resumed");
    expect(types.filter((t) => t === "worker_claimed")).toHaveLength(2);
    expect(types.filter((t) => t === "run_started")).toHaveLength(1);
    expect(run.attempts).toBe(2);

    // Every edit applied exactly once: the chain of dependent edits reached the end.
    expect(fs.readFileSync(path.join(workspace, "progress.txt"), "utf8")).toBe(`count: ${SLOW_STEPS}\n`);
    expect(run.final_text).toBe(`Done: counted to ${SLOW_STEPS} with 0 failed edit(s).`);
    expect(events.filter((e) => e.type === "tool_result").every((e) => e.payload.ok)).toBe(true);
  }, 120_000);
});
