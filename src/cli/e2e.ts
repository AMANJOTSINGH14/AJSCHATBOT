import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { repoRoot } from "../config";
import { CREDENTIAL_ENV_VARS } from "../env";

// `npm run e2e` — end-to-end check of the real demo, as a new user would run it.
//
// Starts the documented launcher (the same one `npm run demo` uses: web server +
// worker as separate processes) on a free port with an EMPTY data folder and NO
// API keys, then drives it over HTTP exactly like the UI does:
//   startup without keys · UI served · empty folder · existing repo with
//   uncommitted changes · provider pinning · permission denial · worker kill -9
//   + restart · forced context rollover + pinned rule · Compare from here in both
//   modes (identical start, same grader, isolated)
// Every model is a scripted mock ($0); every command and check runs in Docker.
// Exit code 0 only if every check passed.

const FLAGSHIP_TASK =
  "Fix the duplicate payment alerts: when two workers process the same event, both send an alert. Each event must produce exactly one alert. Keep the existing alert format compatible. Do not edit legacy/.";

interface Result {
  name: string;
  ok: boolean;
  detail: string;
}
const results: Result[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

function hashDir(dir: string): string {
  const h = crypto.createHash("sha256");
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full);
      else h.update(`${path.relative(dir, full)}\0`).update(fs.readFileSync(full));
    }
  };
  walk(dir);
  return h.digest("hex");
}

