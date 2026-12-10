import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as vscode from "vscode";
import type { RunbackApi } from "../../src/extension";

// Milestone 21: runs INSIDE a VS Code where Runback was installed from the .vsix (see ../runPackaged.ts).
// No Runback is running beforehand: the extension must start it by itself, connect, render the
// panel and run a scripted ($0) turn. The pids it started are written out so the runner can check
// they're gone after VS Code closes.

const ws = process.env.RUNBACK_TEST_WORKSPACE!;
const MARK = "// edited by mock-editor-v1";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(fn: () => T | Promise<T>, label: string, ms = 30_000, every = 150): Promise<NonNullable<T>> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() - start > ms) throw new Error(`Timed out (${ms} ms): ${label}`);
    await sleep(every);
  }
}

function inside(dir: string, p: string): boolean {
  const r = path.relative(dir, p);
  return !!r && !r.startsWith("..") && !path.isAbsolute(r);
}

export async function run(): Promise<void> {
  const ext = vscode.extensions.getExtension<RunbackApi>("local.runback");
  assert.ok(ext, "the installed extension is loaded");
  assert.ok(inside(process.env.RUNBACK_SMOKE_EXT_DIR!, ext!.extensionPath), `runs from its install folder, not the repository: ${ext!.extensionPath}`);
  console.log(`  installed at ${ext!.extensionPath}`);
  const c = (await ext!.activate()).controller;

  const seen = new Set<string>();
  const sub = c.onState((s) => seen.add(s.connection.state));
  await until(() => c.state.connection.state === "connected", `connected (last: ${c.state.connection.state}: ${c.state.connection.message ?? ""})`, 120_000, 100);
  sub.dispose();
  console.log(`  PASS started Runback by itself and connected (states seen: ${[...seen].join(" → ")})`);
  assert.ok(seen.has("starting"), "the panel showed that Runback was starting");

  const pids = c.startedPids;
  fs.writeFileSync(process.env.RUNBACK_SMOKE_PIDS!, JSON.stringify(pids));
  assert.equal(pids.length, 2, `a server and a worker were started: ${JSON.stringify(pids)}`);
  const blocked = Number(process.env.RUNBACK_SMOKE_BLOCKED_PORT);
  assert.ok(c.state.connection.port && c.state.connection.port !== blocked, `port ${blocked} was taken, so it retried on a free one (got ${c.state.connection.port})`);
  console.log(`  PASS port ${blocked} was taken: it retried and runs on port ${c.state.connection.port} (pids ${pids.join(", ")})`);

  await vscode.commands.executeCommand("runback.focus");
  await until(() => c.panelReadyAt !== null || c.panelErrors.length > 0, "the panel to report in", 30_000);
  assert.deepEqual(c.panelErrors, [], "panel errors");
  console.log("  PASS the chat panel renders (no script or render errors)");

  c.newChat();
  c.setModel("mock-editor-v1");
  const enabled = (c as unknown as { chipEnabled: Map<string, boolean> }).chipEnabled;
  for (const kind of ["selection", "activeFile", "problems", "git", "terminal"]) enabled.set(kind, false);
  await c.refreshChips();
  const runId = await c.send("edit app.js", { unsaved: "send" });
  assert.ok(runId, `send failed: ${c.state.error}`);
  await c.waitIdle(180_000);
  await c.refreshFiles();
  const file = c.state.changes?.files.find((f) => f.path === "app.js");
  assert.equal(file?.state, "ready", `app.js ready to apply (turn: ${c.state.chat?.turns.at(-1)?.status}, error: ${c.state.error})`);
  const r = await c.apply();
  assert.ok(r?.applied.includes("app.js"), JSON.stringify(r));
  assert.ok(fs.readFileSync(path.join(ws, "app.js"), "utf8").includes(MARK), "applied on disk");
  console.log(`  PASS a scripted turn ran on the auto-started Runback (${c.state.chat?.turns.at(-1)?.status}) and Apply wrote app.js`);
}
