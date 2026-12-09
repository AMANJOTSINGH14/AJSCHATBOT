import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import * as vscode from "vscode";
import type { Controller } from "../../src/controller";
import type { Progress } from "../../src/engine";
import type { RunbackApi } from "../../src/extension";

// Milestone 17: runs INSIDE a real VS Code (see ../runTest.ts) against a real Runback server and
// worker. Every model is scripted ($0). Each test prints PASS/FAIL; any failure fails the run.

const ws = process.env.RUNBACK_TEST_WORKSPACE!;
const MARK = "// edited by mock-editor-v1";
const ORIGINAL: Record<string, string> = {};
const uri = (rel: string) => vscode.Uri.file(path.join(ws, rel));
const disk = (rel: string) => fs.readFileSync(path.join(ws, rel), "utf8");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let c: Controller;

async function until<T>(fn: () => T | Promise<T>, label: string, ms = 30_000): Promise<NonNullable<T>> {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v as NonNullable<T>;
    if (Date.now() - start > ms) throw new Error(`Timed out (${ms} ms): ${label}`);
    await sleep(150);
  }
}

function withTimeout<T>(p: Thenable<T>, ms: number): Promise<T | "timeout"> {
  return Promise.race([Promise.resolve(p), sleep(ms).then(() => "timeout" as const)]);
}

/** No editor context in the messages: the scripted model edits every file name it sees. */
async function noChips(): Promise<void> {
  const enabled = (c as unknown as { chipEnabled: Map<string, boolean> }).chipEnabled;
  for (const kind of ["selection", "activeFile", "problems", "git"]) enabled.set(kind, false);
  await c.refreshChips();
}

async function start(message: string, model: string, commands: "computer" | "docker" = "docker"): Promise<string> {
  c.newChat();
  c.setModel(model);
  await c.setCommands(commands);
  await noChips();
  const id = await c.send(message, { unsaved: "send" });
  assert.ok(id, `send failed: ${c.state.error}`);
  return id!;
}

async function snapshotTaken(runId: string): Promise<void> {
  await until(async () => {
    const p = await c.client!.get<Progress>(`/api/editor/runs/${runId}/progress?afterSeq=0`);
    return p.events.some((e) => e.type === "editor_snapshot");
  }, "the turn's snapshot", 60_000);
}

async function finish(): Promise<void> {
  await c.waitIdle(120_000);
  await c.refreshFiles();
}

/** Docs only (`npm run ext:test -- --screenshots`): show the panel, then ask the runner to capture the window. */
async function shot(name: string): Promise<void> {
  const dir = process.env.RUNBACK_TEST_SCREENSHOTS;
  if (!dir) return;
  await vscode.commands.executeCommand("runback.focus");
  await sleep(1200);
  fs.writeFileSync(path.join(dir, `${name}.request`), "");
  await until(() => fs.existsSync(path.join(dir, `${name}.done`)), `screenshot ${name}`, 20_000);
}

/** The run's first run_command result: ok and its output. */
async function commandResult(runId: string): Promise<{ ok: boolean; output: string } | undefined> {
  const p = await c.client!.get<Progress>(`/api/editor/runs/${runId}/progress?afterSeq=0`);
  const e = p.events.find((x) => x.type === "tool_result" && (x.payload as { name?: string }).name === "run_command");
  return e ? { ok: Boolean((e.payload as { ok?: boolean }).ok), output: String((e.payload as { output?: string }).output ?? "") } : undefined;
}

const stateOf = (rel: string) => c.state.changes?.files.find((f) => f.path === rel)?.state;

async function editor(rel: string): Promise<vscode.TextEditor> {
  return vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri(rel)), { preview: false });
}

