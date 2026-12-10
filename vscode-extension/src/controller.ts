import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as vscode from "vscode";
import { textKey } from "../../src/core/contentKey";
import { applyChanges, currentVersion, fileUri, openDocument, type ApplyResult } from "./apply";
import { decide, isUtf8, smallestEdit } from "./applyRules";
import { applyHunks, describeHunk, hunksOf } from "./hunks";
import { composeMessage, gatherChips, type Chip } from "./chips";
import { EngineClient, EngineError, isRunbackRepo, locateEngine, readEngineFile, type BranchStart, type ChangeFile, type Changes, type ChatSummary, type ChatView, type Checkpoint, type Comparison, type ContextStatus, type LinkStatus, type LocksView, type ModelChoice, type Progress, type SinceCheckpoint, type TurnOptions } from "./engine";
import { LockView } from "./locks";
import { EngineStarter } from "./autoStart";
import { problemFacts, RunbackQuickFix } from "./quickFix";
import { quickFixMessage } from "./quickFixText";
import { TerminalCapture } from "./terminalCapture";
import { describeEvent, waitingFor } from "./events";
import type { AgentChoice, FileState, ViewAction, ViewState } from "./viewState";

// Milestone 17: the extension's brain. One folder (the first workspace folder), one engine (the
// Runback server already running on this computer), one open chat at a time.

const POLL_ACTIVE_MS = 700;
/** A run in one of these won't change by itself (paused ones wait for you), so nothing is polled for it. */
const FINISHED = ["succeeded", "failed", "checks_failed", "cancelled", "step_limit", "time_limit", "budget_exceeded", "paused"];
const DOC_SCHEME = "runback-file";

export class Controller implements vscode.Disposable {
  client: EngineClient | null = null;
  state: ViewState = {
    connection: { state: "not_found" },
    folder: null,
    folderInfo: null,
    chats: [],
    chat: null,
    live: null,
    changes: null,
    tested: null,
    options: null,
    locks: { list: [], note: null },
    checkpoints: [],
    branch: null,
    prefill: null,
    lastRewind: null,
    models: [],
    modelId: "auto",
    commands: "computer",
    autoApprove: false,
    orchestration: "auto",
    chips: [],
    preview: null,
    lastApply: null,
    docker: null,
    busy: null,
    notice: null,
    error: null,
  };
  private chips: Chip[] = [];
  private chipEnabled = new Map<string, boolean>();
  private rawChanges: Changes | null = null;
  private seq = 0;
  private liveRunId: string | null = null;
  private timers: NodeJS.Timeout[] = [];
  private polling = false;
  private draft = "";
  private listeners = new Set<(s: ViewState) => void>();
  private disposables: vscode.Disposable[] = [];
  readonly statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  readonly output = vscode.window.createOutputChannel("Runback");
  /** Milestone 20: lock badges in the Explorer and the banner at the top of a locked file. */
  readonly lockView = new LockView();
  /** Milestone 21: the last command run in a VS Code terminal of this folder (shell integration). */
  readonly terminal = new TerminalCapture(() => this.state.folder ?? this.folderUri?.fsPath ?? null);
  /** Milestone 21: Runback processes this window started (and only those are ever stopped). */
  private starters: EngineStarter[] = [];
  private starting: Promise<void> | null = null;
  private autoStartTries = 0;
  private autoStartError: string | null = null;
  /** When the chat panel last reported that it rendered (tests check this), and what went wrong in it. */
  panelReadyAt: number | null = null;
  panelErrors: string[] = [];

