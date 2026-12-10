import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as vscode from "vscode";
import type { Chip } from "../../src/chips";
import type { Controller } from "../../src/controller";
import type { LinkStatus, Progress } from "../../src/engine";
import type { RunbackApi } from "../../src/extension";

// Milestone 17: runs INSIDE a real VS Code (see ../runTest.ts) against a real Runback server and
// worker. Every model is scripted ($0). Each test prints PASS/FAIL; any failure fails the run.

const ws = process.env.RUNBACK_TEST_WORKSPACE!;
const MARK = "// edited by mock-editor-v1";
const ORIGINAL: Record<string, string> = {};
const uri = (rel: string) => vscode.Uri.file(path.join(ws, rel));
const disk = (rel: string) => fs.readFileSync(path.join(ws, rel), "utf8");
/**
 * Write a file of the test project the way another program would. Windows refuses a write for a
 * moment while VS Code is still saving the same file (EBUSY): retry briefly instead of failing.
 */
function put(rel: string, text: string): void {
  const file = path.join(ws, rel);
  for (let i = 0; ; i++) {
    try {
      return fs.writeFileSync(file, text);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (i >= 40 || (code !== "EBUSY" && code !== "EPERM")) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}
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
  for (const kind of ["selection", "activeFile", "problems", "git", "terminal"]) enabled.set(kind, false);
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
  for (const [rel, text] of Object.entries(ORIGINAL)) put(rel, text);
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
      assert.deepEqual(c.startedPids, [], "Runback was already running, so nothing was started automatically");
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
    "Milestone 19: Apply part writes exactly the chosen change blocks, never over your edits, and one undo restores the file",
    async () => {
      await start("edit app.js", "mock-editor-v1");
      await finish();
      // Give the agent's version two separate change blocks (the scripted model only appends one line).
      const agentCopy = c.state.changes!.files.find((f) => f.path === "app.js")!.agentPath!;
      const [first, ...rest] = ORIGINAL["app.js"].split("\n");
      fs.writeFileSync(agentCopy, [`${first} // changed first line`, ...rest].join("\n") + `${MARK}\n`);
      await c.refreshFiles();
      assert.equal(stateOf("app.js"), "ready");

      // Only the second block (the appended line): the first line stays yours.
      const r = await c.applyPart("app.js", [1]);
      assert.deepEqual(r, { applied: 1, of: 2 });
      assert.equal(disk("app.js"), `${ORIGINAL["app.js"]}${MARK}\n`);
      // One undo restores the turn's version.
      await editor("app.js");
      await vscode.commands.executeCommand("undo");
      assert.equal(vscode.window.activeTextEditor!.document.getText(), ORIGINAL["app.js"]);
      await vscode.commands.executeCommand("workbench.action.files.save");
      assert.equal(disk("app.js"), ORIGINAL["app.js"]);

      // Your own edit since the turn started: refused, nothing written.
      put("app.js", `${ORIGINAL["app.js"]}// yours\n`);
      await until(() => vscode.window.activeTextEditor?.document.getText().includes("// yours"), "editor reloaded your edit", 10_000);
      assert.equal(await c.applyPart("app.js", [0, 1]), null);
      assert.match(c.state.error ?? "", /you changed this file after the turn started/);
      assert.equal(disk("app.js"), `${ORIGINAL["app.js"]}// yours\n`);

      // Unsaved edits in the editor: refused too, nothing written.
      put("app.js", ORIGINAL["app.js"]);
      await until(() => vscode.window.activeTextEditor?.document.getText() === ORIGINAL["app.js"], "editor reloaded the file", 10_000);
      await vscode.window.activeTextEditor!.edit((e) => e.insert(new vscode.Position(0, 0), "// unsaved\n"));
      assert.equal(await c.applyPart("app.js", [1]), null);
      assert.match(c.state.error ?? "", /unsaved edits/);
      assert.equal(disk("app.js"), ORIGINAL["app.js"]);
      await reset();
    },
  ],
  [
    "Milestone 19: Try with another model, Use this version / Switch back, and a second opinion (scripted models)",
    async () => {
      await start("edit app.js", "mock-editor-v1");
      await finish();
      const turnId = c.state.chat!.turns.at(-1)!.id;
      await until(() => c.state.options?.turnId === turnId, "the turn's options");
      assert.equal(c.state.options!.alternatives.length, 0);
      assert.equal(c.state.options!.escalation.available, false, "nothing to retry after a passing turn");

      // Another model: the same message from the same starting files.
      const altId = await c.tryModel("mock-editor-alt-v1");
      assert.ok(altId, `Try failed: ${c.state.error}`);
      await until(() => c.state.options?.alternatives.find((a) => a.runId === altId && a.status === "succeeded"), "the other model's try to finish", 60_000);
      // Not a new turn: the chat and its Changes are as they were, and your folder is untouched.
      assert.equal(c.state.chat!.turns.length, 1);
      assert.equal(c.state.changes!.runId, turnId);
      assert.ok(!disk("app.js").includes("mock-editor-alt-v1"), "nothing changes in your folder");

      // Its change opens in VS Code's diff view.
      await c.showAltChanges(altId!, "app.js");
      const tab = await until(() => {
        const t = vscode.window.tabGroups.activeTabGroup.activeTab;
        return t?.input instanceof vscode.TabInputTextDiff ? t : undefined;
      }, "the diff to open", 10_000);
      const right = await vscode.workspace.openTextDocument((tab.input as vscode.TabInputTextDiff).modified);
      assert.equal(right.getText(), `${ORIGINAL["app.js"]}// edited by mock-editor-alt-v1\n`);
      await vscode.commands.executeCommand("workbench.action.closeAllEditors");

      // Use this version: Changes and Apply follow it. Switch back, then use it again and apply it.
      assert.ok(await c.adopt(altId!), `Use this version failed: ${c.state.error}`);
      assert.equal(c.state.changes!.runId, altId);
      assert.equal(c.state.options!.adopted, altId);
      assert.ok(await c.adopt(null));
      assert.equal(c.state.changes!.runId, turnId);
      assert.equal(c.state.options!.adopted, null);
      assert.ok(await c.adopt(altId!));
      const applied = await c.apply(["app.js"]);
      assert.deepEqual(applied?.applied, ["app.js"]);
      assert.equal(disk("app.js"), `${ORIGINAL["app.js"]}// edited by mock-editor-alt-v1\n`);

      // A second opinion from another (scripted) model on the version in use: read-only.
      const reviewId = await c.secondOpinion("mock-editor-slow-v1");
      assert.ok(reviewId, `Second opinion failed: ${c.state.error}`);
      const review = await until(() => c.state.options?.reviews.find((r) => r.id === reviewId && r.status === "done"), "the second opinion", 60_000);
      assert.equal(review.reviewer, "mock-editor-slow-v1");
      assert.ok(["pass", "fail", "uncertain"].includes(review.effective ?? review.verdict ?? ""), `verdict: ${review.verdict}`);
      assert.equal(c.state.options!.reviewedRunId, altId);
      assert.equal(disk("app.js"), `${ORIGINAL["app.js"]}// edited by mock-editor-alt-v1\n`, "the review changed nothing");
      // The same model on the same changes: its saved result.
      assert.equal(await c.secondOpinion("mock-editor-slow-v1"), reviewId);
      assert.match(c.state.notice ?? "", /already reviewed/);
      await reset();
    },
  ],
  [
    "Milestone 18: the panel follows the reply over the engine's stream and shows the text while it's written",
    async () => {
      const texts: string[] = [];
      const sub = c.onState((s) => {
        if (s.live?.text && texts.at(-1) !== s.live.text) texts.push(s.live.text);
      });
      try {
        // mock-editor-slow-v1 writes ~2 s per step, word by word.
        await start("edit app.js", "mock-editor-slow-v1");
        await finish();
      } finally {
        sub.dispose();
      }
      assert.equal(c.transport, "stream");
      assert.equal(c.state.chat!.turns.at(-1)!.status, "succeeded");
      // The text grew while it was written: a shorter version came first and the next one extends it.
      const grew = texts.some((t, i) => i > 0 && t.startsWith(texts[i - 1]) && t.length > texts[i - 1].length);
      assert.ok(grew, `text never grew piece by piece: ${JSON.stringify(texts)}`);
      console.log(`    ${texts.length} text updates, e.g. ${JSON.stringify(texts.slice(0, 3))}`);
      await reset();
    },
  ],
  [
    "Milestone 18: with no stream (an older engine), polling still follows the reply to the end",
    async () => {
      const real = c.streamPath;
      c.streamPath = (runId) => `/api/editor/runs/${runId}/no-such-stream`;
      c.transport = null;
      try {
        await start("edit app.js", "mock-editor-v1");
        await finish();
        assert.equal(c.transport, "polling");
        assert.equal(c.state.chat!.turns.at(-1)!.status, "succeeded");
        assert.ok(c.state.changes?.files.some((f) => f.path === "app.js"), "the changes are listed");
      } finally {
        c.streamPath = real;
        c.transport = null;
      }
      await reset();
    },
  ],
  [
    "Milestone 20: a locked file shows a lock in the Explorer and the editor; the agent can't change it; Apply skips it",
    async () => {
      await c.refreshLocks();
      assert.deepEqual(c.state.locks.list, []);
      // What the Explorer's "Lock for the agent" runs.
      await vscode.commands.executeCommand("runback.lock", uri("lib.js"));
      await until(() => c.state.locks.list.some((l) => l.path === "lib.js"), "the lock");
      const deco = c.lockView.provideFileDecoration(uri("lib.js"));
      assert.equal(deco?.badge, "🔒");
      assert.match(String(deco?.tooltip), /Locked for the Runback agent/);
      assert.equal(c.lockView.provideFileDecoration(uri("app.js")), undefined, "app.js isn't locked");
      // The banner at the top of the editor: VS Code asks the CodeLens provider.
      await editor("lib.js");
      const lenses = (await vscode.commands.executeCommand<vscode.CodeLens[]>("vscode.executeCodeLensProvider", uri("lib.js"))) ?? [];
      const titles = lenses.map((l) => l.command?.title ?? "");
      assert.ok(titles.some((t) => /Locked for the Runback agent/.test(t)), `lenses: ${titles.join(" | ")}`);
      assert.ok(titles.includes("Unlock"), `lenses: ${titles.join(" | ")}`);
      await shot("vscode-6-locks");

      // Asked to edit both, the agent is refused lib.js: only app.js changes.
      await start("edit app.js and lib.js", "mock-editor-v1");
      await finish();
      assert.deepEqual(c.state.changes!.files.map((f) => f.path), ["app.js"]);
      assert.match(c.state.chat!.turns.at(-1)!.final_text ?? "", /Could not change: lib\.js/);

      // Unlock (the banner's command): the badge goes. A turn changes lib.js; locked again before Apply, Apply skips it.
      await vscode.commands.executeCommand("runback.unlock", "lib.js");
      await until(() => c.state.locks.list.length === 0, "unlocked");
      assert.equal(c.lockView.provideFileDecoration(uri("lib.js")), undefined, "the badge is gone");
      await start("edit lib.js", "mock-editor-v1");
      await finish();
      assert.equal(stateOf("lib.js"), "ready");
      await c.lock("lib.js");
      await until(() => c.state.changes?.files.find((f) => f.path === "lib.js")?.locked, "Changes tag the locked file");
      assert.equal(stateOf("lib.js"), "not_applicable");
      const r = await c.apply();
      assert.deepEqual(r!.applied, []);
      assert.ok(r!.notApplied.some((n) => n.path === "lib.js" && /Locked for the agent/.test(n.reason)), JSON.stringify(r!.notApplied));
      assert.equal(await c.applyPart("lib.js", [0]), null);
      assert.equal(disk("lib.js"), ORIGINAL["lib.js"], "the locked file is unchanged");
      await c.unlock("lib.js");

      // A rule in a message protects its path the same way while that chat is open.
      await start("Do not edit lib.js. Say hello.", "mock-editor-v1");
      await finish();
      assert.match(String(c.lockView.provideFileDecoration(uri("lib.js"))?.tooltip), /this chat's rule/);
      c.newChat();
      assert.equal(c.lockView.provideFileDecoration(uri("lib.js")), undefined, "another chat: no rule");
      await reset();
    },
  ],
  [
    "Milestone 20: Timeline: compare a checkpoint with now, rewind files (one undo, unsaved files skipped), branch a new chat from a message",
    async () => {
      await start("edit app.js", "mock-editor-v1");
      await finish();
      const first = c.state.chat!.turns.at(-1)!.id;
      await c.apply();
      assert.ok(disk("app.js").includes(MARK));
      fs.writeFileSync(path.join(ws, "notes.txt"), "made after message 1\n");
      await until(() => c.state.checkpoints.length === 1 && c.state.checkpoints[0].available, "the checkpoint");
      assert.equal(c.state.checkpoints[0].n, 1);

      // Compare with now: app.js changed since, notes.txt is new; the diff shows then ↔ yours.
      const since = await c.compareCheckpoint(first, "app.js");
      assert.deepEqual(since!.changed.map((f) => f.path), ["app.js"]);
      assert.deepEqual(since!.added.map((f) => f.path), ["notes.txt"]);
      const tab = await until(() => {
        const t = vscode.window.tabGroups.activeTabGroup.activeTab;
        return t?.input instanceof vscode.TabInputTextDiff ? t : undefined;
      }, "the diff to open", 10_000);
      const then = await vscode.workspace.openTextDocument((tab.input as vscode.TabInputTextDiff).original);
      assert.equal(then.getText(), ORIGINAL["app.js"]);
      await shot("vscode-7-timeline");
      await vscode.commands.executeCommand("workbench.action.closeAllEditors");

      // Rewind: app.js as it was, notes.txt deleted. One Ctrl+Z brings the text change back.
      const r = await c.rewind(first, { paths: "all", confirm: false });
      assert.ok(r, `Rewind failed: ${c.state.error}`);
      assert.deepEqual(r!.restored, ["app.js"]);
      assert.deepEqual(r!.deleted, ["notes.txt"]);
      assert.equal(disk("app.js"), ORIGINAL["app.js"]);
      assert.ok(!fs.existsSync(path.join(ws, "notes.txt")));
      await editor("app.js");
      await withTimeout(vscode.commands.executeCommand("undo"), 8_000);
      const doc = await until(() => vscode.workspace.textDocuments.find((d) => d.uri.fsPath === uri("app.js").fsPath && d.getText().includes(MARK)), "one undo brings the applied version back", 10_000);
      await doc.save();
      // A file with unsaved edits is skipped, never overwritten.
      const ed = await editor("app.js");
      await ed.edit((e) => e.insert(new vscode.Position(0, 0), "// mine, unsaved\n"));
      const again = await c.rewind(first, { paths: "all", confirm: false });
      assert.ok(again!.skipped.some((k) => k.path === "app.js"), JSON.stringify(again));
      assert.ok(ed.document.getText().startsWith("// mine, unsaved"));
      await reset();

      // Branch from message 2: a new chat with the conversation before it, and message 2 in the box.
      const second = await c.send("second message, no files", { unsaved: "send" });
      await finish();
      await c.refreshCheckpoints();
      assert.equal(c.state.checkpoints.length, 2);
      const original = c.state.chat!.id;
      const b = await c.branch(second!, { rewind: false });
      assert.ok(b, `Branch failed: ${c.state.error}`);
      assert.equal(b!.n, 2);
      assert.equal(c.state.chat, null);
      assert.equal(c.state.branch?.status, "ready");
      assert.equal(c.state.prefill?.text, "second message, no files");
      const branched = await c.send("second message, done differently", { unsaved: "send" });
      await finish();
      assert.ok(branched);
      assert.notEqual(c.state.chat!.id, original);
      assert.equal(c.state.chat!.turns.length, 1);
      assert.equal(c.state.chat!.background?.covers, "messages 1–1");
      assert.equal(c.state.branch, null);
      await c.openChat(original);
      assert.equal(c.state.chat!.turns.length, 2, "the original chat is unchanged");
      await reset();
    },
  ],
  [
    "Fix with Runback: the quick fix is offered for a problem in the folder (not outside it), starts a chat on it, and Apply works",
    async () => {
      await reset();
      const diags = vscode.languages.createDiagnosticCollection("runback-ext-check");
      const outsideFile = path.join(os.tmpdir(), `rb-outside-${process.pid}.js`);
      fs.writeFileSync(outsideFile, "let x = 1;\n");
      try {
        const d = new vscode.Diagnostic(new vscode.Range(1, 0, 1, 11), "'lib' is declared but never used", vscode.DiagnosticSeverity.Warning);
        d.source = "ext-check";
        d.code = "R21";
        diags.set(uri("app.js"), [d]);
        diags.set(vscode.Uri.file(outsideFile), [new vscode.Diagnostic(new vscode.Range(0, 0, 0, 3), "a problem outside the folder", vscode.DiagnosticSeverity.Error)]);
        await vscode.workspace.openTextDocument(uri("app.js"));
        await vscode.workspace.openTextDocument(vscode.Uri.file(outsideFile));
        const ours = (list: vscode.CodeAction[] | undefined) => (list ?? []).filter((a) => a.title.startsWith("Fix with Runback"));
        const actions = ours(await vscode.commands.executeCommand<vscode.CodeAction[]>("vscode.executeCodeActionProvider", uri("app.js"), new vscode.Range(1, 0, 1, 11)));
        assert.equal(actions.length, 1, "one Fix with Runback for the one problem");
        assert.equal(actions[0].title, "Fix with Runback: 'lib' is declared but never used");
        const outside = ours(await vscode.commands.executeCommand<vscode.CodeAction[]>("vscode.executeCodeActionProvider", vscode.Uri.file(outsideFile), new vscode.Range(0, 0, 0, 3)));
        assert.equal(outside.length, 0, "not offered for a file outside the folder");

        // Run it the way the lightbulb does, on a scripted model you picked (used as is).
        c.newChat();
        c.setModel("mock-editor-v1");
        await c.setCommands("docker");
        const cmd = actions[0].command!;
        const runId = await vscode.commands.executeCommand<string | null>(cmd.command, ...(cmd.arguments ?? []));
        assert.ok(runId, `the quick fix didn't start a chat: ${c.state.error}`);
        const message = c.state.chat!.turns[0].message;
        assert.ok(message.startsWith("Fix this problem in app.js, line 2: warning: 'lib' is declared but never used (ext-check R21)."), message);
        assert.match(message, /> 2 \| console\.log\(lib\.add\(1, 2\)\);/, "the numbered lines around the problem");
        assert.ok(!message.includes("Context attached from the editor"), "no chips: the message carries its own context");
        await finish();
        assert.equal(stateOf("app.js"), "ready");
        assert.ok(!disk("app.js").includes(MARK), "nothing changes before Apply");
        const r = await c.apply();
        assert.ok(r!.applied.includes("app.js"), JSON.stringify(r));
        assert.ok(disk("app.js").includes(MARK), "the fix is on disk after Apply");
      } finally {
        diags.dispose();
        fs.rmSync(outsideFile, { force: true });
      }
      await reset();
    },
  ],
  [
    "terminal chip: the last command in a VS Code terminal of this folder, escape codes removed, on by default after a failure",
    async () => {
      const term = vscode.window.createTerminal({ name: "rb-ext-check", cwd: ws });
      try {
        term.show();
        let si: vscode.TerminalShellIntegration | undefined;
        try {
          si = await until(() => term.shellIntegration, "shell integration", 25_000);
        } catch {
          console.log("    NOT VERIFIED: shell integration didn't start in this test VS Code's terminal, so there's no terminal chip to check");
          return;
        }
        si.executeCommand("node -e \"process.stdout.write('\\u001b[31mboom\\u001b[0m from the check\\n'); process.exit(3)\"");
        const chip = await until(() => c.state.chips.find((x) => x.kind === "terminal" && x.label.includes("node -e")), "the terminal chip", 25_000);
        const text = (c as unknown as { chips: Chip[] }).chips.find((x) => x.kind === "terminal")!.text;
        const exit = c.terminal.latest?.exitCode;
        console.log(`    chip: ${chip.label} · ~${chip.tokens} tokens · attached: ${chip.enabled} · exit code reported: ${exit}`);
        assert.match(text, /boom from the check/, "the command's output");
        assert.ok(!text.includes("\u001b"), "escape codes removed");
        assert.ok(chip.tokens > 0);
        if (exit !== undefined) {
          // Some shells report only failed or not (VS Code's PowerShell integration: 1 for any failure).
          assert.notEqual(exit, 0, "the command failed");
          assert.ok(chip.label.endsWith(`(exit ${exit})`), chip.label);
          assert.equal(chip.enabled, true, "a failed command in the last 10 minutes is attached by default");
        } else {
          console.log("    NOT VERIFIED: this shell didn't report the exit code (the chip is then one click away, not attached by default)");
          assert.equal(chip.enabled, false);
        }
        c.toggleChip("terminal");
        assert.equal(c.state.chips.find((x) => x.kind === "terminal")!.enabled, !chip.enabled, "removable like any chip");
      } finally {
        term.dispose();
        await noChips();
      }
    },
  ],
  [
    "Milestone 22: the Agent picker (Team) is kept for new chats and sent with them, switches an open chat; the web's Code list sees this folder open",
    async () => {
      c.newChat();
      await c.setAgent("team");
      assert.equal(vscode.workspace.getConfiguration("runback").get("agent"), "team", "the default for new chats");
      const id = await start("edit app.js", "mock-editor-v1");
      assert.equal(c.state.orchestration, "team", "a new chat starts with the saved choice");
      await finish();
      assert.equal((await c.client!.get<{ orchestration: string }>(`/api/editor/chats/${id}`)).orchestration, "team");
      const p = await c.client!.get<Progress>(`/api/editor/runs/${id}/progress?afterSeq=0`);
      const reason = String((p.events.find((e) => e.type === "strategy_decided")?.payload as { reason?: string } | undefined)?.reason);
      console.log(`    strategy: ${reason}`);
      // Team was asked for, so the "commands in your shell → one agent" rule didn't apply (the scripted mock then plays one agent).
      assert.doesNotMatch(reason, /Commands run in your shell/);
      // The open chat: One agent from its next message on.
      await c.setAgent("direct");
      assert.equal((await c.client!.get<{ orchestration: string }>(`/api/editor/chats/${id}`)).orchestration, "direct");
      await c.setAgent("auto");

      // Presence: the heartbeat reports this folder, so the web app's Code list shows "VS Code: open".
      const st = await until(async () => {
        const s = await c.client!.get<{ runback: { online: boolean }; folders: Array<{ folder: string; vscode: { open: boolean } }> }>("/api/code/status");
        return s.folders.some((f) => f.folder.toLowerCase() === ws.toLowerCase() && f.vscode.open) ? s : null;
      }, "the folder to show as open in VS Code", 20_000);
      assert.equal(st.runback.online, true, "this computer's Runback is online");
      await reset();
    },
  ],
  [
    "Milestone 23: Runback: Link to Runback web links this computer to a test website with a one-time code; the website lists it online with this folder's chats; unlink removes it there",
    async () => {
      const web = process.env.RUNBACK_TEST_WEB!;
      const headers = { origin: process.env.RUNBACK_TEST_WEB_ORIGIN!, cookie: process.env.RUNBACK_TEST_WEB_COOKIE!, "X-Runback-Account": process.env.RUNBACK_TEST_WEB_ACCOUNT! };
      type Computer = { id: string; name: string; mode: string; online: boolean; chats: Array<{ chatId: string; title: string; folder: string }>; info: { folders?: Array<{ folder: string }> } };
      const computers = async () => ((await (await fetch(`${web}/api/link/computers`, { headers })).json()) as { computers: Computer[] }).computers;
      const linkFile = path.join(process.env.RUNBACK_DATA_DIR!, "link.json");
      assert.equal((await c.client!.get<LinkStatus>("/api/editor/link")).linked, false, "not linked at the start");

      // A wrong code: nothing is linked (the command shows the website's error).
      const wrong = await vscode.commands.executeCommand<LinkStatus | null>("runback.linkWeb", { address: web, code: "AAAA-AAAA", mode: "continue" });
      assert.equal(wrong, null);
      assert.equal(fs.existsSync(linkFile), false);

      // The code the website showed, typed in lower case; "View and continue from the browser".
      const code = process.env.RUNBACK_TEST_WEB_CODE!.toLowerCase();
      const s = await vscode.commands.executeCommand<LinkStatus | null>("runback.linkWeb", { address: web, code, mode: "continue" });
      assert.ok(s?.linked, "linked");
      assert.equal(s!.account, process.env.RUNBACK_TEST_WEB_EMAIL);
      assert.equal(s!.mode, "continue");
      assert.equal(s!.name, os.hostname());
      assert.ok(fs.existsSync(linkFile), "the token is kept in the data folder");
      assert.equal(JSON.stringify(s).includes("rbl_"), false, "the status never carries the token");
      console.log(`    linked as ${s!.account} (${s!.name})`);

      // The website: this computer, online, with this folder's chats.
      const pc = await until(async () => {
        const [first] = await computers();
        return first?.online && first.chats.some((x) => x.folder.toLowerCase() === ws.toLowerCase()) ? first : null;
      }, "the website to list this computer online with its chats", 20_000);
      assert.equal(pc.mode, "continue");
      assert.ok(pc.info.folders?.some((f) => f.folder.toLowerCase() === ws.toLowerCase()), "the website knows this folder");
      const chat = pc.chats.find((x) => x.folder.toLowerCase() === ws.toLowerCase())!;
      const copy = ((await (await fetch(`${web}/api/link/computers/${pc.id}/chats/${chat.chatId}`, { headers })).json()) as { chat?: { title: string; turns: unknown[] } }).chat;
      assert.ok(copy && copy.title === chat.title && copy.turns.length > 0, "a chat copy is readable on the website");
      console.log(`    website: ${pc.chats.length} chat(s) from ${pc.name}, online`);

      // Running the command again only says where it's linked.
      const again = await vscode.commands.executeCommand<LinkStatus | null>("runback.linkWeb", { address: web, code: "AAAA-AAAA", mode: "view" });
      assert.equal(again?.mode, "continue", "already linked: nothing changes");

      // Milestone 24: a task started on the website (Code → Runs on: this computer → this folder) runs HERE.
      // It appears in the panel's chat list by itself, and Apply in VS Code writes its change.
      const offered = (pc.info.folders ?? []).find((f) => f.folder.toLowerCase() === ws.toLowerCase());
      assert.ok(offered, "the website offers this folder (open in VS Code)");
      const post = await fetch(`${web}/api/link/computers/${pc.id}/commands`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ kind: "newChat", folder: offered!.folder, message: "edit lib.js", modelId: "mock-editor-v1", commands: "docker" }) });
      assert.equal(post.status, 202);
      const { id: commandId } = (await post.json()) as { id: number };
      const done = await until(async () => {
        const r = (await (await fetch(`${web}/api/link/commands/${commandId}`, { headers })).json()) as { status: string; result?: { chatId?: string }; error?: string };
        if (r.status === "failed") throw new Error(`the computer refused: ${r.error}`);
        return r.status === "done" ? r.result : null;
      }, "the computer's answer", 20_000);
      const webChat = String(done.chatId);
      await until(() => c.state.chats.some((x) => x.id === webChat), "the website's chat in the panel's list", 20_000);
      await c.openChat(webChat);
      await finish();
      assert.equal(stateOf("lib.js"), "ready", "the change waits for you in VS Code");
      assert.ok(!disk("lib.js").includes(MARK), "nothing written before Apply");
      const applied = await c.apply();
      assert.deepEqual(applied?.applied, ["lib.js"]);
      assert.ok(disk("lib.js").includes(MARK), "Apply wrote it");
      console.log(`    a task from the website ran here and was applied in VS Code (chat ${webChat})`);
      await reset();

      // Unlink (the modal confirmation is skipped in the test): the website drops the computer and its copies.
      const u = await vscode.commands.executeCommand<LinkStatus | null>("runback.unlinkWeb", false);
      assert.equal(u?.linked, false);
      assert.equal(fs.existsSync(linkFile), false, "the token file is removed");
      assert.equal((await computers()).length, 0, "the website no longer lists it");
    },
  ],
  [
    "Milestone 26: a task sent from the browser's Code (This computer → this folder) appears in the panel and is applied here; a chat started in the panel is in the browser's Code list",
    async () => {
      // What the browser's Code offers for This computer: this folder, open in VS Code (your own folder, not a Runback project).
      const list = await until(async () => {
        const l = await c.client!.get<{ folders: Array<{ folder: string; vscodeOpen: boolean; inProjects: boolean }> }>("/api/code/folders");
        return l.folders.some((f) => f.folder.toLowerCase() === ws.toLowerCase() && f.vscodeOpen) ? l : null;
      }, "this folder in the browser's folder list", 20_000);
      const mine = list.folders.find((f) => f.folder.toLowerCase() === ws.toLowerCase())!;
      assert.equal(mine.inProjects, false, "your own folder: its changes wait for Apply in VS Code");
      // Send from the browser (the request the web app's Send makes).
      const started = await c.client!.post<{ chatId: string; folder: string; savesToFolder: boolean }>("/api/code/tasks", { folder: mine.folder, message: "edit lib.js", modelId: "mock-editor-v1", orchestration: "direct" });
      assert.equal(started.savesToFolder, false);
      await until(() => c.state.chats.some((x) => x.id === started.chatId), "the browser's chat in the panel's list", 20_000);
      await c.openChat(started.chatId);
      await finish();
      assert.equal(stateOf("lib.js"), "ready", "the change waits for you in VS Code");
      const applied = await c.apply();
      assert.deepEqual(applied?.applied, ["lib.js"]);
      assert.ok(disk("lib.js").includes(MARK), "Apply wrote it");
      await reset();
      // The other way: a chat started in the panel is in the browser's Code list (the web app's chat list, Code space, this folder).
      const id = await start("edit app.js", "mock-editor-v1");
      await finish();
      const chats = await c.client!.get<Array<{ id: string; space: string; editor_folder: string | null }>>("/api/chats");
      const listed = chats.find((x) => x.id === id);
      assert.ok(listed && listed.space === "code" && listed.editor_folder?.toLowerCase() === ws.toLowerCase(), "the panel's chat is in the browser's Code list");
      assert.ok(chats.some((x) => x.id === started.chatId && x.space === "code"), "and so is the browser's");
      console.log(`    browser → panel: chat ${started.chatId} applied here; panel → browser: chat ${id} listed in Code`);
      await reset();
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