/** Back to the starting project: no unsaved edits, original files on disk, no extra files. */
async function reset(): Promise<void> {
  for (const doc of vscode.workspace.textDocuments.filter((d) => d.isDirty && d.uri.scheme === "file")) {
    await vscode.window.showTextDocument(doc);
    await vscode.commands.executeCommand("workbench.action.files.revert");
  }
  await vscode.commands.executeCommand("workbench.action.closeAllEditors");
  for (const [rel, text] of Object.entries(ORIGINAL)) fs.writeFileSync(path.join(ws, rel), text);
  for (const extra of ["notes.txt", "data.bin"]) fs.rmSync(path.join(ws, extra), { force: true });
  // Documents VS Code still holds in memory reload from disk asynchronously: wait for that.
  await until(() => vscode.workspace.textDocuments.every((d) => d.uri.scheme !== "file" || !ORIGINAL[path.basename(d.uri.fsPath)] || d.getText() === ORIGINAL[path.basename(d.uri.fsPath)]), "documents reloaded", 10_000);
}

const tests: Array<[string, () => Promise<void>]> = [
  [
    "the chat panel itself loads and renders (no script or render errors)",
    async () => {
      await vscode.commands.executeCommand("runback.focus");
      await until(() => c.panelReadyAt !== null || c.panelErrors.length > 0, "the panel to report in", 20_000);
      assert.deepEqual(c.panelErrors, [], "panel errors");
      assert.ok(c.panelReadyAt);
    },
  ],
  [
    "connects to the running Runback with the token from engine.json",
    async () => {
      await until(() => c.state.connection.state === "connected", "connected");
      assert.equal(c.state.folder && fs.realpathSync.native(c.state.folder), ws);
      await until(() => c.state.docker !== null, "Docker status", 10_000);
      assert.ok(c.state.docker!.available, `Docker is needed for these tests: ${c.state.docker!.detail}`);
    },
  ],
  [
    "clean Apply of two files: one edit, both on disk; then undo",
    async () => {
      await start("edit app.js and lib.js", "mock-editor-v1");
      await finish();
      assert.equal(stateOf("app.js"), "ready");
      assert.equal(stateOf("lib.js"), "ready");
      assert.ok(!disk("app.js").includes(MARK), "nothing changes in your folder before Apply");
      await shot("vscode-0-changes-ready");
      const r = await c.apply();
      assert.deepEqual([...r!.applied].sort(), ["app.js", "lib.js"]);
      assert.ok(disk("app.js").includes(MARK) && disk("lib.js").includes(MARK), "both saved to disk");
      assert.equal(stateOf("app.js"), "applied");
      assert.equal(c.state.tested?.comparison?.match, true, "after a full Apply your saved files match what was tested");
      assert.match(c.statusItem.text, /mock-editor-v1 · \$0\.0000 · chat \$0\.0000 · .*commands: Docker/, "status bar: model, turn cost, chat cost, where commands run");

      // Undo: press Ctrl+Z once in app.js. Does VS Code undo the whole Apply (both files)?
      await editor("app.js");
      const res = await withTimeout(vscode.commands.executeCommand("undo"), 8_000);
      await sleep(500);
      const doc = (rel: string) => vscode.workspace.textDocuments.find((d) => d.uri.fsPath === uri(rel).fsPath);
      const appUndone = doc("app.js")?.getText() === ORIGINAL["app.js"];
      const libUndone = doc("lib.js") ? doc("lib.js")!.getText() === ORIGINAL["lib.js"] : false;
      console.log(`    UNDO: one Ctrl+Z in app.js → app.js ${appUndone ? "undone" : "NOT undone"}, lib.js ${libUndone ? "undone" : "not undone"}${res === "timeout" ? " (the undo command did not return within 8 s: a confirmation dialog?)" : ""}`);
      assert.ok(appUndone, "Ctrl+Z restores the file you pressed it in");
      if (!libUndone) {
        await editor("lib.js");
        await withTimeout(vscode.commands.executeCommand("undo"), 8_000);
        await sleep(300);
        assert.equal(doc("lib.js")?.getText(), ORIGINAL["lib.js"], "Ctrl+Z in lib.js restores lib.js");
      }
      await reset();
    },
  ],
  [
    "KEY: you edit app.js during the run and leave it unsaved; Apply keeps your text and says what was tested",
    async () => {
      const runId = await start("edit app.js and lib.js then run the tests", "mock-editor-slow-v1");
      await snapshotTaken(runId);
      const ed = await editor("app.js");
      await ed.edit((b) => b.insert(new vscode.Position(0, 0), "// my unsaved line\n"));
      assert.ok(ed.document.isDirty);
      const mine = ed.document.getText();
      await shot("vscode-1-live-progress");
      await finish();
      assert.equal(stateOf("app.js"), "unsaved", "app.js shows as a conflict with unsaved edits");
      assert.equal(stateOf("lib.js"), "ready");
      const r = await c.apply();
      assert.deepEqual(r!.applied, ["lib.js"], "the other file is applied");
      assert.deepEqual(r!.conflicts.map((x) => x.path), ["app.js"], "app.js is left untouched");
      assert.equal(ed.document.getText(), mine, "your unsaved text is exactly as you left it");
      assert.ok(ed.document.isDirty, "and still unsaved");
      assert.equal(disk("app.js"), ORIGINAL["app.js"], "nothing written to app.js on disk");
      assert.ok(!ed.document.getText().includes("<<<<<<<"), "no conflict markers");
      // What was tested: the agent's version, which your saved files no longer match (app.js).
      const t = c.state.tested!;
      assert.ok(t.tested, "a tested record exists");
      assert.equal(t.tested!.kind, "agent");
      assert.equal(t.tested!.verdict, "verified", `checks: ${JSON.stringify(t.tested!.checks)}`);
      assert.equal(t.comparison!.match, false);
      assert.deepEqual(t.comparison!.differ, ["app.js"]);
      assert.deepEqual(t.unsaved, ["app.js"], "your unsaved app.js is named as not compared");
      await shot("vscode-2-conflict-kept-and-tested");
      // The conflict's two diffs: the agent's change and yours, both from the turn's start.
      const activeDiff = () => vscode.window.tabGroups.activeTabGroup.activeTab?.input;
      await c.openDiff("app.js", "agent");
      const agentDiff = await until(() => (activeDiff() instanceof vscode.TabInputTextDiff ? (activeDiff() as vscode.TabInputTextDiff) : null), "agent diff");
      assert.match(agentDiff.original.path, /^\/base\//);
      assert.match(agentDiff.modified.path, /^\/agent\//);
      assert.ok((await vscode.workspace.openTextDocument(agentDiff.modified)).getText().includes(MARK));
      await c.openDiff("app.js", "yours");
      const yoursDiff = await until(() => {
        const i = activeDiff();
        return i instanceof vscode.TabInputTextDiff && i.modified.scheme === "file" ? i : null;
      }, "your diff");
      assert.equal(yoursDiff.modified.fsPath, uri("app.js").fsPath);
      assert.equal(ed.document.getText(), mine, "opening diffs changes nothing");
      await reset();
    },
  ],
  [
    "Auto Save on: your saved edit during the run is a conflict, never merged or overwritten",
    async () => {
      const cfg = vscode.workspace.getConfiguration("files");
      await cfg.update("autoSave", "afterDelay", vscode.ConfigurationTarget.Global);
      await cfg.update("autoSaveDelay", 100, vscode.ConfigurationTarget.Global);
      try {
        const runId = await start("edit app.js", "mock-editor-slow-v1");
        await snapshotTaken(runId);
        const ed = await editor("app.js");
        await ed.edit((b) => b.insert(new vscode.Position(0, 0), "// mine, auto-saved\n"));
        await until(() => !ed.document.isDirty, "auto save", 10_000);
        const mine = disk("app.js");
        await finish();
        assert.equal(stateOf("app.js"), "conflict");
        const r = await c.apply();
        assert.deepEqual(r!.conflicts.map((x) => x.path), ["app.js"]);
        await sleep(500); // give Auto Save a chance to write anything it would
        assert.equal(disk("app.js"), mine, "your saved file is unchanged");
        assert.ok(!disk("app.js").includes("<<<<<<<"), "no conflict markers on disk");
      } finally {
        await cfg.update("autoSave", "off", vscode.ConfigurationTarget.Global);
        await cfg.update("autoSaveDelay", undefined, vscode.ConfigurationTarget.Global);
      }
      await reset();
    },
  ],
  [
    "new file that you created meanwhile is a conflict; binary files are never applied",
    async () => {
      const runId = await start("create notes.txt and add a binary file", "mock-editor-slow-v1");
      await snapshotTaken(runId);
      fs.writeFileSync(path.join(ws, "notes.txt"), "my notes\n");
      await finish();
      assert.equal(stateOf("notes.txt"), "conflict");
      assert.equal(stateOf("data.bin"), "not_applicable");
      const r = await c.apply();
      assert.deepEqual(r!.conflicts.map((x) => x.path), ["notes.txt"]);
      assert.deepEqual(r!.notApplied.map((x) => x.path), ["data.bin"]);
      assert.equal(disk("notes.txt"), "my notes\n");
      assert.ok(!fs.existsSync(path.join(ws, "data.bin")));
      await reset();
    },
  ],
  [
    "a new file is created by Apply when nothing is in the way",
    async () => {
      await start("create notes.txt", "mock-editor-v1");
      await finish();
      assert.equal(stateOf("notes.txt"), "ready");
      const r = await c.apply();
      assert.deepEqual(r!.created, ["notes.txt"]);
      assert.match(disk("notes.txt"), /created by mock-editor-v1/);
      await reset();
    },
  ],
  [
    "Re-run checks on my saved files: $0, no model, tested = yours, matches",
    async () => {
      await start("edit lib.js", "mock-editor-v1");
      await finish();
      const runId = await c.recheck();
      assert.ok(runId, c.state.error ?? "recheck failed");
      await c.waitIdle(120_000);
      await c.refreshFiles();
      const t = c.state.tested!;
      assert.equal(t.tested?.kind, "yours");
      assert.equal(t.tested?.verdict, "verified", JSON.stringify(t.tested?.checks));
      assert.equal(t.comparison?.match, true);
      const turn = c.state.chat!.turns.at(-1)!;
      assert.ok(turn.checkOnly && turn.cost_usd === 0);
      await reset();
    },
  ],
  [
    "Run on this computer: the panel asks, Approve runs it with your tools; Deny doesn't; another run can't decide it",
    async () => {
      const first = await start("run app.js", "mock-editor-v1", "computer");
      assert.equal(c.state.chat!.commands, "computer");
      const a = await until(() => c.state.live?.approvals[0], "an approval in the panel", 60_000);
      assert.equal(a.summary, "node app.js");
      assert.match(a.reason, /this computer/);
      assert.match(c.statusItem.text, /commands: this computer/);
      await shot("vscode-3-approval");
      await assert.rejects(c.client!.post(`/api/editor/runs/not-this-run/approvals/${a.id}`, { decision: "approved" }), /not found/i);
      await c.decide(a.id, "approved");
      await c.waitIdle(120_000);
      const ran = await commandResult(first);
      assert.ok(ran?.ok, `node app.js ran: ${JSON.stringify(ran)}`);
      assert.match(ran!.output, /on this computer/);
      assert.match(ran!.output, /^3$/m, "app.js printed lib.add(1, 2)");
      assert.equal(c.state.chat!.turns.at(-1)!.status, "succeeded");

      const second = await start("run app.js", "mock-editor-v1", "computer");
      const b = await until(() => c.state.live?.approvals[0], "the second approval", 60_000);
      await c.decide(b.id, "denied");
      await c.waitIdle(120_000);
      assert.notEqual((await commandResult(second))?.ok, true, "the command did not run");
      await reset();
    },
  ],
  [
    "Approve: Auto runs everything without asking; switching to Auto approves what is waiting",
    async () => {
      // Auto from the start: the command runs and nothing is ever shown to approve.
      c.newChat();
      c.setModel("mock-editor-v1");
      await c.setCommands("computer");
      await c.setAutoApprove(true);
      assert.equal(c.state.autoApprove, true);
      await noChips();
      const auto = await c.send("run app.js", { unsaved: "send" });
      assert.ok(auto, `send failed: ${c.state.error}`);
      await until(() => c.state.chat?.autoApprove === true, "the chat records Auto", 30_000);
      assert.match(c.statusItem.text, /approve: auto/);
      await c.waitIdle(120_000);
      const ran = await commandResult(auto!);
      assert.ok(ran?.ok, `node app.js ran without asking: ${JSON.stringify(ran)}`);
      assert.match(ran!.output, /^3$/m);
      assert.equal(c.state.live?.approvals.length ?? 0, 0);

      // Ask, then switch to Auto while the approval card is showing: it goes ahead without a click.
      await c.setAutoApprove(false);
      const asked = await start("run app.js", "mock-editor-v1", "computer");
      await until(() => c.state.live?.approvals[0], "an approval in the panel (Ask)", 60_000);
      await c.setAutoApprove(true);
      await c.waitIdle(120_000);
      assert.ok((await commandResult(asked))?.ok, "approved by switching to Auto");
      await c.setAutoApprove(false);
      await reset();
    },
  ],
  [
    "Run in Docker: one container for the reply; approved command runs there",
    async () => {
      const runId = await start("run app.js", "mock-editor-v1", "docker");
      const a = await until(() => c.state.live?.approvals[0], "an approval in the panel", 60_000);
      assert.match(a.reason, /Docker container/);
      await c.decide(a.id, "approved");
      await c.waitIdle(120_000);
      const ran = await commandResult(runId);
      assert.ok(ran?.ok, `node app.js ran: ${JSON.stringify(ran)}`);
      assert.match(ran!.output, /in Docker/);
      assert.match(ran!.output, /^3$/m);
      await reset();
    },
  ],
  [
    "Stop cancels a running reply",
    async () => {
      await start("edit app.js and lib.js", "mock-editor-slow-v1");
      await until(() => c.state.live?.status === "running", "running");
      await c.stop();
      await c.waitIdle(60_000);
      assert.equal(c.state.chat!.turns.at(-1)!.status, "cancelled");
      assert.equal(disk("app.js"), ORIGINAL["app.js"]);
    },
  ],
  [
    "Start Runback opens a visible terminal in Runback's own folder",
    async () => {
      const term = await c.start("echo runback-start-test");
      assert.ok(term);
      assert.equal(term!.name, "Runback");
      const cwd = (term!.creationOptions as vscode.TerminalOptions).cwd;
      assert.equal(typeof cwd === "string" ? cwd : cwd?.fsPath, process.env.RUNBACK_ENGINE_PATH);
      term!.dispose();
    },
  ],
  [
    "the panel warns when the worker stops during a run",
    async () => {
      await start("edit app.js and lib.js", "mock-editor-slow-v1");
      await until(() => c.state.live?.status === "running", "running");
      process.kill(Number(process.env.RUNBACK_TEST_WORKER_PID), "SIGKILL");
      await until(() => c.state.live?.stuck || c.state.live?.workerOffline, "stuck / worker-offline warning", 30_000);
      console.log(`    stuck=${c.state.live?.stuck} workerOffline=${c.state.live?.workerOffline}`);
    },
  ],
];

export async function run(): Promise<void> {
  for (const rel of ["app.js", "lib.js", "lib.test.js", "package.json"]) ORIGINAL[rel] = disk(rel);
  const ext = vscode.extensions.getExtension<RunbackApi>("local.runback");
  assert.ok(ext, "the extension is loaded");
  c = (await ext!.activate()).controller;
  await vscode.commands.executeCommand("runback.focus"); // render the real panel too
  let failed = 0;
  for (const [name, fn] of tests) {
    const t0 = Date.now();
    try {
      await fn();
      console.log(`  PASS ${name} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
    } catch (err) {
      failed++;
      console.log(`  FAIL ${name}\n    ${(err as Error).stack ?? err}\n    panel state: ${JSON.stringify({ error: c.state.error, notice: c.state.notice, live: c.state.live?.status, files: c.state.changes?.files.map((f) => [f.path, f.state]) })}`);
      try {
        await reset();
      } catch {
        /* keep going */
      }
    }
  }
  if (c.panelErrors.length) {
    failed++;
    console.log(`  FAIL the panel reported errors during the run:\n    ${c.panelErrors.join("\n    ")}`);
  }
  console.log(`  ${tests.length - failed}/${tests.length} VS Code tests passed`);
  if (failed) throw new Error(`${failed} VS Code test(s) failed`);
}