  constructor(private readonly context: vscode.ExtensionContext) {
    this.statusItem.command = "runback.focus";
    this.statusItem.show();
    this.disposables.push(this.statusItem, this.output, this.lockView);
    this.disposables.push(vscode.window.registerFileDecorationProvider(this.lockView), vscode.languages.registerCodeLensProvider({ scheme: "file" }, this.lockView));
    this.disposables.push(
      this.terminal,
      this.terminal.onDidChange(() => {
        this.chipEnabled.delete("terminal"); // a new command: back to its default (on after a recent failure)
        this.refreshChipsSoon();
      }),
      vscode.languages.registerCodeActionsProvider({ scheme: "file" }, new RunbackQuickFix(() => this.state.folder ?? this.folderUri?.fsPath ?? null), { providedCodeActionKinds: RunbackQuickFix.kinds }),
    );
    this.disposables.push(
      vscode.workspace.registerTextDocumentContentProvider(DOC_SCHEME, { provideTextDocumentContent: (uri) => this.versionText(uri) }),
      vscode.window.onDidChangeActiveTextEditor(() => this.refreshChipsSoon()),
      vscode.window.onDidChangeTextEditorSelection(() => this.refreshChipsSoon()),
      vscode.languages.onDidChangeDiagnostics(() => this.refreshChipsSoon()),
      vscode.workspace.onDidSaveTextDocument(() => this.refreshFilesSoon()),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.document.uri.scheme === "file") this.refreshFilesSoon();
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => void this.connect()),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("runback")) void this.connect();
      }),
    );
    this.timers.push(setInterval(() => void this.heartbeat(), 3000));
  }

  dispose(): void {
    this.liveRunId = null;
    this.streamAbort?.abort();
    if (this.optionsTimer) clearTimeout(this.optionsTimer);
    for (const t of this.timers) clearInterval(t);
    for (const d of this.disposables) d.dispose();
    this.stopStarted();
  }

  /** The pids of the Runback processes this window started that are still running (tests check them). */
  get startedPids(): number[] {
    return this.starters.flatMap((s) => s.pids);
  }

  private stopStarted(): void {
    for (const s of this.starters) s.stop();
    this.starters = [];
  }

  onState(fn: (s: ViewState) => void): vscode.Disposable {
    this.listeners.add(fn);
    fn(this.state);
    return { dispose: () => this.listeners.delete(fn) };
  }

  private set(patch: Partial<ViewState>): void {
    this.state = { ...this.state, ...patch };
    this.lockView.update(this.folderUri, this.state.locks.list, this.state.chat?.rules ?? []);
    for (const fn of this.listeners) fn(this.state);
    this.updateStatusBar();
  }

  get folderUri(): vscode.Uri | null {
    return vscode.workspace.workspaceFolders?.[0]?.uri ?? null;
  }

  // ---------------------------------------------------------------- connection

  private location() {
    const cfg = vscode.workspace.getConfiguration("runback");
    return locateEngine({ enginePath: cfg.get<string>("enginePath"), dataDir: cfg.get<string>("dataDir") }, this.context.extensionPath);
  }

  /** Find engine.json, check the token, then load the folder's chats. */
  async connect(): Promise<boolean> {
    const folder = this.folderUri?.fsPath ?? null;
    const loc = this.location();
    if (!loc.dataDir) {
      this.client = null;
      this.set({ folder, connection: { state: "not_found", enginePath: null, message: "Runback's folder isn't known yet. Choose it with “Where is Runback?”." } });
      return false;
    }
    const info = readEngineFile(loc.dataDir);
    if (!info) {
      this.client = null;
      // Milestone 21: start it in the background when Runback's folder is known (runback.autoStart).
      if (!this.starting && loc.enginePath && this.autoStartAllowed()) this.autoStart(loc.enginePath, loc.dataDir);
      if (this.starting) {
        this.set({ folder, connection: { state: "starting", enginePath: loc.enginePath, message: "Starting Runback in the background (server and worker)… Its output is in the Runback output channel." } });
        return false;
      }
      const why = this.autoStartError ? `${this.autoStartError} ` : "";
      this.set({ folder, connection: { state: "not_running", enginePath: loc.enginePath, message: `${why}Runback isn't running. Start it (opens a terminal) and this panel connects by itself.` } });
      return false;
    }
    const client = new EngineClient(info);
    try {
      await client.get("/api/editor/ping");
    } catch (err) {
      this.client = null;
      this.set({ folder, connection: { state: "error", enginePath: loc.enginePath, message: `Runback is running but refused the connection: ${(err as Error).message}` } });
      return false;
    }
    const changed = this.client?.info.token !== info.token;
    this.client = client;
    this.set({ folder, connection: { state: "connected", enginePath: loc.enginePath, port: info.port }, ...(this.state.chat ? {} : { commands: this.defaultCommands(), autoApprove: this.defaultAutoApprove(), orchestration: this.defaultAgent() }) });
    if (changed) await this.loadAll();
    return true;
  }

  /** On by default; at most 3 automatic starts per window, and none after a failure until you press Try again. */
  private autoStartAllowed(): boolean {
    if (vscode.workspace.getConfiguration("runback").get<boolean>("autoStart") === false) return false;
    return !this.autoStartError && this.autoStartTries < 3;
  }

  private autoStart(enginePath: string, dataDir: string): void {
    this.autoStartTries++;
    this.stopStarted(); // a Runback this window started earlier and that stopped: don't leave its worker behind
    const starter = new EngineStarter();
    this.starters.push(starter);
    this.starting = (async () => {
      // Milestone 24: where new projects started from the website go on this computer (runback.projectsFolder).
      const projects = vscode.workspace.getConfiguration("runback").get<string>("projectsFolder")?.trim();
      const env = projects ? { ...process.env, RUNBACK_PROJECTS_DIR: projects } : undefined;
      const r = await starter.start({ enginePath, dataDir, env, log: (line) => this.output.appendLine(line) });
      if (r.ok) {
        this.autoStartError = null;
        const ours = starter.pids.includes(r.info.pid);
        this.output.appendLine(ours ? `[runback] Runback is running on port ${r.info.port}; it stops when this window closes.` : `[runback] Another Runback started meanwhile (port ${r.info.port}); using that one.`);
      } else {
        this.autoStartError = r.message;
        this.output.appendLine(`[runback] ${r.message}`);
        starter.stop();
      }
      this.starting = null;
      await this.connect();
    })();
  }

  private async heartbeat(): Promise<void> {
    if (!this.client) {
      await this.connect();
      return;
    }
    try {
      const st = await this.client.get<{ sandbox: { available: boolean; detail: string } }>("/api/status");
      this.set({ docker: st.sandbox });
      // Milestone 22: "VS Code: open" for this folder in the web app's Code list.
      if (this.state.folder) await this.client.post("/api/editor/presence", { folder: this.state.folder }).catch(() => undefined);
      // Milestone 24: chats started from Runback web on this computer appear in the list without a reload.
      if (this.state.folder) {
        const chats = await this.client.get<ChatSummary[]>(`/api/editor/chats?folder=${encodeURIComponent(this.state.folder)}`).catch(() => null);
        if (chats && JSON.stringify(chats) !== JSON.stringify(this.state.chats)) this.set({ chats });
      }
    } catch {
      await this.connect(); // the server went away (or restarted with a new token)
    }
  }

  private async loadAll(): Promise<void> {
    if (!this.client || !this.state.folder) return;
    try {
      const [chats, config, info] = await Promise.all([
        this.client.get<ChatSummary[]>(`/api/editor/chats?folder=${encodeURIComponent(this.state.folder)}`),
        this.client.get<{ models: Array<ModelChoice & { scripted?: boolean }> }>("/api/config"),
        this.client.get<ViewState["folderInfo"]>(`/api/editor/folder-info?folder=${encodeURIComponent(this.state.folder)}`),
      ]);
      this.set({ chats, models: config.models.map((m) => ({ id: m.id, label: m.label, provider: m.provider, available: m.available, reason: m.reason })), folderInfo: info, error: null });
      await this.refreshLocks();
      await this.refreshChips();
      if (this.state.chat) await this.openChat(this.state.chat.id);
    } catch (err) {
      this.set({ error: (err as Error).message });
    }
  }

  // ---------------------------------------------------------------- chats

  /** The runback.runCommands setting: where new chats run commands. */
  private defaultCommands(): "computer" | "docker" {
    return vscode.workspace.getConfiguration("runback").get<string>("runCommands") === "docker" ? "docker" : "computer";
  }

  /** The runback.autoApprove setting: whether new chats approve everything without asking. */
  private defaultAutoApprove(): boolean {
    return vscode.workspace.getConfiguration("runback").get<boolean>("autoApprove") === true;
  }

  /** The runback.agent setting: Auto, one agent or a team, in new chats. */
  private defaultAgent(): AgentChoice {
    const v = vscode.workspace.getConfiguration("runback").get<string>("agent");
    return v === "direct" || v === "team" ? v : "auto";
  }

  /** Milestone 22: the Agent picker: the default for new chats, and the open chat from its next message on. */
  async setAgent(orchestration: AgentChoice): Promise<void> {
    this.set({ orchestration });
    try {
      await vscode.workspace.getConfiguration("runback").update("agent", orchestration, vscode.ConfigurationTarget.Global);
      if (this.client && this.state.chat) await this.client.post(`/api/editor/chats/${this.state.chat.id}/agent`, { orchestration });
    } catch (err) {
      this.set({ error: (err as Error).message });
    }
  }

  /** "Approve: Auto" on or off: the default for new chats, and the open chat at once (a waiting request is approved). */
  async setAutoApprove(autoApprove: boolean): Promise<void> {
    this.set({ autoApprove });
    try {
      await vscode.workspace.getConfiguration("runback").update("autoApprove", autoApprove, vscode.ConfigurationTarget.Global);
      if (this.client && this.state.chat) await this.client.post(`/api/editor/chats/${this.state.chat.id}/auto-approve`, { autoApprove });
    } catch (err) {
      this.set({ error: (err as Error).message });
    }
  }

  /** Switch where commands run: the default for new chats, and the open chat from its next turn on. */
  async setCommands(commands: "computer" | "docker"): Promise<void> {
    this.set({ commands });
    try {
      await vscode.workspace.getConfiguration("runback").update("runCommands", commands, vscode.ConfigurationTarget.Global);
      if (this.client && this.state.chat) await this.client.post(`/api/editor/chats/${this.state.chat.id}/commands`, { commands });
    } catch (err) {
      this.set({ error: (err as Error).message });
    }
  }

  async openChat(id: string): Promise<void> {
    if (!this.client) return;
    const chat = await this.client.get<ChatView>(`/api/editor/chats/${id}`);
    this.set({ chat, lastApply: null, commands: chat.commands === "docker" ? "docker" : chat.commands === "computer" ? "computer" : this.state.commands, autoApprove: chat.autoApprove === true, orchestration: chat.orchestration ?? this.state.orchestration });
    const latest = chat.turns[chat.turns.length - 1];
    if (latest && !["succeeded", "failed", "checks_failed", "cancelled", "step_limit", "time_limit", "budget_exceeded"].includes(latest.status)) this.follow(latest.id);
    else this.set({ live: null });
    await this.refreshFiles();
    await this.refreshOptions();
    await this.refreshCheckpoints();
  }

  newChat(): void {
    this.liveRunId = null;
    this.streamAbort?.abort();
    if (this.optionsTimer) clearTimeout(this.optionsTimer);
    this.set({ chat: null, live: null, changes: null, tested: null, options: null, checkpoints: [], branch: null, lastApply: null, lastRewind: null, notice: null, error: null, commands: this.defaultCommands(), autoApprove: this.defaultAutoApprove(), orchestration: this.defaultAgent() });
  }

  /** Send: unsaved files first (the agent only sees saved files), then the message with the attached context. */
  async send(message: string, opts: { unsaved?: "save" | "send"; chips?: boolean; quickFix?: boolean } = {}): Promise<string | null> {
    const client = this.client;
    const folder = this.state.folder;
    if (!client || !folder || !message.trim()) return null;
    const dirty = vscode.workspace.textDocuments.filter((d) => d.isDirty && d.uri.scheme === "file" && inside(folder, d.uri.fsPath));
    if (dirty.length) {
      const choice = opts.unsaved ?? (await vscode.window.showWarningMessage(
        `${dirty.length} file(s) have unsaved edits (${dirty.map((d) => path.basename(d.uri.fsPath)).join(", ")}). The agent works on a copy of your SAVED files.`,
        { modal: true },
        "Save all and send",
        "Send anyway",
      ).then((c) => (c === "Save all and send" ? "save" : c === "Send anyway" ? "send" : undefined)));
      if (!choice) return null;
      if (choice === "save") for (const d of dirty) await d.save();
    }
    // A quick fix's message carries its own context, so the usual chips aren't attached to it.
    const text = opts.chips === false ? message.trim() : composeMessage(message.trim(), this.chips);
    const sentTerminal = opts.chips !== false && this.chips.some((c) => c.kind === "terminal" && c.enabled);
    this.set({ busy: "Sending…", error: null, notice: null });
    try {
      let runId: string;
      if (!this.state.chat) {
        // Milestone 20: a branch starts with the conversation before that message as background.
        const branch = this.state.branch;
        if (branch && branch.status !== "ready") {
          this.set({ error: branch.status === "preparing" ? "The conversation before that message is still being prepared. Send again in a moment." : `The branch's context couldn't be prepared: ${branch.error ?? "unknown error"}. Cancel the branch to start a plain new chat.` });
          return null;
        }
        const importedContext = branch?.contextId ? { snapshotId: branch.contextId } : undefined;
        const r = await client.post<{ runId: string }>("/api/editor/chats", { folder, message: text, modelId: this.state.modelId, commands: this.state.commands, autoApprove: this.state.autoApprove, orchestration: opts.quickFix ? "auto" : this.state.orchestration, importedContext, ...(opts.quickFix ? { quickFix: true } : {}) });
        runId = r.runId;
        if (branch) this.set({ branch: null });
        await this.openChat(runId);
        this.set({ chats: await client.get<ChatSummary[]>(`/api/editor/chats?folder=${encodeURIComponent(folder)}`) });
      } else {
        const r = await client.post<{ queued: boolean; runId?: string; position?: number }>(`/api/editor/chats/${this.state.chat.id}/messages`, { message: text, ...(this.state.modelId !== this.currentChatModelChoice() ? { modelId: this.state.modelId } : {}) });
        if (r.queued) {
          this.set({ notice: `Queued (#${r.position}): sent when the current reply finishes.` });
          await this.openChat(this.state.chat.id);
          return null;
        }
        runId = r.runId!;
        await this.openChat(this.state.chat.id);
      }
      this.draft = "";
      if (sentTerminal) {
        // Sent once: still one click away, but not attached again by default until the next command.
        this.chipEnabled.set("terminal", false);
        this.refreshChipsSoon();
      }
      return runId;
    } catch (err) {
      this.set({ error: (err as Error).message });
      return null;
    } finally {
      this.set({ busy: null });
    }
  }

  /** The chat's own model setting (Auto if its latest turn was routed by Auto). */
  private currentChatModelChoice(): string {
    const latest = this.state.chat?.turns.at(-1);
    if (!latest) return "auto";
    try {
      return latest.route && JSON.parse(latest.route).mode === "auto" ? "auto" : latest.model_id;
    } catch {
      return latest.model_id;
    }
  }

  async stop(): Promise<void> {
    if (this.client && this.liveRunId) await this.client.post(`/api/editor/runs/${this.liveRunId}/cancel`);
  }

  /** Approve or deny a tool call the agent is waiting on (the same decision the web app offers). */
  async decide(approvalId: number, decision: "approved" | "denied", runId = this.state.live?.runId): Promise<void> {
    if (!this.client || !runId) return;
    try {
      await this.client.post(`/api/editor/runs/${runId}/approvals/${approvalId}`, { decision });
      // Milestone 19: a request from another model's try of the turn (shown on its row in "This turn").
      if (runId !== this.state.live?.runId) return void (await this.refreshOptions());
      if (this.state.live) this.set({ live: { ...this.state.live, approvals: this.state.live.approvals.filter((a) => a.id !== approvalId) } });
      this.follow(runId);
    } catch (err) {
      this.set({ error: (err as Error).message });
    }
  }

  async retry(): Promise<void> {
    if (this.client && this.liveRunId) {
      await this.client.post(`/api/editor/runs/${this.liveRunId}/retry`);
      this.follow(this.liveRunId);
    }
  }

  // ---------------------------------------------------------------- live progress
  // Milestone 18: pushed by the engine (Server-Sent Events, with the reply text while it's
  // written); asking every 700 ms is the fallback (older engine, a proxy, a broken stream).

  /** How the panel follows a reply right now. */
  transport: "stream" | "polling" | null = null;
  /** Where the stream is (tests point it elsewhere to simulate an engine without one). */
  streamPath = (runId: string) => `/api/editor/runs/${runId}/stream`;
  private streamFailures = 0;
  private streamAbort: AbortController | null = null;
  private liveTextRequest: string | null = null;

  private follow(runId: string): void {
    if (this.liveRunId !== runId) {
      this.liveRunId = runId;
      this.seq = 0;
      this.liveTextRequest = null;
      this.streamAbort?.abort();
      this.set({ live: null });
    }
    if (!this.polling) void this.pollLoop();
  }

  private async pollLoop(): Promise<void> {
    this.polling = true;
    try {
      while (this.client && this.liveRunId) {
        const runId = this.liveRunId;
        if (this.transport !== "polling") {
          const r = await this.streamRun(runId);
          if (r === "stop") break;
          if (r === "unsupported" || (r === "dropped" && ++this.streamFailures >= 3)) {
            this.transport = "polling";
            this.output.appendLine(`Live updates: the engine's stream isn't available (${r}), so the panel asks every ${POLL_ACTIVE_MS} ms instead.`);
          } else if (r === "dropped") await sleep(POLL_ACTIVE_MS);
          continue;
        }
        let p: Progress;
        try {
          p = await this.client.get<Progress>(`/api/editor/runs/${runId}/progress?afterSeq=${this.seq}`);
        } catch {
          await sleep(POLL_ACTIVE_MS);
          continue;
        }
        const next = await this.onProgress(runId, p);
        if (next === "stop") break;
        if (next === "wait") await sleep(POLL_ACTIVE_MS);
      }
    } finally {
      this.polling = false;
    }
  }

  /**
   * Follow one run over the engine's stream until it ends or breaks. "stop": nothing more to follow;
   * "next": follow liveRunId (the next turn, or you switched); "dropped": the connection broke;
   * "unsupported": this engine has no stream.
   */
  private async streamRun(runId: string): Promise<"stop" | "next" | "dropped" | "unsupported"> {
    const client = this.client!;
    const abort = new AbortController();
    this.streamAbort = abort;
    try {
      let res: Response;
      try {
        res = await fetch(`${client.base}${this.streamPath(runId)}?afterSeq=${this.seq}`, { headers: { authorization: `Bearer ${client.info.token}`, accept: "text/event-stream" }, signal: abort.signal });
      } catch {
        return abort.signal.aborted ? "next" : "dropped";
      }
      if (!res.ok || !res.body || !(res.headers.get("content-type") ?? "").startsWith("text/event-stream")) {
        await res.body?.cancel().catch(() => undefined);
        return "unsupported";
      }
      this.transport = "stream";
      this.streamFailures = 0;
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return runId === this.liveRunId ? "dropped" : "next";
        buf += decoder.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          let event = "";
          let data = "";
          for (const line of block.split("\n")) {
            if (line.startsWith("event: ")) event = line.slice(7);
            else if (line.startsWith("data: ")) data += line.slice(6);
          }
          if (!event || !data) continue; // a heartbeat or the retry hint
          if (runId !== this.liveRunId) return "next";
          if (event === "progress") {
            const next = await this.onProgress(runId, JSON.parse(data) as Progress);
            if (next !== "wait") return next;
          } else if (event === "text") this.onLiveText(runId, JSON.parse(data) as { requestId: string; from: number; text: string });
          else if (event === "end") return this.liveRunId === null ? "stop" : this.liveRunId === runId ? "dropped" : "next";
          else if (event === "error") return "dropped";
        }
      }
    } catch {
      return abort.signal.aborted || runId !== this.liveRunId ? "next" : "dropped";
    } finally {
      abort.abort();
      if (this.streamAbort === abort) this.streamAbort = null;
    }
  }

  /** The reply text the model is writing: appended in order, replaced when a new model call starts. */
  private onLiveText(runId: string, t: { requestId: string; from: number; text: string }): void {
    const live = this.state.live;
    if (!live || live.runId !== runId) return;
    const current = this.liveTextRequest === t.requestId ? (live.text ?? "") : "";
    if (t.from !== 0 && t.from !== current.length) return; // out of step: the next model call replaces it
    this.liveTextRequest = t.requestId;
    this.set({ live: { ...live, text: (t.from === 0 ? "" : current) + t.text } });
  }

  /** One progress update (pushed or polled). "wait": keep following this run. */
  private async onProgress(runId: string, p: Progress): Promise<"stop" | "next" | "wait"> {
    if (runId !== this.liveRunId) return "next";
    const prev = this.state.live?.runId === runId ? this.state.live : null;
    const lines = [...(prev?.lines ?? [])];
    for (const e of p.events) {
      if (e.seq <= this.seq && lines.some((l) => l.seq === e.seq)) continue;
      this.seq = Math.max(this.seq, e.seq);
      const text = describeEvent(e);
      if (text) lines.push({ seq: e.seq, text, at: e.created_at });
    }
    const waiting = p.events.length ? waitingFor(p.events) : (prev?.waiting ?? null);
    const running = p.run.status === "running" || p.run.status === "awaiting_approval";
    // Polled progress carries the whole text so far; the stream sends it in pieces (onLiveText).
    if (p.liveText !== undefined) this.liveTextRequest = p.liveText?.requestId ?? null;
    this.set({
      live: {
        runId,
        status: p.run.status,
        modelId: p.run.modelId,
        startedAt: p.run.startedAt,
        createdAt: p.run.createdAt,
        lines: lines.slice(-200),
        waiting: running ? waiting : null,
        stuck: running && p.heartbeatAgeMs !== null && p.heartbeatAgeMs > p.staleAfterMs,
        workerOffline: !p.worker.online && (p.run.status === "queued" || running),
        checkOnly: p.run.checkOnly,
        approvals: (p.approvals ?? []).map((a) => ({ id: a.id, tool: a.tool, summary: approvalSummary(a.tool, a.args), reason: a.reason })),
        text: p.liveText !== undefined ? (p.liveText?.text ?? null) : (prev?.text ?? null),
      },
    });
    if (!p.terminal && p.run.status !== "paused") return "wait";
    this.liveRunId = p.run.status === "paused" ? runId : null;
    if (this.state.chat && this.client) {
      const chat = await this.client.get<ChatView>(`/api/editor/chats/${this.state.chat.id}`);
      this.set({ chat });
      // A queued message may have started the next turn.
      const latest = chat.turns.at(-1);
      if (latest && latest.id !== runId && !["succeeded", "failed", "checks_failed", "cancelled"].includes(latest.status)) {
        this.follow(latest.id);
        return "next";
      }
    }
    await this.refreshFiles();
    await this.refreshOptions();
    await this.refreshCheckpoints();
    return "stop";
  }

  /** Wait until the open chat has no active reply (used by tests and commands). */
  async waitIdle(timeoutMs = 60_000): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (!this.liveRunId && !this.polling) {
        const latest = this.state.chat?.turns.at(-1);
        if (!latest || ["succeeded", "failed", "checks_failed", "cancelled", "paused"].includes(latest.status)) return;
        this.follow(latest.id);
      }
      await sleep(100);
    }
    throw new Error("Timed out waiting for the reply to finish.");
  }

  // ---------------------------------------------------------------- changes + what was tested

  private refreshTimer: NodeJS.Timeout | null = null;
  private refreshFilesSoon(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => void this.refreshFiles(), 400);
  }

  /** Changes of the latest agent turn, each with YOUR file's state now (unsaved editor text included), and tested vs yours. */
  async refreshFiles(): Promise<void> {
    const client = this.client;
    const chat = this.state.chat;
    const folderUri = this.folderUri;
    if (!client || !chat || !folderUri) return void this.set({ changes: null, tested: null });
    try {
      const raw = await client.get<Changes>(`/api/editor/chats/${chat.id}/changes`);
      this.rawChanges = raw;
      const files: NonNullable<ViewState["changes"]>["files"] = [];
      for (const f of raw.files) {
        const cur = await currentVersion(fileUri(folderUri, f.path));
        const d = decide({ path: f.path, change: f.change, binary: f.binary, baseKey: f.baseKey, agentKey: f.agentKey, currentKey: cur.key, dirty: cur.dirty, agentIsUtf8: true });
        // Milestone 20: a file locked for the agent never receives the agent's change.
        if (f.locked && d.action !== "already_applied") {
          files.push({ ...f, state: "not_applicable", reason: LOCKED_REASON });
          continue;
        }
        const state: FileState =
          d.action === "already_applied" ? "applied"
          : d.action === "not_applied" ? "not_applicable"
          : d.action === "conflict" ? (cur.dirty ? "unsaved" : "conflict")
          : "ready";
        files.push({ ...f, state, reason: "reason" in d ? d.reason : undefined });
      }
      const cmp = await client.post<Comparison>(`/api/editor/chats/${chat.id}/compare-tested`, {});
      const unsaved = vscode.workspace.textDocuments.filter((d) => d.isDirty && d.uri.scheme === "file" && inside(folderUri.fsPath, d.uri.fsPath)).map((d) => rel(folderUri.fsPath, d.uri.fsPath));
      this.set({
        changes: { runId: raw.runId, applyAllowed: raw.applyAllowed, status: raw.status, dropped: raw.snapshot?.dropped ?? [], files },
        tested: { tested: cmp.tested, comparison: cmp.comparison, unsaved },
      });
    } catch (err) {
      this.set({ error: (err as Error).message });
    }
  }

  async apply(paths?: string[]): Promise<ApplyResult | null> {
    const client = this.client;
    const folderUri = this.folderUri;
    await this.refreshFiles();
    const raw = this.rawChanges;
    if (!client || !folderUri || !raw?.runId) return null;
    if (!raw.applyAllowed) {
      this.set({ error: "Wait for the reply to finish before applying." });
      return null;
    }
    const chosen: ChangeFile[] = raw.files.filter((f) => !paths || paths.includes(f.path));
    const files = chosen.filter((f) => !f.locked);
    this.set({ busy: "Applying…", error: null });
    try {
      const result = await applyChanges(client, raw.runId, folderUri, files);
      // Milestone 20: locked files are left as they are, with the reason.
      result.notApplied.push(...chosen.filter((f) => f.locked).map((f) => ({ path: f.path, reason: LOCKED_REASON })));
      this.set({ lastApply: result });
      await this.refreshFiles();
      return result;
    } catch (err) {
      this.set({ error: `Apply failed: ${(err as Error).message}` });
      return null;
    } finally {
      this.set({ busy: null });
    }
  }

  /**
   * Milestone 19, "Apply part…": only some of the agent's change blocks in one text file. Same
   * safety rule as Apply: your file must still be the turn's starting version. `chosen` skips the
   * picker (tests); without it you pick the blocks. One undoable edit.
   */
  async applyPart(rel: string, chosen?: number[]): Promise<{ applied: number; of: number } | null> {
    const client = this.client;
    const folderUri = this.folderUri;
    await this.refreshFiles();
    const raw = this.rawChanges;
    if (!client || !folderUri || !raw?.runId) return null;
    if (!raw.applyAllowed) {
      this.set({ error: "Wait for the reply to finish before applying." });
      return null;
    }
    const f = raw.files.find((x) => x.path === rel);
    if (!f || f.change !== "modified" || f.binary) {
      this.set({ error: "Apply part works on text files the agent changed (not on new, deleted or binary files)." });
      return null;
    }
    if (f.locked) {
      this.set({ error: `${rel}: ${LOCKED_REASON}` });
      return null;
    }
    const file = (side: "base" | "agent") => client.bytes(`/api/editor/runs/${raw.runId}/file?side=${side}&path=${encodeURIComponent(rel)}`);
    const [baseBytes, agentBytes] = await Promise.all([file("base"), file("agent")]);
    if (!isUtf8(baseBytes) || !isUtf8(agentBytes)) {
      this.set({ error: "Apply part works on UTF-8 text files only." });
      return null;
    }
    const decode = (b: Uint8Array) => new TextDecoder("utf-8").decode(b);
    const base = decode(baseBytes);
    const agent = decode(agentBytes);
    const hunks = hunksOf(base, agent);
    let pick = chosen;
    if (!pick) {
      const items = hunks.map((h) => ({ ...describeHunk(h), index: h.index }));
      const picked = await vscode.window.showQuickPick(items, { canPickMany: true, title: `Apply part of ${rel}`, placeHolder: "Choose the changes to apply (the rest stays as it is)" });
      if (!picked?.length) return null;
      pick = picked.map((p) => p.index);
    }
    const uri = fileUri(folderUri, rel);
    const doc = await vscode.workspace.openTextDocument(uri);
    // Same rule as Apply: only onto the turn's starting version, never over your edits.
    if (textKey(doc.getText()) !== f.baseKey) {
      this.set({ error: `${rel}: ${doc.isDirty ? "you have unsaved edits in this file" : "you changed this file after the turn started"}, so nothing was applied.` });
      return null;
    }
    const wasDirty = doc.isDirty;
    const e = smallestEdit(doc.getText(), applyHunks(base, agent, pick), doc.eol === vscode.EndOfLine.CRLF ? "crlf" : "lf");
    if (e) {
      const edit = new vscode.WorkspaceEdit();
      edit.replace(uri, new vscode.Range(doc.positionAt(e.start), doc.positionAt(e.end)), e.text);
      if (!(await vscode.workspace.applyEdit(edit))) {
        this.set({ error: `VS Code rejected the edit to ${rel}; nothing was changed.` });
        return null;
      }
      if (!wasDirty) await doc.save();
    }
    this.set({ notice: `Applied ${pick.length} of ${hunks.length} change${hunks.length === 1 ? "" : "s"} to ${rel}. Ctrl+Z undoes it.`, error: null });
    await this.refreshFiles();
    return { applied: pick.length, of: hunks.length };
  }

  async discard(paths: string[]): Promise<void> {
    if (!this.client || !this.state.chat) return;
    try {
      await this.client.post(`/api/editor/chats/${this.state.chat.id}/discard`, { paths });
      await this.refreshFiles();
    } catch (err) {
      this.set({ error: (err as Error).message });
    }
  }

  async recheck(): Promise<string | null> {
    if (!this.client || !this.state.chat) return null;
    const dirty = vscode.workspace.textDocuments.filter((d) => d.isDirty && d.uri.scheme === "file" && this.state.folder && inside(this.state.folder, d.uri.fsPath));
    if (dirty.length) this.set({ notice: `Checking your SAVED files: ${dirty.map((d) => rel(this.state.folder!, d.uri.fsPath)).join(", ")} have unsaved edits that won't be included.` });
    try {
      const r = await this.client.post<{ runId: string }>(`/api/editor/chats/${this.state.chat.id}/recheck`);
      await this.openChat(this.state.chat.id);
      this.follow(r.runId);
      return r.runId;
    } catch (err) {
      this.set({ error: (err as Error).message });
      return null;
    }
  }

  // ---------------------------------------------------------------- Milestone 19: other models, retry stronger, second opinion

  private optionsTimer: NodeJS.Timeout | null = null;

  /** The latest agent turn's options. Asked again every second while a try or a review is still working. */
  async refreshOptions(): Promise<void> {
    const client = this.client;
    const chat = this.state.chat;
    if (this.optionsTimer) clearTimeout(this.optionsTimer);
    this.optionsTimer = null;
    if (!client || !chat) return void this.set({ options: null });
    try {
      const options = await client.get<TurnOptions>(`/api/editor/chats/${chat.id}/options`);
      if (this.state.chat?.id !== chat.id) return;
      this.set({ options });
      const pending = options.alternatives.some((a) => !FINISHED.includes(a.status)) || options.reviews.some((r) => r.status === "queued" || r.status === "running");
      if (pending) this.optionsTimer = setTimeout(() => void this.refreshOptions(), 1000);
    } catch (err) {
      // An engine from before Milestone 19 has no options: the panel just doesn't show them.
      this.set({ options: null, ...(err instanceof EngineError && err.status === 404 ? {} : { error: (err as Error).message }) });
    }
  }

  /** "Try with…": the same message on another model, from the turn's own starting files. The chat doesn't change. */
  async tryModel(modelId: string): Promise<string | null> {
    const client = this.client;
    const chat = this.state.chat;
    if (!client || !chat) return null;
    this.set({ busy: `Starting ${modelId}…`, error: null, notice: null });
    try {
      const r = await client.post<{ runId: string; modelId: string }>(`/api/editor/chats/${chat.id}/alternatives`, { modelId });
      this.set({ notice: `${r.modelId} is trying the same message from the same starting files. Your chat doesn't change unless you choose “Use this version”.` });
      await this.refreshOptions();
      return r.runId;
    } catch (err) {
      this.set({ error: (err as Error).message });
      return null;
    } finally {
      this.set({ busy: null });
    }
  }

  /** "Use this version" (a try's run id) or "Switch back" (null). */
  async adopt(runId: string | null): Promise<boolean> {
    const client = this.client;
    const chat = this.state.chat;
    if (!client || !chat) return false;
    try {
      await client.post(`/api/editor/chats/${chat.id}/adopt`, { runId });
      const model = this.state.options?.alternatives.find((a) => a.runId === runId)?.modelId;
      this.set({ lastApply: null, error: null, notice: runId ? `Using ${model ?? "that model"}'s version: Changes, Apply, what was tested and your next message follow it.` : "Switched back to the turn's own version." });
      await this.refreshFiles();
      await this.refreshOptions();
      return true;
    } catch (err) {
      this.set({ error: (err as Error).message });
      return false;
    }
  }

  /** A try's changes in VS Code's diff view (one file: opened at once; several: pick one). */
  async showAltChanges(runId: string, relPath?: string): Promise<void> {
    const client = this.client;
    const chat = this.state.chat;
    if (!client || !chat) return;
    const changes = await client.get<Changes>(`/api/editor/chats/${chat.id}/alternatives/${runId}/changes`);
    if (!changes.files.length) return void this.set({ notice: "That version changed no files." });
    const pick = relPath
      ? changes.files.find((f) => f.path === relPath)
      : changes.files.length === 1
        ? changes.files[0]
        : (await vscode.window.showQuickPick(changes.files.map((f) => ({ label: f.path, description: f.change, f })), { title: "Open which file's change?" }))?.f;
    if (!pick) return;
    const model = this.state.options?.alternatives.find((a) => a.runId === runId)?.modelId ?? "the other model";
    const base = this.versionUri(runId, pick.baseKey !== null ? "base" : "empty", pick.path);
    const agent = this.versionUri(runId, pick.agentKey !== null ? "agent" : "empty", pick.path);
    await vscode.commands.executeCommand("vscode.diff", base, agent, `${pick.path}: ${model}'s change (from the turn's start)`);
  }

  /** Stop another model's try that is still working (or waiting): the turn itself is not affected. */
  async stopTry(runId: string): Promise<void> {
    if (!this.client || !this.state.options?.alternatives.some((a) => a.runId === runId)) return;
    try {
      await this.client.post(`/api/editor/runs/${runId}/cancel`);
      await this.refreshOptions();
    } catch (err) {
      this.set({ error: (err as Error).message });
    }
  }

  /** "Retry on a stronger model": the engine's offer, started by your click (it is a paid request). */
  async escalate(): Promise<string | null> {
    const client = this.client;
    const chat = this.state.chat;
    if (!client || !chat) return null;
    try {
      const r = await client.post<{ runId: string; modelId: string }>(`/api/editor/chats/${chat.id}/escalate`, { approved: true });
      this.set({ notice: `Retrying on ${r.modelId}.`, error: null });
      await this.openChat(chat.id);
      this.follow(r.runId);
      return r.runId;
    } catch (err) {
      this.set({ error: (err as Error).message });
      return null;
    }
  }

  /** "Second opinion": the model you pick reviews the changes in use (read-only; only its provider gets the diff). */
  async secondOpinion(reviewer: string): Promise<number | null> {
    const client = this.client;
    const chat = this.state.chat;
    if (!client || !chat) return null;
    try {
      const r = await client.post<{ reviewId: number; reused: boolean; reviewer: string }>(`/api/editor/chats/${chat.id}/second-opinion`, { reviewer });
      this.set({ error: null, notice: r.reused ? `${r.reviewer} already reviewed exactly these changes; its result is below.` : `${r.reviewer} is reviewing the changes (read-only; only its provider receives the diff).` });
      await this.refreshOptions();
      return r.reviewId;
    } catch (err) {
      this.set({ error: (err as Error).message });
      return null;
    }
  }

  // ---------------------------------------------------------------- Milestone 20: locks

  /** The folder's locks (every chat in this folder gets them). */
  async refreshLocks(): Promise<void> {
    if (!this.client || !this.state.folder) return;
    try {
      const v = await this.client.get<LocksView>(`/api/editor/locks?folder=${encodeURIComponent(this.state.folder)}`);
      this.set({ locks: { list: v.locks, note: v.note } });
    } catch (err) {
      this.set({ error: (err as Error).message });
    }
  }

  /** A file or folder of this project as the engine names it ("src/a.js", "legacy/"), or null outside the folder. */
  private lockPathOf(uri: vscode.Uri): string | null {
    const folder = this.folderUri;
    if (!folder || uri.scheme !== "file" || !inside(folder.fsPath, uri.fsPath)) return null;
    const r = rel(folder.fsPath, uri.fsPath);
    try {
      return fs.statSync(uri.fsPath).isDirectory() ? `${r}/` : r;
    } catch {
      return r;
    }
  }

  /**
   * "Lock for the agent": the Explorer's selection, a path, the active editor's file, or (with nothing
   * given) files and folders you pick. Every chat in this folder gets the lock from its next turn.
   */
  async lock(target?: vscode.Uri | vscode.Uri[] | string): Promise<string[]> {
    const client = this.client;
    const folder = this.state.folder;
    if (!client || !folder) {
      this.set({ error: "Runback isn't connected, so nothing was locked." });
      return [];
    }
    let wanted: string[];
    if (typeof target === "string") wanted = [target];
    else {
      const uris = Array.isArray(target) ? target : target ? [target] : vscode.window.activeTextEditor ? [vscode.window.activeTextEditor.document.uri] : [];
      if (!uris.length) return this.lockPick();
      const outside = uris.filter((u) => this.lockPathOf(u) === null);
      if (outside.length) {
        this.set({ error: `Only files and folders inside ${path.basename(folder)} can be locked.` });
        return [];
      }
      wanted = uris.map((u) => this.lockPathOf(u)!);
    }
    const locked: string[] = [];
    let note: string | null = null;
    try {
      for (const p of wanted) {
        const r = await client.post<{ lock: { path: string }; locks: LocksView["locks"]; note: string | null }>("/api/editor/locks", { folder, path: p });
        locked.push(r.lock.path);
        note = r.note;
        this.set({ locks: { list: r.locks, note: r.note } });
      }
      this.set({ error: null, notice: `Locked for the agent: ${locked.join(", ")}. Every chat in this folder respects it from its next turn.${note ? ` ${note}` : ""}` });
      await this.refreshFiles();
    } catch (err) {
      this.set({ error: (err as Error).message });
    }
    return locked;
  }

  /** Pick files or folders to lock. */
  async lockPick(): Promise<string[]> {
    const folder = this.folderUri;
    if (!folder) return [];
    const picked = await vscode.window.showOpenDialog({ defaultUri: folder, canSelectFiles: true, canSelectFolders: true, canSelectMany: true, openLabel: "Lock for the agent", title: "Lock files or folders for the Runback agent" });
    return picked?.length ? this.lock(picked) : [];
  }

  /** "Unlock": a lock's path, a file (the lock that covers it), the active editor's file, or pick one. */
  async unlock(target?: vscode.Uri | string): Promise<string | null> {
    const client = this.client;
    const folder = this.state.folder;
    if (!client || !folder) return null;
    let p: string | null = null;
    if (typeof target === "string") p = target;
    else {
      const uri = target ?? vscode.window.activeTextEditor?.document.uri;
      const hit = uri ? this.lockView.hit(uri) : null;
      if (hit?.kind === "lock") p = hit.path;
      else if (uri && hit?.kind === "rule") {
        this.set({ error: `That file is protected by this chat's rule ${hit.ruleId} ("${hit.text}"), not by a lock. Rules from your messages stay for the whole chat.` });
        return null;
      } else if (this.state.locks.list.length) {
        p = (await vscode.window.showQuickPick(this.state.locks.list.map((l) => l.path), { title: "Unlock which file or folder?" })) ?? null;
      }
    }
    if (!p) return null;
    try {
      const r = await client.post<{ removed: string; locks: LocksView["locks"]; note: string | null }>("/api/editor/locks/remove", { folder, path: p });
      this.set({ locks: { list: r.locks, note: r.note }, error: null, notice: `Unlocked ${r.removed}: the agent may change it from the next turn.${r.note ? ` ${r.note}` : ""}` });
      await this.refreshFiles();
      return r.removed;
    } catch (err) {
      this.set({ error: (err as Error).message });
      return null;
    }
  }

  // ---------------------------------------------------------------- Milestone 20: checkpoints, rewind, branch

  async refreshCheckpoints(): Promise<void> {
    const client = this.client;
    const chat = this.state.chat;
    if (!client || !chat) return void this.set({ checkpoints: [] });
    try {
      const r = await client.get<{ checkpoints: Checkpoint[] }>(`/api/editor/chats/${chat.id}/checkpoints`);
      if (this.state.chat?.id === chat.id) this.set({ checkpoints: r.checkpoints });
    } catch (err) {
      if (!(err instanceof EngineError && err.status === 404)) this.set({ error: (err as Error).message });
    }
  }

  private checkpointLabel(runId: string): string {
    const n = this.state.checkpoints.find((c) => c.runId === runId)?.n;
    return n ? `before message ${n}` : "at that checkpoint";
  }

  /** "Compare with now": the files that differ since that message started; each opens as a diff. */
  async compareCheckpoint(runId: string, relPath?: string): Promise<SinceCheckpoint | null> {
    const client = this.client;
    const folderUri = this.folderUri;
    if (!client || !folderUri) return null;
    try {
      const since = await client.get<SinceCheckpoint>(`/api/editor/runs/${runId}/since`);
      const label = this.checkpointLabel(runId);
      const items = [
        ...since.changed.map((f) => ({ label: f.path, description: "changed since", path: f.path, then: true, now: true })),
        ...since.added.map((f) => ({ label: f.path, description: "new since", path: f.path, then: false, now: true })),
        ...since.deleted.map((f) => ({ label: f.path, description: "deleted since", path: f.path, then: true, now: false })),
      ];
      if (!items.length) {
        this.set({ notice: `Your saved files are the same as ${label}.`, error: null });
        return since;
      }
      const pick = relPath ? items.find((i) => i.path === relPath) : await vscode.window.showQuickPick(items, { title: `${items.length} file${items.length === 1 ? "" : "s"} differ from ${label}`, placeHolder: "Open which file? (left: then, right: your file now)" });
      if (pick) {
        const then = this.versionUri(runId, pick.then ? "base" : "empty", pick.path);
        const now = pick.now ? fileUri(folderUri, pick.path) : this.versionUri(runId, "empty", pick.path);
        await vscode.commands.executeCommand("vscode.diff", then, now, `${pick.path}: ${label} ↔ yours now`);
      }
      return since;
    } catch (err) {
      this.set({ error: (err as Error).message });
      return null;
    }
  }

  /**
   * "Rewind files": put files back exactly as they were when a message started. You pick the files
   * (all by default) and confirm. Text files change in ONE edit (one Ctrl+Z undoes it); files new
   * since are deleted and files deleted since are recreated; a file with unsaved edits is skipped.
   * `paths` and `confirm: false` skip the picker and the question (tests, Branch).
   */
  async rewind(runId: string, opts: { paths?: string[] | "all"; confirm?: boolean } = {}): Promise<NonNullable<ViewState["lastRewind"]> | null> {
    const client = this.client;
    const folderUri = this.folderUri;
    if (!client || !folderUri) return null;
    const label = this.checkpointLabel(runId);
    const n = this.state.checkpoints.find((c) => c.runId === runId)?.n ?? 0;
    try {
      const since = await client.get<SinceCheckpoint>(`/api/editor/runs/${runId}/since`);
      type Item = { path: string; what: "changed" | "added" | "deleted"; binary: boolean };
      const all: Item[] = [
        ...since.changed.map((f): Item => ({ path: f.path, what: "changed", binary: f.binary })),
        ...since.added.map((f): Item => ({ path: f.path, what: "added", binary: false })),
        ...since.deleted.map((f): Item => ({ path: f.path, what: "deleted", binary: f.binary })),
      ];
      const result = { at: new Date().toISOString(), n, restored: [] as string[], deleted: [] as string[], recreated: [] as string[], skipped: [] as Array<{ path: string; reason: string }> };
      if (!all.length) {
        this.set({ notice: `Nothing to rewind: your saved files are the same as ${label}.`, error: null, lastRewind: result });
        return result;
      }
      let picked = all;
      if (Array.isArray(opts.paths)) picked = all.filter((i) => (opts.paths as string[]).includes(i.path));
      else if (opts.paths !== "all") {
        const what = (i: Item) => (i.what === "changed" ? "changed since: put back" : i.what === "added" ? "new since: deleted" : "deleted since: recreated");
        const sel = await vscode.window.showQuickPick(all.map((i) => ({ label: i.path, description: what(i), picked: true, i })), { canPickMany: true, title: `Rewind files to ${label}`, placeHolder: "Choose the files to put back (all are selected)" });
        if (!sel?.length) return null;
        picked = sel.map((s) => s.i);
      }
      if (opts.confirm !== false) {
        const removing = picked.filter((i) => i.what === "added").length;
        const ok = await vscode.window.showWarningMessage(
          `Put ${picked.length} file${picked.length === 1 ? "" : "s"} back as ${picked.length === 1 ? "it was" : "they were"} ${label}?${removing ? ` ${removing} file${removing === 1 ? "" : "s"} created since will be deleted.` : ""} Files with unsaved edits are skipped. One Ctrl+Z undoes the text changes.`,
          { modal: true },
          "Rewind files",
        );
        if (ok !== "Rewind files") return null;
      }
      this.set({ busy: "Rewinding…", error: null });
      const base = (p: string) => client.bytes(`/api/editor/runs/${runId}/file?side=base&path=${encodeURIComponent(p)}`);
      const edit = new vscode.WorkspaceEdit();
      const textPaths: string[] = [];
      const toSave: vscode.TextDocument[] = [];
      const later: Array<() => Promise<void>> = [];
      for (const i of picked) {
        const uri = fileUri(folderUri, i.path);
        if ((await currentVersion(uri)).dirty) {
          result.skipped.push({ path: i.path, reason: "You have unsaved edits in this file; save or revert them first." });
          continue;
        }
        if (i.what === "added") {
          later.push(async () => {
            const e = new vscode.WorkspaceEdit();
            e.deleteFile(uri, { ignoreIfNotExists: true });
            if (await vscode.workspace.applyEdit(e)) result.deleted.push(i.path);
            else result.skipped.push({ path: i.path, reason: "Couldn't delete the file." });
          });
          continue;
        }
        const bytes = await base(i.path);
        if (i.what === "deleted" || i.binary || !isUtf8(bytes)) {
          later.push(async () => {
            const e = new vscode.WorkspaceEdit();
            e.createFile(uri, { overwrite: i.what !== "deleted", ignoreIfExists: false, contents: bytes });
            if (await vscode.workspace.applyEdit(e)) (i.what === "deleted" ? result.recreated : result.restored).push(i.path);
            else result.skipped.push({ path: i.path, reason: i.what === "deleted" ? "Couldn't recreate the file (it may exist now)." : "Couldn't write the file." });
          });
          continue;
        }
        const doc = await vscode.workspace.openTextDocument(uri);
        const e = smallestEdit(doc.getText(), new TextDecoder("utf-8").decode(bytes), doc.eol === vscode.EndOfLine.CRLF ? "crlf" : "lf");
        if (e) edit.replace(uri, new vscode.Range(doc.positionAt(e.start), doc.positionAt(e.end)), e.text);
        toSave.push(doc);
        textPaths.push(i.path);
      }
      if (textPaths.length) {
        if (await vscode.workspace.applyEdit(edit)) {
          result.restored.push(...textPaths);
          for (const d of toSave) await d.save();
        } else {
          result.skipped.push(...textPaths.map((p) => ({ path: p, reason: "VS Code rejected the edit; nothing was changed." })));
        }
      }
      for (const op of later) await op();
      const done = result.restored.length + result.deleted.length + result.recreated.length;
      this.set({ lastRewind: result, notice: `Rewound ${done} file${done === 1 ? "" : "s"} to ${label}.${result.skipped.length ? ` Skipped ${result.skipped.length}.` : ""}` });
      await this.refreshFiles();
      return result;
    } catch (err) {
      this.set({ error: `Rewind failed: ${(err as Error).message}` });
      return null;
    } finally {
      this.set({ busy: null });
    }
  }

  /**
   * "Branch from here": a new chat that starts where message N started: the conversation before it
   * as background, message N in the input box, and (if you choose) your files rewound to that
   * checkpoint. The original chat isn't changed. `rewind` / `confirm` skip the questions (tests).
   */
  async branch(runId: string, opts: { rewind?: boolean; confirm?: boolean } = {}): Promise<BranchStart | null> {
    const client = this.client;
    const chat = this.state.chat;
    if (!client || !chat) return null;
    const label = this.checkpointLabel(runId);
    let rewind = opts.rewind;
    if (rewind === undefined) {
      const choice = await vscode.window.showInformationMessage(
        `Start a new chat from ${label.replace("before ", "")}? It starts with the conversation before that message; this chat stays as it is.`,
        { modal: true },
        "Branch and rewind files",
        "Branch only",
      );
      if (!choice) return null;
      rewind = choice === "Branch and rewind files";
    }
    try {
      const b = await client.post<BranchStart>(`/api/editor/chats/${chat.id}/branch`, { turnId: runId });
      if (rewind && (await this.rewind(runId, { paths: "all", confirm: opts.confirm })) === null) return null;
      const status = !b.context || b.context.status === "ready" ? "ready" : b.context.status === "failed" ? "failed" : "preparing";
      const rewound = this.state.lastRewind;
      this.newChat();
      this.draft = b.message;
      this.set({
        branch: { fromChatId: b.chatId, fromTitle: b.title, n: b.n, contextId: b.context?.id ?? null, status, error: b.context?.error ?? undefined },
        prefill: { text: b.message, seq: (this.state.prefill?.seq ?? 0) + 1 },
        lastRewind: rewind ? rewound : null,
        notice: `New chat from message ${b.n} of “${b.title}”. Edit the message and send it.`,
      });
      if (status === "preparing" && b.context) void this.watchBranchContext(b.context.id);
      return b;
    } catch (err) {
      this.set({ error: (err as Error).message });
      return null;
    }
  }

  /** A long conversation is condensed by the worker first: wait for it (or for the branch to be cancelled). */
  private async watchBranchContext(id: number): Promise<void> {
    const until = Date.now() + 10 * 60_000;
    while (this.client && this.state.branch?.contextId === id && Date.now() < until) {
      try {
        const s = await this.client.get<ContextStatus>(`/api/editor/context/${id}`);
        if (s.status === "ready" || s.status === "failed") {
          if (this.state.branch?.contextId === id) this.set({ branch: { ...this.state.branch, status: s.status, error: s.error ?? undefined } });
          return;
        }
      } catch (err) {
        if (this.state.branch?.contextId === id) this.set({ branch: { ...this.state.branch, status: "failed", error: (err as Error).message } });
        return;
      }
      await sleep(1000);
    }
  }

  cancelBranch(): void {
    this.set({ branch: null, notice: null });
  }

  // ---------------------------------------------------------------- diffs

  private versionUri(runId: string, side: "base" | "agent" | "empty", relPath: string): vscode.Uri {
    return vscode.Uri.from({ scheme: DOC_SCHEME, path: `/${side}/${runId}/${relPath}` });
  }

  private async versionText(uri: vscode.Uri): Promise<string> {
    const [, side, runId, ...rest] = uri.path.split("/");
    if (side === "empty" || !this.client) return "";
    try {
      const bytes = await this.client.bytes(`/api/editor/runs/${runId}/file?side=${side}&path=${encodeURIComponent(rest.join("/"))}`);
      return bytes.includes(0) ? "(binary file: not shown)" : new TextDecoder("utf-8").decode(bytes);
    } catch {
      return "";
    }
  }

  /** Your file ↔ the agent's version; for a conflict, "agent" = the agent's change, "yours" = your change (both from the turn's start). */
  async openDiff(relPath: string, which?: "agent" | "yours"): Promise<void> {
    const raw = this.rawChanges;
    const folderUri = this.folderUri;
    if (!raw?.runId || !folderUri) return;
    const f = raw.files.find((x) => x.path === relPath);
    if (!f) return;
    const yours = fileUri(folderUri, relPath);
    const yoursExists = Boolean(openDocument(yours)) || fs.existsSync(yours.fsPath);
    const yoursSide = yoursExists ? yours : this.versionUri(raw.runId, "empty", relPath);
    const agent = f.agentKey !== null ? this.versionUri(raw.runId, "agent", relPath) : this.versionUri(raw.runId, "empty", relPath);
    const base = f.baseKey !== null ? this.versionUri(raw.runId, "base", relPath) : this.versionUri(raw.runId, "empty", relPath);
    if (which === "agent") return void vscode.commands.executeCommand("vscode.diff", base, agent, `${relPath}: the agent's change (from the turn's start)`);
    if (which === "yours") return void vscode.commands.executeCommand("vscode.diff", base, yoursSide, `${relPath}: your change (from the turn's start)`);
    await vscode.commands.executeCommand("vscode.diff", yoursSide, agent, `${relPath}: yours ↔ agent's version`);
  }

  // ---------------------------------------------------------------- chips, model, preview

  private chipTimer: NodeJS.Timeout | null = null;
  private refreshChipsSoon(): void {
    if (this.chipTimer) clearTimeout(this.chipTimer);
    this.chipTimer = setTimeout(() => void this.refreshChips(), 300);
  }

  async refreshChips(): Promise<void> {
    if (!this.state.folder) return;
    this.chips = await gatherChips(this.state.folder, this.chipEnabled, this.terminal.latest);
    this.set({ chips: this.chips.map(({ text: _t, ...c }) => c) });
  }

  toggleChip(id: string): void {
    const chip = this.chips.find((c) => c.id === id);
    if (!chip) return;
    chip.enabled = !chip.enabled;
    this.chipEnabled.set(chip.kind, chip.enabled);
    this.set({ chips: this.chips.map(({ text: _t, ...c }) => c) });
  }

  private previewTimer: NodeJS.Timeout | null = null;
  setDraft(message: string): void {
    this.draft = message;
    if (this.state.chat || !this.client || !this.state.folder) return;
    if (this.previewTimer) clearTimeout(this.previewTimer);
    this.previewTimer = setTimeout(async () => {
      try {
        const p = await this.client!.post<{ modelId: string; explanation: string; estimate?: { firstCallMaxCostUsd: number; maxCostUsd: number } }>("/api/editor/route-preview", { folder: this.state.folder, message: this.draft || "(empty)", modelId: this.state.modelId });
        this.set({ preview: { modelId: p.modelId, explanation: p.explanation, firstCallMaxCostUsd: p.estimate?.firstCallMaxCostUsd, maxCostUsd: p.estimate?.maxCostUsd } });
      } catch (err) {
        this.set({ preview: null, error: (err as Error).message });
      }
    }, 400);
  }

  setModel(modelId: string): void {
    this.set({ modelId });
    this.setDraft(this.draft);
  }

  // ---------------------------------------------------------------- quick fix

  /** Milestone 21: "Fix with Runback" on one problem: a new chat on it (Auto treats it as light work). */
  async fixProblem(uri?: vscode.Uri, diagnostic?: vscode.Diagnostic): Promise<string | null> {
    if (!uri || !diagnostic) {
      void vscode.window.showInformationMessage("Use Fix with Runback from the Quick Fix menu (the lightbulb, or Ctrl+.) on an error or warning.");
      return null;
    }
    const doc = await vscode.workspace.openTextDocument(uri);
    const facts = problemFacts(this.state.folder, doc, diagnostic);
    if (!facts) {
      this.set({ error: "That problem isn't an error or warning in a file of this folder, so Runback can't fix it here." });
      return null;
    }
    if (!this.client) await this.connect();
    if (!this.client) {
      void vscode.window.showWarningMessage("Runback isn't connected yet. Wait for it to start (or start it), then try the fix again.");
      return null;
    }
    await vscode.commands.executeCommand("runback.chat.focus");
    this.newChat();
    return this.send(quickFixMessage(facts), { chips: false, quickFix: true });
  }

  // ---------------------------------------------------------------- Milestone 23: link to Runback web

  /** The text of the confirmation: what is copied to the website and what it can do. */
  static readonly LINK_DETAIL =
    "The website gets a copy of this computer's VS Code chats: titles, your messages, the replies, status, model and cost, progress lines, approvals waiting, and the changed files with their diffs (up to a size limit). Keys and tokens Runback knows are removed first. The copy stays on the website while this computer is off, until you unlink.\n\n" +
    "View and continue from the browser: you can also send a follow-up, approve or deny, stop, start a task in a folder this computer offers (folders with VS Code chats, folders you open in VS Code with Runback, and the folders in your projects folder), or start a new project in your projects folder (its files are saved there). It all runs here, with this computer's models and keys. You apply changes to existing folders in VS Code.\n\n" +
    "View only: the website only shows the copy.";

  /** Runback: Link to Runback web. Arguments skip the questions (tests); the confirmation is skipped only when a mode is given. */
  async linkWeb(args?: { address?: string; code?: string; mode?: "continue" | "view" }): Promise<LinkStatus | null> {
    if (!this.client) await this.connect();
    const client = this.client;
    if (!client) {
      void vscode.window.showErrorMessage("Runback isn't running. Open the Runback panel (it starts Runback), then link again.");
      return null;
    }
    const now = await client.get<LinkStatus>("/api/editor/link");
    if (now.linked) {
      void vscode.window.showInformationMessage(`This computer is linked to ${now.address} as ${now.account}. To link it elsewhere, run "Runback: Unlink from Runback web" first.`);
      return now;
    }
    const address =
      args?.address ??
      (await vscode.window.showInputBox({
        title: "Link to Runback web (1 of 2)",
        prompt: "The website's address. On the website: Code → Link a computer shows it with a code.",
        placeHolder: "https://runback.example.com",
        value: this.context.globalState.get<string>("runback.webAddress") ?? "",
        ignoreFocusOut: true,
      }));
    if (!address) return null;
    const code =
      args?.code ??
      (await vscode.window.showInputBox({ title: "Link to Runback web (2 of 2)", prompt: "The one-time code the website shows (it lasts 10 minutes).", placeHolder: "ABCD-EFGH", ignoreFocusOut: true }));
    if (!code) return null;
    let mode = args?.mode;
    if (!mode) {
      const both = "View and continue from the browser";
      const view = "View only";
      const pick = await vscode.window.showWarningMessage(`Link this computer to ${address}?`, { modal: true, detail: Controller.LINK_DETAIL }, both, view);
      if (!pick) return null;
      mode = pick === view ? "view" : "continue";
    }
    try {
      const s = await client.post<LinkStatus>("/api/editor/link", { address, code, mode, name: os.hostname() });
      await this.context.globalState.update("runback.webAddress", address);
      this.output.appendLine(`[link] linked to ${s.address} as ${s.account} (${s.mode === "view" ? "view only" : "view and continue"})`);
      void vscode.window.showInformationMessage(`Linked to ${s.address} as ${s.account}. Your VS Code chats appear in Code on the website within a few seconds.`);
      return s;
    } catch (err) {
      void vscode.window.showErrorMessage(`Couldn't link: ${(err as Error).message}`);
      return null;
    }
  }

  /** Runback: Unlink from Runback web (the website drops this computer and its copies). */
  async unlinkWeb(confirm = true): Promise<LinkStatus | null> {
    const client = this.client;
    if (!client) return null;
    const now = await client.get<LinkStatus>("/api/editor/link");
    if (!now.linked) {
      void vscode.window.showInformationMessage("This computer isn't linked to a Runback website.");
      return now;
    }
    if (confirm) {
      const ok = await vscode.window.showWarningMessage(`Unlink this computer from ${now.address}?`, { modal: true, detail: "The website deletes its copy of this computer's chats. Your chats here stay." }, "Unlink");
      if (ok !== "Unlink") return null;
    }
    const s = await client.json<LinkStatus>("DELETE", "/api/editor/link");
    this.output.appendLine(`[link] unlinked from ${now.address}`);
    void vscode.window.showInformationMessage(`Unlinked from ${now.address}.`);
    return s;
  }

  // ---------------------------------------------------------------- engine location / start

  async locate(): Promise<void> {
    const pick = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, openLabel: "This is the Runback folder" });
    const dir = pick?.[0]?.fsPath;
    if (!dir) return;
    if (!isRunbackRepo(dir)) {
      void vscode.window.showErrorMessage("That folder isn't Runback (no package.json named handoff-lab).");
      return;
    }
    await vscode.workspace.getConfiguration("runback").update("enginePath", dir, vscode.ConfigurationTarget.Global);
    await this.connect();
  }

  /** A visible terminal in Runback's own folder (never in your project's folder). Tests pass a harmless command. */
  async start(command = "npm run demo"): Promise<vscode.Terminal | null> {
    const loc = this.location();
    if (!loc.enginePath) {
      await this.locate();
      if (!this.location().enginePath) return null;
    }
    const terminal = vscode.window.createTerminal({ name: "Runback", cwd: this.location().enginePath! });
    terminal.show();
    terminal.sendText(command);
    this.set({ notice: "Starting Runback in the terminal; this panel connects by itself when it's ready." });
    return terminal;
  }

  // ---------------------------------------------------------------- webview actions

  async handle(a: ViewAction): Promise<void> {
    try {
      switch (a.type) {
        case "ready":
          this.panelReadyAt = Date.now();
          for (const fn of this.listeners) fn(this.state);
          return;
        case "panelError":
          this.panelErrors.push(a.message);
          this.output.appendLine(`[panel] ${a.message}`);
          return;
        case "newChat":
          return this.newChat();
        case "openChat":
          return await this.openChat(a.id);
        case "send":
          await this.send(a.message);
          return;
        case "setModel":
          return this.setModel(a.modelId);
        case "setCommands":
          return await this.setCommands(a.commands);
        case "setAgent":
          return this.setAgent(a.orchestration);
        case "setAutoApprove":
          return await this.setAutoApprove(a.autoApprove === true);
        case "draft":
          return this.setDraft(a.message);
        case "toggleChip":
          return this.toggleChip(a.id);
        case "stop":
          return await this.stop();
        case "retry":
          return await this.retry();
        case "approval":
          return await this.decide(a.id, a.decision, a.runId);
        case "stopTry":
          return await this.stopTry(a.runId);
        case "openDiff":
          return await this.openDiff(a.path, a.which);
        case "applyAll":
          await this.apply();
          return;
        case "applyFile":
          await this.apply([a.path]);
          return;
        case "applyPart":
          await this.applyPart(a.path);
          return;
        case "tryModel":
          await this.tryModel(a.modelId);
          return;
        case "adopt":
          await this.adopt(a.runId);
          return;
        case "showAltChanges":
          return await this.showAltChanges(a.runId);
        case "escalate":
          await this.escalate();
          return;
        case "secondOpinion":
          await this.secondOpinion(a.reviewer);
          return;
        case "lockPick":
          await this.lockPick();
          return;
        case "unlock":
          await this.unlock(a.path);
          return;
        case "compareCheckpoint":
          await this.compareCheckpoint(a.runId);
          return;
        case "rewind":
          await this.rewind(a.runId);
          return;
        case "branch":
          await this.branch(a.runId);
          return;
        case "cancelBranch":
          return this.cancelBranch();
        case "discard":
          return await this.discard(a.paths);
        case "recheck":
          await this.recheck();
          return;
        case "refresh":
          this.autoStartError = null; // Try again: the automatic start may try once more
          this.autoStartTries = 0;
          await this.connect();
          await this.loadAll();
          return;
        case "startEngine":
          await this.start();
          return;
        case "locateEngine":
          return await this.locate();
        case "openAgentCopy": {
          const f = this.rawChanges?.files.find((x) => x.path === a.path);
          if (f?.agentPath) await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(f.agentPath));
          return;
        }
      }
    } catch (err) {
      this.set({ error: (err as Error).message });
    }
  }

  // ---------------------------------------------------------------- status bar

  private updateStatusBar(): void {
    const s = this.state;
    if (s.connection.state === "starting") {
      this.statusItem.text = "$(sync~spin) Runback: starting…";
      this.statusItem.tooltip = s.connection.message ?? "";
      return;
    }
    if (s.connection.state !== "connected") {
      this.statusItem.text = "$(debug-disconnect) Runback: not connected";
      this.statusItem.tooltip = s.connection.message ?? "";
      return;
    }
    const latest = s.chat?.turns.at(-1);
    const model = s.live?.modelId ?? latest?.model_id ?? (s.modelId === "auto" ? "Auto" : s.modelId);
    const turnCost = latest ? `$${latest.cost_usd.toFixed(4)}` : "";
    const chatCost = s.chat ? ` · chat $${s.chat.totalCostUsd.toFixed(4)}` : "";
    const auto = s.autoApprove ? " · $(zap) approve: auto" : "";
    const docker = s.commands === "computer" ? " · $(terminal) commands: this computer" : s.docker ? (s.docker.available ? " · $(vm-active) commands: Docker" : " · $(vm-outline) commands: Docker (not running)") : "";
    this.statusItem.text = `$(comment-discussion) Runback · ${model}${turnCost ? ` · ${turnCost}` : ""}${chatCost}${docker}${auto}`;
    let why = "";
    try {
      why = latest?.route ? (JSON.parse(latest.route).explanation as string) : "";
    } catch {
      why = "";
    }
    const tip = new vscode.MarkdownString();
    tip.appendText(`Model: ${model}\n`);
    if (why) tip.appendText(`Why: ${why}\n`);
    if (latest) tip.appendText(`This turn: $${latest.cost_usd.toFixed(4)} (${latest.input_tokens} in / ${latest.output_tokens} out, ${latest.cached_tokens} cached)\n`);
    if (s.chat) tip.appendText(`This chat: $${s.chat.totalCostUsd.toFixed(4)}\n`);
    if (s.docker) tip.appendText(`Docker: ${s.docker.available ? "available" : "not available"} (${s.docker.detail})`);
    this.statusItem.tooltip = tip;
  }

  /** Content key of your current text for a file (tests). */
  async yoursKey(relPath: string): Promise<string | null> {
    const folderUri = this.folderUri;
    if (!folderUri) return null;
    const doc = openDocument(fileUri(folderUri, relPath));
    return doc ? textKey(doc.getText()) : (await currentVersion(fileUri(folderUri, relPath))).key;
  }
}

const LOCKED_REASON = "Locked for the agent: unlock it to apply this change.";

/** What the agent wants to do, in one line: the exact command, or the tool and its file. */
function approvalSummary(tool: string, args: Record<string, unknown>): string {
  if (tool === "run_command") return String(args.command ?? "") + (args.background === "true" ? "   (keeps running in the background until the reply ends)" : "");
  const target = args.path ?? args.query ?? "";
  return `${tool}${target ? ` ${String(target)}` : ""}`;
}

function inside(folder: string, file: string): boolean {
  const r = path.relative(folder, file);
  return !!r && !r.startsWith("..") && !path.isAbsolute(r);
}

function rel(folder: string, file: string): string {
  return path.relative(folder, file).split(path.sep).join("/");
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