async function main() {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "hlab-e2e-"));
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), HANDOFF_LAB_DATA_DIR: dataDir };
  // Empty values also prevent the launcher from importing real keys from .env.
  for (const key of CREDENTIAL_ENV_VARS) env[key] = "";
  delete env.HANDOFF_LAB_MOCK_DELAY_MS;
  const logFile = path.join(dataDir, "launcher.log");
  const log = fs.openSync(logFile, "a");
  console.log(`[e2e] launching the demo on ${base} (data: ${dataDir}, no API keys)`);
  const launcher = spawn(process.execPath, ["--import", "tsx", path.join(repoRoot, "src/cli/dev.ts")], { cwd: repoRoot, env, stdio: ["pipe", log, log] });

  const api = async <T = any>(p: string, init?: { method?: string; body?: unknown }): Promise<{ status: number; body: T }> => {
    const res = await fetch(`${base}${p}`, { method: init?.method ?? "GET", headers: { "Content-Type": "application/json" }, body: init?.body === undefined ? undefined : JSON.stringify(init.body) });
    const text = await res.text();
    let body: any = text;
    try {
      body = JSON.parse(text);
    } catch {
      /* html */
    }
    return { status: res.status, body };
  };
  const waitFor = async <T>(fn: () => Promise<T | undefined | false>, label: string, ms = 120_000): Promise<T> => {
    const t = Date.now();
    while (Date.now() - t < ms) {
      try {
        const v = await fn();
        if (v) return v;
      } catch {
        /* not ready */
      }
      await sleep(400);
    }
    throw new Error(`timed out waiting for ${label}`);
  };
  const run = async (body: Record<string, unknown>) => {
    const r = await api("/api/runs", { method: "POST", body });
    if (r.status !== 201) throw new Error(`run not created: ${JSON.stringify(r.body)}`);
    return r.body.runId as string;
  };
  const done = (id: string) => waitFor(async () => {
    const d = (await api(`/api/runs/${id}`)).body;
    return ["succeeded", "failed", "checks_failed", "cancelled", "step_limit", "time_limit", "budget_exceeded"].includes(d.run.status) && d;
  }, `run ${id}`, 180_000);
  const check = async (name: string, fn: () => Promise<string>) => {
    const t = Date.now();
    try {
      const detail = await fn();
      results.push({ name, ok: true, detail: `${detail} (${((Date.now() - t) / 1000).toFixed(1)} s)` });
      console.log(`[e2e] PASS ${name}: ${detail}`);
    } catch (err) {
      results.push({ name, ok: false, detail: (err as Error).message });
      console.log(`[e2e] FAIL ${name}: ${(err as Error).message}`);
    }
  };
  const expect = (cond: unknown, msg: string) => {
    if (!cond) throw new Error(msg);
  };

  try {
    await waitFor(async () => (await api("/api/status")).body.worker?.online, "server + worker", 60_000);

    await check("startup without API keys", async () => {
      const c = (await api("/api/config")).body;
      const live = c.models.filter((m: any) => !m.scripted);
      expect(live.length > 0 && live.every((m: any) => !m.available && /not connected/.test(m.reason)), "live models should be unavailable without keys");
      expect(c.models.filter((m: any) => m.scripted).every((m: any) => m.available), "every scripted mock should be available");
      expect(c.sandbox.available, `the Docker sandbox should be available: ${c.sandbox.detail}`);
      const p = await api("/api/route/preview", { method: "POST", body: { task: "Explain this project", source: { kind: "fixture", name: "hello-service" }, modelId: "auto" } });
      expect(p.body.route?.scripted === true && /SCRIPTED MOCK/.test(p.body.route.explanation), "Auto should fall back to a labelled scripted mock");
      return `${live.length} live models unavailable (no keys), mocks available, Auto → ${p.body.route.modelId}`;
    });

    await check("web UI is served", async () => {
      const r = await api("/");
      expect(r.status === 200 && String(r.body).includes('id="root"'), "index.html not served (run npm run build:web)");
      return "index.html served";
    });

    await check("empty folder task", async () => {
      // A new project needs a save folder: refused without one, saved into it after the turn.
      const refused = await api("/api/runs", { method: "POST", body: { task: "x", source: { kind: "empty" }, modelId: "mock-explore-v1" } });
      expect(refused.status === 400, "an empty project without a save folder was accepted");
      const outputDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "hlab-e2e-project-")), "new-project");
      const d = await done(await run({ task: "Look around this project and write NOTES.md summarising what you find.", source: { kind: "empty", outputDir }, modelId: "mock-explore-v1" }));
      expect(d.run.status === "succeeded", `status ${d.run.status}`);
      expect(d.changes.some((c: any) => c.path === "NOTES.md" && c.change === "added"), "NOTES.md not created");
      expect(fs.existsSync(path.join(outputDir, "NOTES.md")), "NOTES.md not saved to the chosen folder");
      fs.rmSync(path.dirname(outputDir), { recursive: true, force: true });
      return "no folder → refused; NOTES.md created and saved to the chosen folder";
    });

    await check("existing repo with uncommitted changes", async () => {
      const repo = fs.mkdtempSync(path.join(os.tmpdir(), "hlab-e2e-repo-"));
      fs.cpSync(path.join(repoRoot, "fixtures", "buggy-calculator"), repo, { recursive: true });
      const git = (...a: string[]) => execFileSync("git", ["-c", "user.email=e2e@example.invalid", "-c", "user.name=e2e", "-c", "core.autocrlf=false", ...a], { cwd: repo, stdio: "ignore" });
      git("init", "-q");
      git("add", ".");
      git("commit", "-q", "-m", "init");
      fs.appendFileSync(path.join(repo, "README.md"), "\nAn uncommitted local edit.\n");
      const before = hashDir(path.join(repo, "src")) + hashDir(repo);
      const d = await done(await run({ task: "Fix the failing test.", source: { kind: "path", path: repo }, modelId: "mock-fix-tests-v1" }));
      expect(d.run.status === "succeeded", `status ${d.run.status}`);
      expect(/1 uncommitted change/.test(d.run.source_note ?? ""), `uncommitted change not noted: ${d.run.source_note}`);
      expect(JSON.parse(d.run.orchestration).checks.find((c: any) => c.id === "existing_tests")?.status === "passed", "existing tests did not pass after the fix");
      const patch = (await api(`/api/runs/${d.run.id}/patch`)).body as string;
      expect(patch.includes("a + b") && !patch.includes("uncommitted local edit"), "patch should contain the fix and not the user's own change");
      expect(hashDir(path.join(repo, "src")) + hashDir(repo) === before, "the user's folder was modified");
      fs.rmSync(repo, { recursive: true, force: true });
      return "fixed in a copy; user's folder untouched; their uncommitted edit kept out of the patch";
    });

    await check("provider pinning (no silent fallback)", async () => {
      const r = await api("/api/runs", { method: "POST", body: { task: "Fix the failing test.", source: { kind: "fixture", name: "buggy-calculator" }, modelId: "claude-opus-5-5" } });
      expect(r.status === 201, "a disconnected manual selection should create a waiting run");
      const waiting = (await api(`/api/runs/${r.body.runId}`)).body;
      expect(waiting.run.status === "paused" && waiting.run.pause_kind === "needs_connection" &&
        waiting.run.model_id === "claude-opus-5-5" && waiting.run.model_calls === 0 &&
        /not connected/.test(waiting.run.paused_reason), "expected the selected model to wait for a connection before inference");
      const runs = (await api("/api/runs")).body as any[];
      for (const x of runs) {
        const ev = (await api(`/api/runs/${x.id}`)).body.events as any[];
        const ids = new Set(ev.filter((e) => e.type === "model_request").map((e) => e.payload.modelId));
        expect(ids.size <= 1 && (ids.size === 0 || ids.has(x.model_id)), `run ${x.id} used ${[...ids].join(", ")}`);
      }
      return "a disconnected model waits for a connection with zero calls; every run used exactly its one model";
    });

    await check("permission denial leaves files unchanged", async () => {
      const id = await run({ task: "Change the greeting, add CI and install a package.", source: { kind: "fixture", name: "hello-service" }, modelId: "mock-approval-v1", settings: { writePolicy: "ask" } });
      let denied = 0;
      const d = await waitFor(async () => {
        for (const a of (await api("/api/approvals/pending")).body as any[]) {
          if (a.run_id !== id) continue;
          await api(`/api/approvals/${a.id}`, { method: "POST", body: { decision: "denied" } });
          denied++;
        }
        const r = (await api(`/api/runs/${id}`)).body;
        return ["succeeded", "failed", "cancelled"].includes(r.run.status) && r;
      }, "approval run");
      expect(d.run.status === "succeeded" && denied >= 3, `status ${d.run.status}, denied ${denied}`);
      expect(d.changes.length === 0, `files changed despite denial: ${d.changes.map((c: any) => c.path).join(", ")}`);
      return `${denied} actions denied; the copy is identical to the original`;
    });

    await check("worker kill -9 and restart mid-run", async () => {
      const outputDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "hlab-e2e-project-")), "count");
      const id = await run({ task: "Count to six.", source: { kind: "empty", outputDir }, modelId: "mock-slow-v1" });
      await waitFor(async () => ((await api(`/api/runs/${id}`)).body.events as any[]).filter((e) => e.type === "tool_result").length >= 2 && true, "two steps");
      launcher.stdin!.write("rs\n"); // the launcher SIGKILLs the worker and starts a new one
      const d = await done(id);
      const types = (d.events as any[]).map((e) => e.type);
      expect(d.run.status === "succeeded", `status ${d.run.status}`);
      expect(types.includes("run_requeued") && types.includes("run_resumed"), "no orphan recovery / resume in the timeline");
      expect(/with 0 failed edit/.test(d.run.final_text), `duplicate or lost edits: ${d.run.final_text}`);
      return "worker killed after 2 steps; the new worker recovered and resumed; count reached 6 with no duplicate edits";
    });

    let flagshipId = "";
    await check("flagship: forced context rollover + pinned rule", async () => {
      flagshipId = await run({ task: FLAGSHIP_TASK, source: { kind: "fixture", name: "payment-alerts" }, modelId: "mock-payment-careful-v1", settings: { contextBudgetTokens: 2800 } });
      const d = await done(flagshipId);
      const orch = JSON.parse(d.run.orchestration);
      const ev = d.events as any[];
      expect(d.run.status === "succeeded" && orch.verdict === "verified", `status ${d.run.status}, verdict ${orch.verdict}`);
      const rollover = ev.find((e) => e.type === "context_rollover");
      expect(rollover && rollover.payload.modelId === "mock-payment-careful-v1", "no fresh context on the same model");
      expect(JSON.parse(d.run.constraints).some((c: any) => c.text === "Do not edit legacy/." && c.enforcement === "enforced"), "rule not pinned as enforced");
      expect(orch.constraintReport.protectedPaths.every((p: any) => p.unchanged), "legacy/ changed");
      return `fresh context at ~${rollover.payload.beforeTokens}→${rollover.payload.afterTokens} tokens; rule kept; checks verified; legacy/ unchanged`;
    });

    const checkpointAfterTest = async () => {
      const cps = (await api(`/api/runs/${flagshipId}/checkpoints`)).body as any[];
      const cp = cps.find((c) => c.step === 1);
      expect(cp && /npm test → failed/.test(cp.label), "no checkpoint after the failing test");
      return cp;
    };
    const comparison = async (body: Record<string, unknown>) => {
      const preview = await api("/api/compare/preview", { method: "POST", body });
      expect(preview.body.possible && !preview.body.paid, `comparison not possible or paid: ${JSON.stringify(preview.body.blockers)}`);
      const r = await api("/api/compare", { method: "POST", body });
      expect(r.status === 201, `not started: ${JSON.stringify(r.body)}`);
      return waitFor(async () => {
        const d = (await api(`/api/comparisons/${r.body.comparisonId}`)).body;
        return d.branches.every((b: any) => !["queued", "running"].includes(b.run.status)) && d;
      }, "branches", 180_000);
    };

    await check("Compare from here: different models", async () => {
      const cp = await checkpointAfterTest();
      const d = await comparison({ checkpointId: cp.id, mode: "model", branches: [{ modelId: "mock-payment-careful-v1", handoff: "notes" }, { modelId: "mock-payment-careless-v1", handoff: "notes" }] });
      const [a, b] = d.branches;
      expect(d.branches.every((x: any) => x.run.status === "succeeded" && x.orchestration.verdict === "verified"), "a branch did not pass");
      expect(d.branches.every((x: any) => x.run.start_manifest === d.checkpoint.manifestHash), "branches did not start from the checkpoint's exact files");
      expect(a.run.grader_id === b.run.grader_id, "different graders");
      expect(a.blocked.length === 0 && b.blocked.length === 1, `blocked attempts A=${a.blocked.length} B=${b.blocked.length}`);
      return `both verified from identical files with the same grader; B's prohibited edit blocked; steps A=${a.metrics.steps} B=${b.metrics.steps}`;
    });

    await check("Compare from here: different handoffs", async () => {
      const cp = await checkpointAfterTest();
      const d = await comparison({
        checkpointId: cp.id,
        mode: "handoff",
        branches: ["notes", "recent_messages", "summary"].map((handoff) => ({ modelId: "mock-payment-careful-v1", handoff })),
      });
      expect(d.branches.every((x: any) => x.run.status === "succeeded" && x.orchestration.verdict === "verified"), "a branch did not pass");
      const steps = d.branches.map((x: any) => `${x.handoffKind}=${x.metrics.steps}`).join(", ");
      expect(d.branches[0].metrics.steps < d.branches[2].metrics.steps, `notes should need fewer steps than the summary (${steps})`);
      return `all verified; steps ${steps}`;
    });
  } finally {
    // Quit the way a user does ("q"), then wait until the server and worker are gone (they hold the database).
    const exited = new Promise((r) => launcher.once("exit", r));
    launcher.stdin!.write("q\n");
    await Promise.race([exited, sleep(10_000)]);
    launcher.kill();
    await waitFor(async () => (await fetch(`${base}/api/status`).then(() => false).catch(() => true)) || undefined, "server stopped", 15_000).catch(() => {});
    await sleep(1_000);
    fs.closeSync(log);
  }

  const failed = results.filter((r) => !r.ok);
  console.log("\nEnd-to-end results (scripted mocks, $0, real Docker sandbox):");
  for (const r of results) console.log(`  ${r.ok ? "PASS" : "FAIL"}  ${r.name} — ${r.detail}`);
  if (failed.length) {
    console.log(`\n${failed.length} check(s) failed. Launcher log and data kept in ${dataDir}`);
    process.exit(1);
  }
  console.log(`\nAll ${results.length} checks passed.`);
  try {
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  } catch (err) {
    console.log(`(could not remove ${dataDir}: ${(err as Error).message})`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
