import fs from "node:fs";
import path from "node:path";
import * as vscode from "vscode";
import { textKey } from "../../src/core/contentKey";
import { applyChanges, currentVersion, fileUri, openDocument, type ApplyResult } from "./apply";
import { decide } from "./applyRules";
import { composeMessage, gatherChips, type Chip } from "./chips";
import { EngineClient, isRunbackRepo, locateEngine, readEngineFile, type ChangeFile, type Changes, type ChatSummary, type ChatView, type Comparison, type ModelChoice, type Progress } from "./engine";
import { describeEvent, waitingFor } from "./events";
import type { FileState, ViewAction, ViewState } from "./viewState";

// Milestone 17: the extension's brain. One folder (the first workspace folder), one engine (the
// Runback server already running on this computer), one open chat at a time.

const POLL_ACTIVE_MS = 700;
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
    models: [],
    modelId: "auto",
    commands: "computer",
    autoApprove: false,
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
  /** When the chat panel last reported that it rendered (tests check this), and what went wrong in it. */
  panelReadyAt: number | null = null;
  panelErrors: string[] = [];

  constructor(private readonly context: vscode.ExtensionContext) {
    this.statusItem.command = "runback.focus";
    this.statusItem.show();
    this.disposables.push(this.statusItem, this.output);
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
    for (const t of this.timers) clearInterval(t);
    for (const d of this.disposables) d.dispose();
  }

  onState(fn: (s: ViewState) => void): vscode.Disposable {
    this.listeners.add(fn);
    fn(this.state);
    return { dispose: () => this.listeners.delete(fn) };
  }

  private set(patch: Partial<ViewState>): void {
    this.state = { ...this.state, ...patch };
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
      this.set({ folder, connection: { state: "not_running", enginePath: loc.enginePath, message: "Runback isn't running. Start it (opens a terminal) and this panel connects by itself." } });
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
    this.set({ folder, connection: { state: "connected", enginePath: loc.enginePath, port: info.port }, ...(this.state.chat ? {} : { commands: this.defaultCommands(), autoApprove: this.defaultAutoApprove() }) });
    if (changed) await this.loadAll();
    return true;
  }

  private async heartbeat(): Promise<void> {
    if (!this.client) {
      await this.connect();
      return;
    }
    try {
      const st = await this.client.get<{ sandbox: { available: boolean; detail: string } }>("/api/status");
      this.set({ docker: st.sandbox });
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
    this.set({ chat, lastApply: null, commands: chat.commands === "docker" ? "docker" : chat.commands === "computer" ? "computer" : this.state.commands, autoApprove: chat.autoApprove === true });
    const latest = chat.turns[chat.turns.length - 1];
    if (latest && !["succeeded", "failed", "checks_failed", "cancelled", "step_limit", "time_limit", "budget_exceeded"].includes(latest.status)) this.follow(latest.id);
    else this.set({ live: null });
    await this.refreshFiles();
  }

  newChat(): void {
    this.liveRunId = null;
    this.set({ chat: null, live: null, changes: null, tested: null, lastApply: null, notice: null, error: null, commands: this.defaultCommands(), autoApprove: this.defaultAutoApprove() });
  }

  /** Send: unsaved files first (the agent only sees saved files), then the message with the attached context. */
  async send(message: string, opts: { unsaved?: "save" | "send" } = {}): Promise<string | null> {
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
    const text = composeMessage(message.trim(), this.chips);
    this.set({ busy: "Sending…", error: null, notice: null });
    try {
      let runId: string;
      if (!this.state.chat) {
        const r = await client.post<{ runId: string }>("/api/editor/chats", { folder, message: text, modelId: this.state.modelId, commands: this.state.commands, autoApprove: this.state.autoApprove });
        runId = r.runId;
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
  async decide(approvalId: number, decision: "approved" | "denied"): Promise<void> {
    const runId = this.state.live?.runId;
    if (!this.client || !runId) return;
    try {
      await this.client.post(`/api/editor/runs/${runId}/approvals/${approvalId}`, { decision });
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

  // ---------------------------------------------------------------- live progress (polling, 700 ms)

  private follow(runId: string): void {
    if (this.liveRunId !== runId) {
      this.liveRunId = runId;
      this.seq = 0;
      this.set({ live: null });
    }
    if (!this.polling) void this.pollLoop();
  }

  private async pollLoop(): Promise<void> {
    this.polling = true;
    try {
      while (this.client && this.liveRunId) {
        const runId = this.liveRunId;
        let p: Progress;
        try {
          p = await this.client.get<Progress>(`/api/editor/runs/${runId}/progress?afterSeq=${this.seq}`);
        } catch {
          await sleep(POLL_ACTIVE_MS);
          continue;
        }
        if (runId !== this.liveRunId) continue;
        const prev = this.state.live?.runId === runId ? this.state.live : null;
        const lines = [...(prev?.lines ?? [])];
        for (const e of p.events) {
          this.seq = Math.max(this.seq, e.seq);
          const text = describeEvent(e);
          if (text) lines.push({ seq: e.seq, text, at: e.created_at });
        }
        const allEvents = p.events.length ? p.events : [];
        const waiting = allEvents.length ? waitingFor(allEvents) : (prev?.waiting ?? null);
        const running = p.run.status === "running" || p.run.status === "awaiting_approval";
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
          },
        });
        if (p.terminal || p.run.status === "paused") {
          this.liveRunId = p.run.status === "paused" ? runId : null;
          if (this.state.chat) {
            const chat = await this.client.get<ChatView>(`/api/editor/chats/${this.state.chat.id}`);
            this.set({ chat });
            // A queued message may have started the next turn.
            const latest = chat.turns.at(-1);
            if (latest && latest.id !== runId && !["succeeded", "failed", "checks_failed", "cancelled"].includes(latest.status)) {
              this.follow(latest.id);
              continue;
            }
          }
          await this.refreshFiles();
          if (p.run.status === "paused") break;
          break;
        }
        await sleep(POLL_ACTIVE_MS);
      }
    } finally {
      this.polling = false;
    }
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
    const files: ChangeFile[] = raw.files.filter((f) => !paths || paths.includes(f.path));
    this.set({ busy: "Applying…", error: null });
    try {
      const result = await applyChanges(client, raw.runId, folderUri, files);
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
    this.chips = await gatherChips(this.state.folder, this.chipEnabled);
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
          return await this.decide(a.id, a.decision);
        case "openDiff":
          return await this.openDiff(a.path, a.which);
        case "applyAll":
          await this.apply();
          return;
        case "applyFile":
          await this.apply([a.path]);
          return;
        case "discard":
          return await this.discard(a.paths);
        case "recheck":
          await this.recheck();
          return;
        case "refresh":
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
