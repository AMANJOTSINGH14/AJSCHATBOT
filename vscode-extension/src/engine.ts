import fs from "node:fs";
import path from "node:path";

// Milestone 17: how the extension finds and talks to the Runback server that is already running.
// The server writes <data dir>/engine.json (port, pid, token) when it starts. The token stays in the
// extension host: the chat panel's web page never sees it.

export interface EngineInfo {
  port: number;
  pid: number;
  token: string;
  dataDir: string;
  startedAt: string;
}

export interface EngineLocation {
  /** The Runback repository (package.json "handoff-lab"). */
  enginePath: string | null;
  dataDir: string | null;
}

export function isRunbackRepo(dir: string | null | undefined): boolean {
  if (!dir) return false;
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).name === "handoff-lab";
  } catch {
    return false;
  }
}

/** Settings first, then (development) the repository this extension was loaded from. */
export function locateEngine(settings: { enginePath?: string; dataDir?: string }, extensionPath: string, env: NodeJS.ProcessEnv = process.env): EngineLocation {
  const candidates = [settings.enginePath, env.RUNBACK_ENGINE_PATH, path.dirname(extensionPath)].filter((p): p is string => Boolean(p && p.trim()));
  const enginePath = candidates.find(isRunbackRepo) ?? null;
  const dataDir = settings.dataDir?.trim() || env.RUNBACK_DATA_DIR || (enginePath ? path.join(enginePath, ".data") : null);
  return { enginePath, dataDir };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function readEngineFile(dataDir: string): EngineInfo | null {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(dataDir, "engine.json"), "utf8")) as EngineInfo;
    if (!info.port || !info.token || !info.pid) return null;
    return alive(info.pid) ? info : null;
  } catch {
    return null;
  }
}

export class EngineError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export class EngineClient {
  constructor(readonly info: EngineInfo) {}

  get base(): string {
    return `http://127.0.0.1:${this.info.port}`;
  }

  async raw(method: string, url: string, body?: unknown): Promise<Response> {
    return fetch(`${this.base}${url}`, {
      method,
      headers: { authorization: `Bearer ${this.info.token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async json<T>(method: string, url: string, body?: unknown): Promise<T> {
    const res = await this.raw(method, url, body);
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    if (!res.ok) throw new EngineError((data as { error?: string } | null)?.error ?? `${res.status} ${res.statusText}`, res.status);
    return data as T;
  }

  async bytes(url: string): Promise<Uint8Array> {
    const res = await this.raw("GET", url);
    if (!res.ok) throw new EngineError(`${res.status} ${res.statusText}`, res.status);
    return new Uint8Array(await res.arrayBuffer());
  }

  get = <T>(url: string) => this.json<T>("GET", url);
  post = <T>(url: string, body: unknown = {}) => this.json<T>("POST", url, body);
}

// ---- Shapes returned by the engine (see src/server/editorService.ts) ----

export interface ChatSummary {
  id: string;
  title: string;
  createdAt: string;
  latestId: string;
  status: string;
  modelId: string;
  turns: number;
}

export interface TestedSummary {
  runId: string;
  at: string;
  label: string;
  kind: "agent" | "yours";
  verdict: string;
  checks: Array<{ label: string; status: string; command?: string }>;
  files: number;
}

export interface ChatTurn {
  id: string;
  message: string;
  final_text: string | null;
  status: string;
  model_id: string;
  route: string | null;
  cost_usd: number;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  checkOnly: boolean;
  error: string | null;
  pausedReason: string | null;
  snapshot: { files: number; ms: number; carried: string[]; dropped: Array<{ path: string; reason: string }>; alreadyApplied: string[] } | null;
}

/** Milestone 23: this computer's link to a Runback website (the token never leaves the engine). */
export interface LinkStatus {
  linked: boolean;
  address: string | null;
  account: string | null;
  mode: "continue" | "view" | null;
  name: string | null;
  computerId: string | null;
  connected: boolean;
  lastSyncAt: string | null;
  chatsCopied: number;
  lastError: string | null;
}

export interface ChatView {
  id: string;
  folder: string;
  title: string;
  turns: ChatTurn[];
  latestId: string;
  commands: "sandbox" | "computer" | "docker";
  autoApprove?: boolean;
  /** Milestone 22: the Agent picker (Auto, one agent, a team) for the next message. */
  orchestration?: "auto" | "direct" | "team";
  agentTurnId: string | null;
  totalCostUsd: number;
  queue: Array<{ id: number; message: string; status: string; error: string | null }>;
  tested: TestedSummary | null;
  /** Milestone 20: the rules this chat's messages set (the folder's locks are separate). */
  rules?: ChatRule[];
  /** Milestone 20: the conversation this chat started from (Branch from here, or an import). */
  background?: { title: string; covers: string; tokens: number; source: string; sourceChatId: string | null } | null;
}

export interface ChatRule {
  id: string;
  text: string;
  kind: "no_write" | "advisory";
  paths: string[];
  enforcement: "enforced" | "advisory";
  notes: string[];
}

export interface EngineEvent {
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface PendingApproval {
  id: number;
  tool: string;
  args: Record<string, unknown>;
  reason: string;
  createdAt: string;
}

export interface Progress {
  approvals: PendingApproval[];
  run: {
    id: string;
    status: string;
    modelId: string;
    route: { mode?: string; explanation?: string; tier?: string } | null;
    costUsd: number;
    steps: number;
    finalText: string | null;
    error: string | null;
    pausedReason: string | null;
    createdAt: string;
    startedAt: string | null;
    finishedAt: string | null;
    checkOnly: boolean;
  };
  events: EngineEvent[];
  heartbeatAgeMs: number | null;
  staleAfterMs: number;
  worker: { online: boolean; lastHeartbeatMsAgo?: number };
  terminal: boolean;
  /** Milestone 18: in polled progress only (the stream sends the text in pieces instead). */
  liveText?: { requestId: string; text: string; updatedAt: number } | null;
}

export interface ChangeFile {
  path: string;
  change: "added" | "modified" | "deleted";
  baseKey: string | null;
  agentKey: string | null;
  binary: boolean;
  size: number;
  carried: boolean;
  disk: "base" | "agent" | "other";
  agentPath: string | null;
  /** Milestone 20: locked for the agent since the turn: Apply skips it. */
  locked?: boolean;
}

export interface Changes {
  runId: string | null;
  status: string;
  applyAllowed: boolean;
  snapshot?: { at: string; files: number; ms: number; dropped: Array<{ path: string; reason: string }>; carried: string[] };
  files: ChangeFile[];
}

export interface Comparison {
  tested: TestedSummary | null;
  comparison: { match: boolean; differ: string[]; onlyYours: string[]; onlyTested: string[] } | null;
}

export interface ModelChoice {
  id: string;
  label: string;
  provider: string;
  available: boolean;
  reason?: string;
}

// ---- Milestone 19 (see src/server/editorOptions.ts) ----

/** One version of the latest agent turn: the turn itself, or another model's try of it. */
export interface TurnVersion {
  runId: string;
  modelId: string;
  status: string;
  verdict: string | null;
  checks: number;
  files: number | null;
  costUsd: number;
  error: string | null;
  pausedReason: string | null;
  reply: string | null;
  createdAt: string;
  finishedAt: string | null;
  /** Tool calls a try is waiting for you to decide. */
  approvals: Array<{ id: number; tool: string; args: Record<string, unknown>; reason: string }>;
}

export interface EscalationOffer {
  available: boolean;
  reason: string;
  trigger?: string;
  to?: string;
  toTier?: string;
  maxFirstCallUsd?: number;
  typicalCallUsd?: number;
}

export interface SecondOpinion {
  id: number;
  /** The model you picked (null: the turn's own model reviewed it). */
  reviewer: string | null;
  modelId: string | null;
  source: string | null;
  status: "queued" | "running" | "done" | "failed";
  verdict: string | null;
  effective: string | null;
  explanation: string | null;
  notes: string[];
  files: number;
  costUsd: number;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  diffHash: string;
}

// ---- Milestone 20 (see src/server/editorTimeline.ts) ----

export interface FolderLock {
  path: string;
  createdAt: string;
}

export interface LocksView {
  folder: string;
  locks: FolderLock[];
  note: string | null;
}

export interface Checkpoint {
  runId: string;
  n: number;
  message: string;
  at: string | null;
  createdAt: string;
  modelId: string;
  status: string;
  checkOnly: boolean;
  costUsd: number;
  tries: number;
  adopted: string | null;
  available: boolean;
  reason: string | null;
}

export interface SinceCheckpoint {
  runId: string;
  at: string;
  same: boolean;
  changed: Array<{ path: string; binary: boolean; key: string }>;
  added: Array<{ path: string }>;
  deleted: Array<{ path: string; binary: boolean; key: string }>;
}

export interface ContextStatus {
  id: number;
  status: "queued" | "running" | "ready" | "failed";
  tokens: number;
  throughTurn: number;
  error: string | null;
}

export interface BranchStart {
  chatId: string;
  runId: string;
  n: number;
  message: string;
  title: string;
  context: ContextStatus | null;
}

export interface TurnOptions {
  turnId: string | null;
  latestId: string;
  idle: boolean;
  adopted: string | null;
  tryBlocked: string | null;
  turn: TurnVersion | null;
  alternatives: TurnVersion[];
  escalation: EscalationOffer;
  reviewedRunId: string | null;
  reviews: SecondOpinion[];
}
