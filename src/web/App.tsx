import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ChatAnswer, Composer, Icon, Mark, SettingsDialog, type SettingsTab } from "./ChatUI";
import { EscalateCard, parseRoute, RoutingSettings, routingEventLine, TierPill, TurnBadge, type CardModel, type TurnRouting } from "./Routing";
import { AttachmentPicker, attachmentPrompt, encodeAttachment, type DraftAttachment } from "./AttachmentPicker";
import { supportsAttachments } from "../core/attachments";
import { account, logout, restricted, signedOut } from "./hostedAccount";
import { folderPermission, loadFolder, writeTurnFiles, type FolderSaveResult, type TurnFile } from "./localFolders";
import { BenchmarksView } from "./Benchmarks";
import { ConnectionPausedCard, SettingsView } from "./Connections";
import { contextWindowView, SOURCE_LABEL } from "./contextWindow";
import { CompareDialog, CompareView } from "./Compare";
import { IncognitoToggle, MemoryNote, MemorySettings, memoryPending, parseTurnMemory } from "./Memory";
import { CodeSetup, LinkDialog, LinkedChatView, parseLinked, useLinkedComputers, YourComputers, type LinkedComputer } from "./Linked";
import { AGENT_HELP, AgentChip, groupCodeChats, SpaceSwitch, spaceFromPath, spacePath, useCodeStatus, VsCodeChatPanel, type CodeStatus, type Space } from "./Code";
import { CodeStart, DeviceState, linkedDevice, thisDevice, useThisComputerFolders, type Device } from "./CodeStart";

// AJS UI (Milestone 3). All state lives on the server; closing this tab
// does not affect running jobs. The selected run is kept in the URL hash.

type Provider = "mock" | "openai" | "anthropic" | "gemini" | "groq";
type LiveProvider = "openai" | "anthropic" | "gemini" | "groq";
const LIVE: Array<{ id: LiveProvider; name: string }> = [
  { id: "anthropic", name: "Anthropic" },
  { id: "openai", name: "OpenAI" },
  { id: "gemini", name: "Google Gemini" },
  { id: "groq", name: "Groq" },
];

export interface ModelOption {
  id: string;
  provider: Provider;
  label: string;
  description: string;
  scripted: boolean;
  verification: "scripted" | "contract-tested" | "live-verified";
  contextWindow: number;
  contextNote?: string;
  pricing: { inputPerMTok: number; outputPerMTok: number };
  priceSource: string;
  available: boolean;
  reason: string;
  billing?: { basis: string; label: string };
  billingBlocked?: string;
  connectionLabel?: string;
  developer?: string;
  host?: string;
}
interface SandboxStatus {
  available: boolean;
  detail: string;
  image: string;
  limits: { memory: string; cpus: string; pids: number; user: string };
}
interface WorkerInfo {
  online: boolean;
  pid?: number;
}
interface Settings {
  maxSteps: number;
  maxDurationMs: number;
  maxCostUsd: number;
  writePolicy: "auto" | "ask";
  network: boolean;
  contextBudgetTokens?: number;
}
interface Constraint {
  id: string;
  text: string;
  source: "task" | "rules" | "lock";
  kind: "no_write" | "advisory";
  paths: string[];
  interpreted: string;
  enforcement: "enforced" | "advisory";
  notes: string[];
}
interface BlockedAttempt {
  constraintId: string;
  via: "tool" | "command" | "mount";
  tool: string;
  callId: string;
  paths: string[];
  detail: string;
  role?: string;
}
interface ConstraintReport {
  taskVerdict: "verified" | "checks_failed" | "unverified" | "not_applicable";
  protectedPaths: Array<{ constraintId: string; text: string; paths: string[]; unchanged: boolean; changedFiles: string[] }>;
  attempts: BlockedAttempt[];
  advisory: Array<{ id: string; text: string }>;
}
interface Config {
  attachmentsEnabled?: boolean;
  fixtures: string[];
  models: ModelOption[];
  /** Hosted people: the models the admin gave this person (absent = everything connected). */
  allowedModels?: string[];
  routing: { defaultModel: string; defaultAllowedProviders: LiveProvider[] };
  defaults: Settings;
  approvedCommands: string[];
  mcp: Array<{ name: string; description: string; allowedTools: string[] }>;
  sandbox: SandboxStatus;
  worker: WorkerInfo;
  /** Milestone 16: memory across chats (Settings → Memory). */
  memory?: { available: boolean; enabled: boolean; autoSave: boolean; search: boolean };
}
interface Candidate {
  modelId: string;
  provider: string;
  eligible: boolean;
  excluded: string[];
  firstCallMaxCostUsd: number;
}
interface RouteDecision {
  mode: "auto" | "manual";
  connection?: ConnectionInfo;
  modelId: string;
  provider: string;
  scripted: boolean;
  classification: { category: string; label: string; matched: string[] };
  basis: string;
  explanation: string;
  benchmark?: { passes: number; runs: number; passRate: number };
  candidates: Candidate[];
  estimate: { inputTokens: number; reservedOutputTokens: number; firstCallMaxCostUsd: number; maxCostUsd: number };
  /** Milestone 15: the difficulty tier Auto chose. */
  tier?: "light" | "standard" | "heavy";
}
export interface RunRow {
  id: string;
  task: string;
  source_kind: string;
  source_label: string;
  source_note: string | null;
  model_id: string;
  provider: string;
  status: string;
  settings: string;
  route: string | null;
  data_policy: string | null;
  final_text: string | null;
  error: string | null;
  paused_reason: string | null;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  steps: number;
  model_calls: number;
  attempts: number;
  orchestration: string | null;
  constraints: string | null;
  rules: string | null;
  parent_run_id?: string | null;
  connection_id?: string | null;
  /** Milestone 22: a VS Code chat's folder (its changes are applied in VS Code). */
  editor_folder?: string | null;
  pause_kind?: string | null;
  comparison_id?: string | null;
  branch_label?: string | null;
  handoff_kind?: string | null;
  output_dir?: string | null;
  review_before_save?: number;
  created_at: string;
}
export interface CheckResult {
  id: string;
  kind: "existing" | "agent_written" | "independent";
  label: string;
  command?: string;
  expected: "pass" | "fail";
  status: "passed" | "failed" | "not_run" | "preexisting_failure";
  detail: string;
  output?: string;
}
export interface Orchestration {
  strategy: "direct" | "team";
  reason: string;
  phase: string;
  roles: Record<string, { role: string; status: string; steps: number; modelCalls: number; usage: { inputTokens: number; outputTokens: number }; costUsd: number }>;
  plan?: { summary: string; parsed: boolean };
  merge?: { applied: Array<{ path: string; role: string; change: string }>; conflicts: Array<{ path: string; reason: string }> };
  checks?: CheckResult[];
  finalChecks?: CheckResult[];
  review?: { approve: boolean; issues: string[]; parsed: boolean };
  repair?: { reasons: string[] };
  verdict?: "verified" | "checks_failed" | "unverified" | "not_applicable";
  requirements?: Array<{ id: string; requirement: string; status: "verified" | "failed" | "needs_human" | "not_checked"; evidence: string }>;
  testSetup?: string;
  constraintReport?: ConstraintReport;
}
interface EventRow {
  seq: number;
  type: string;
  payload: Record<string, any>;
  created_at: string;
}
interface Approval {
  id: number;
  tool: string;
  args: string;
  reason: string;
  status: "pending" | "approved" | "denied";
}
interface FileChange {
  path: string;
  change: "added" | "modified" | "deleted";
  binary: boolean;
  patch: string;
}
interface ChatTurn extends TurnRouting {
  attachment_type?: string | null;
  attachment_name?: string | null;
  id: string;
  message: string;
  final_text: string | null;
  status: string;
  model_id?: string;
  /** Milestone 16: what memory did for this turn (JSON). */
  memory?: string | null;
}
interface ChatSummary {
  id: string;
  title: string;
  status: string;
  branch_label?: string;
  /** Milestone 22: Chat (plain chats) or Code (everything that works on files). */
  space?: Space;
  source_kind?: string;
  /** A VS Code chat's folder. */
  editor_folder?: string | null;
}
interface RunDetail {
  turns: ChatTurn[];
  run: RunRow;
  events: EventRow[];
  approvals: Approval[];
  changes: FileChange[];
  /** Messages you sent while a reply was still running (waiting), or that couldn't be sent (failed). */
  queue?: QueuedMessage[];
  /** Milestone 11: hash of the current diff, reviews of this turn, and a save decision that may be waiting. */
  diffHash?: string | null;
  reviews?: ChangeReview[];
  saveState?: SaveState | null;
  /** Milestone 12: context imported into this chat (loaded as background). */
  importedContext?: ImportedContextView | null;
}
interface ImportedContextView { title: string; covers: string; tokens: number; source: "file" | "chat"; pending: boolean; condensedTokens: number | null; redactions: number }
/** Context attached to the NEXT new chat (before it exists): a snapshot of another chat, or a chosen file. */
export interface PendingImport { snapshotId?: number; markdown?: string; title: string; covers: string; tokens: number; pending?: boolean; redactions?: number }
interface SnapshotView { id: number; status: "queued" | "running" | "ready" | "failed"; through_turn: number; pending_turn: number | null; tokens: number; budget_tokens: number; title: string | null; calls: number; cost_usd: number; error: string | null; refreshed_id: number | null; markdown: string | null }
const PENDING_IMPORT_KEY = account ? `ajs.pendingImport.${account.id}` : "ajs.pendingImport";
function readPendingImport(): PendingImport | null {
  try { const v = (account ? sessionStorage : localStorage).getItem(PENDING_IMPORT_KEY); return v ? JSON.parse(v) as PendingImport : null; } catch { return null; }
}
function writePendingImport(v: PendingImport | null) {
  try { const storage = account ? sessionStorage : localStorage; if (v) storage.setItem(PENDING_IMPORT_KEY, JSON.stringify(v)); else storage.removeItem(PENDING_IMPORT_KEY); } catch { /* the import still applies until the page is reloaded */ }
}
const coversLabel = (s: { through_turn: number; pending_turn: number | null }) => `${s.through_turn ? `messages 1–${s.through_turn}` : "no completed messages"}${s.pending_turn ? ` + message ${s.pending_turn} (reply pending)` : ""}`;
/** Ask for the chat's snapshot and wait while the worker compacts it (zero calls when it fits or is unchanged). */
async function currentSnapshot(chatId: string): Promise<{ snapshot: SnapshotView; reused: boolean }> {
  let r = await api<{ snapshot: SnapshotView; reused: boolean }>(`/api/chats/${encodeURIComponent(chatId)}/context-snapshot`, { method: "POST" });
  for (let i = 0; i < 600 && (r.snapshot.status === "queued" || r.snapshot.status === "running"); i++) {
    await new Promise((res) => setTimeout(res, 700));
    r = { ...r, ...(await api<{ snapshot: SnapshotView }>(`/api/context-snapshots/${r.snapshot.id}`)) };
  }
  if (r.snapshot.status !== "ready") throw new Error(r.snapshot.error ?? "The context could not be prepared.");
  return r;
}
interface QueuedMessage { attachment_name?: string | null; id: number; message: string; model_id: string | null; status: "waiting" | "failed"; error: string | null; review_before_save?: number }
export interface ChangeReview {
  id: number;
  diff_hash: string;
  trigger: "before_save" | "after_reply";
  source: "judge" | "team_reviewer" | null;
  status: "queued" | "running" | "done" | "failed";
  verdict: "pass" | "fail" | "uncertain" | null;
  effective: "pass" | "fail" | "uncertain" | null;
  explanation: string | null;
  evidence: Array<{ file?: string; note: string }>;
  notes: string[];
  files: Array<{ path: string; change: string }>;
  model_id: string | null;
  calls: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  error: string | null;
}
interface SaveState {
  state: "held" | "saved" | "not_saved";
  reason?: string;
  reviewId?: number;
  delayed?: boolean;
  result?: { written: string[]; deleted: string[]; conflicts: string[] };
}

const ACTIVE = new Set(["queued", "running", "awaiting_approval"]);
const DEFAULT_TASK = "Look around this project and write NOTES.md summarising what you find.";

/** The 2-minute flagship demo (scripted mock, $0). See docs/DEMO.md. */
export const FLAGSHIP = {
  fixture: "payment-alerts",
  task: "Fix the duplicate payment alerts: when two workers process the same event, both send an alert. Each event must produce exactly one alert. Keep the existing alert format compatible. Do not edit legacy/.",
  modelId: "mock-payment-careful-v1",
  contextBudgetTokens: 2800,
};

/** Low-level events hidden from the timeline unless "Show every event" is on. */
function isRoutine(e: EventRow): boolean {
  if (e.type === "permission") return e.payload.decision === "allow";
  return ["model_request", "provider_transmission", "context_gathered", "agent_finished", "role_started", "worker_claimed", "run_queued", "verification_started"].includes(e.type);
}
const VERIFICATION_LABEL: Record<ModelOption["verification"], string> = {
  scripted: "scripted mock",
  "contract-tested": "contract-tested (no live call verified)",
  "live-verified": "live-verified",
};

export async function api<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set("Content-Type", "application/json");
  if (account) headers.set("X-Runback-Account", account.id);
  const res = await fetch(url, { ...init, headers });
  // A proxy or tunnel can answer with its own HTML error page (e.g. a dropped connection): say so plainly.
  const body = await res.json().catch(() => {
    throw new Error(res.ok ? "The server sent an unexpected response. Please try again." : `The connection to AJS dropped (HTTP ${res.status}). Please try again in a moment.`);
  });
  if (account && (res.status === 401 || body.accountChanged)) signedOut();
  if (!res.ok) throw new Error(body.error ?? res.statusText);
  return body as T;
}

export function App() {
  const [config, setConfig] = useState<Config | null>(null);
  const [status, setStatus] = useState<{ sandbox: SandboxStatus; worker: WorkerInfo; pendingApprovals: number } | null>(null);
  const [chats, setChats] = useState<ChatSummary[]>([]);
  const [selected, setSelected] = useState<string | null>(() => location.hash.slice(1) || null);
  const [detail, setDetail] = useState<RunDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<SettingsTab | null>(() => location.hash === "#settings" ? (restricted ? "Project & model" : "Connections & billing") : null);
  const [sidebar, setSidebar] = useState(() => window.innerWidth > 760);
  const [draftNumber, setDraftNumber] = useState(0);
  const [search, setSearch] = useState<string | null>(null);
  // Milestone 22: Chat or Code. Code has its own address (/code), so it can stay open in its own tab.
  const [space, setSpaceState] = useState<Space>(() => spaceFromPath());
  const codeStatus = useCodeStatus(space === "code" && !(account && account.role !== "admin"));
  // Milestone 23: computers linked to this account (the hosted website only).
  const linked = useLinkedComputers(Boolean(account) && space === "code");
  const [linkOpen, setLinkOpen] = useState(false);
  const refreshRuns = useCallback(() => api<ChatSummary[]>("/api/chats").then(setChats).catch(e => setError(e.message)), []);
  const refreshConfig = useCallback(() => api<Config>("/api/config").then(setConfig).catch(e => setError(e.message)), []);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const navigate = (id: string | null) => {
    location.hash = id ?? "";
    setSelected(id);
    setError(null);
    if (window.innerWidth <= 760) setSidebar(false);
  };
  const openSettings = (section: SettingsTab) => {
    setTab(section);
    if (window.innerWidth <= 760) setSidebar(false);
  };
  const closeSettings = () => {
    setTab(null);
    if (selected === "settings") navigate(null);
    refreshConfig();
  };
  useEffect(() => {
    const sync = () => {
      const id = location.hash.slice(1) || null;
      setSelected(id);
      setError(null);
      if (id === "settings") setTab(restricted ? "Project & model" : "Connections & billing");
    };
    window.addEventListener("hashchange", sync);
    window.addEventListener("focus", refreshConfig);
    const syncSpace = () => setSpaceState(spaceFromPath());
    window.addEventListener("popstate", syncSpace);
    refreshConfig();
    refreshRuns();
    const t = setInterval(() => {
      api<NonNullable<typeof status>>("/api/status").then(setStatus).catch(() => {});
      refreshRuns();
    }, 2000);
    return () => { clearInterval(t); window.removeEventListener("hashchange", sync); window.removeEventListener("focus", refreshConfig); window.removeEventListener("popstate", syncSpace); };
  }, [refreshConfig, refreshRuns]);

  const loadDetail = useCallback(async (id: string) => {
    const d = await api<RunDetail>(`/api/runs/${id}`);
    if (selectedRef.current === id) setDetail(d);
  }, []);
  const comparisonId = selected?.startsWith("compare/") ? selected.slice("compare/".length) : null;
  const benchmarks = selected === "benchmarks";
  const settingsPage = selected === "settings";

  // Poll the selected run while it is active.
  useEffect(() => {
    if (!selected || selected.startsWith("compare/") || selected.startsWith("linked/") || selected === "benchmarks" || selected === "settings") return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    let memorySince = 0;
    const tick = async () => {
      try {
        const d = await api<RunDetail>(`/api/runs/${selected}`);
        if (stop) return;
        setDetail(d);
        // Memory is checked right after a reply finishes (one short call): show what it saved soon (for at most a minute).
        const memoryWait = d.turns.some((t) => memoryPending(parseTurnMemory(t.memory)));
        if (memoryWait && !memorySince) memorySince = Date.now();
        const waitMemory = memoryWait && Date.now() - memorySince < 60_000;
        // Poll fast while a reply runs or a queued message is about to go out.
        timer = setTimeout(tick, ACTIVE.has(d.run.status) || d.queue?.some((q) => q.status === "waiting") || d.reviews?.some((r) => r.status === "queued" || r.status === "running") ? 700 : waitMemory ? 1000 : 4000);
      } catch (e) {
        if (!stop) setError((e as Error).message);
      }
    };
    setDetail(null);
    tick();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [selected]);

  const sandbox = status?.sandbox ?? config?.sandbox;
  const worker = status?.worker ?? config?.worker;
  const home = !selected || settingsPage;
  const current = detail?.run.id === selected ? detail : null;
  const started = (id: string) => { refreshRuns(); navigate(id); };
  /** Switch between Chat and Code: that space's new-chat screen, at its own address. */
  const switchSpace = (s: Space) => {
    if (s !== space) history.pushState(null, "", spacePath(s));
    setSpaceState(s);
    setSearch(null);
    setDraftNumber((n) => n + 1);
    navigate(null);
  };
  // A chat opens in the space it belongs to (a link to a code chat opens Code).
  const linkedSel = parseLinked(selected);
  const openSpace: Space | null = benchmarks || comparisonId || linkedSel ? "code" : current ? (current.run.source_kind === "chat" ? "chat" : "code") : (chats.find((c) => c.id === selected)?.space ?? null);
  useEffect(() => {
    if (!openSpace || openSpace === space) return;
    history.replaceState(null, "", spacePath(openSpace) + location.hash);
    setSpaceState(openSpace);
  }, [openSpace]);
  const hostedPerson = Boolean(account && account.role !== "admin");
  // Milestone 24/26: where a new Code task runs. People on the website: one of their linked computers (never
  // this server). The admin and the local app: also "This computer". The choice is kept in this browser.
  const [destChoice, setDestChoice] = useState<string>(() => { try { return localStorage.getItem("runback.codeDestination") ?? ""; } catch { return ""; } });
  const thisFolders = useThisComputerFolders(space === "code" && !hostedPerson && home);
  // This computer is ready when a worker that runs Code chats is running (in Chat: any worker).
  const thisDev = hostedPerson ? null : thisDevice({ workerOnline: space === "code" ? (codeStatus ? codeStatus.runback.online : undefined) : worker?.online, sandboxAvailable: sandbox?.available, folders: thisFolders, models: config ? usableModels(config).map((m) => ({ id: m.id, label: m.label })) : [] });
  const devices: Device[] = [...(thisDev ? [thisDev] : []), ...(account ? linked.computers.map(linkedDevice) : [])];
  const dest = devices.some((d) => d.id === destChoice) ? destChoice : thisDev ? "this" : (devices.find((d) => !d.blocked) ?? devices[0])?.id ?? "";
  const chooseDest = (v: string) => {
    setDestChoice(v);
    try { localStorage.setItem("runback.codeDestination", v); } catch { /* used for this page anyway */ }
  };
  const openStarted = (id: string) => (id.startsWith("linked/") ? navigate(id) : started(id));
  const codeStart = (onDemo?: () => void) => <CodeStart devices={devices} deviceId={dest} onDevice={chooseDest} onOpen={openStarted} onDemo={restricted ? undefined : onDemo} onLink={account ? () => setLinkOpen(true) : undefined} />;
  const codeHome = space !== "code" ? undefined
    : hostedPerson && !linked.loaded ? () => <p className="loading">Loading your computers…</p>
    : hostedPerson && !linked.computers.length ? () => <CodeSetup onLink={() => setLinkOpen(true)} />
    : codeStart;
  // Top right: the chat's computer and its state (Milestone 26, instead of "Sandbox ready").
  const topDevice = space !== "code" ? thisDev
    : linkedSel ? devices.find((d) => d.id === linkedSel.computerId) ?? null
    : current || benchmarks || comparisonId ? thisDev
    : devices.find((d) => d.id === dest) ?? null;
  const spaceChats = chats.filter((c) => (c.space ?? "chat") === space && c.title.toLowerCase().includes((search ?? "").toLowerCase()));
  const chatItem = (c: ChatSummary) => <div className="history-item" key={c.id}>
    <button title={c.title} aria-current={inChat(c.id) ? "page" : undefined} onClick={() => navigate(c.id)}>
      {c.branch_label && <small>{c.branch_label}</small>}<span>{c.title}</span>{["paused", "awaiting_approval"].includes(c.status) && <i className="needs-attention" title={c.status} />}
    </button>
    <button className="icon-button delete-chat" title="Delete this chat permanently" aria-label={`Delete chat: ${c.title}`} onClick={() => deleteChat(c.id, c.title)}><Icon name="trash" /></button>
  </div>;
  /** True when `id` is the open chat or one of its turns (the sidebar lists each chat's latest turn). */
  const inChat = (id: string) => id === selected || Boolean(current?.turns.some((t) => t.id === id) && current.turns.some((t) => t.id === selected));
  const deleteChat = async (id: string, label: string) => {
    if (!window.confirm(`Delete "${label}" permanently?\n\nAll its messages, replies, timeline and AJS's copies of its files are removed. Your own folders are not touched. This can't be undone.`)) return;
    try {
      const r = await api<{ deleted: string[]; filesLeft: string[] }>(`/api/chats/${encodeURIComponent(id)}`, { method: "DELETE" });
      if (selected && r.deleted.includes(selected)) navigate(null);
      if (r.filesLeft.length) setError(`Chat deleted. Some of AJS's copies could not be removed yet (files in use): ${r.filesLeft.join(", ")}`);
      refreshRuns();
    } catch (e) { setError((e as Error).message); }
  };
  /** Milestone 23: unlink a computer from this account (its copied chats are deleted here; nothing changes on it). */
  const unlinkComputer = async (c: LinkedComputer) => {
    if (!window.confirm(`Unlink ${c.name}?\n\nThis website deletes its copy of that computer's chats. The chats on the computer stay. Link it again any time.`)) return;
    try {
      await api(`/api/link/computers/${encodeURIComponent(c.id)}`, { method: "DELETE" });
      if (linkedSel?.computerId === c.id) navigate(null);
      linked.reload();
    } catch (e) { setError((e as Error).message); }
  };
  const title = comparisonId ? "Comparison" : benchmarks ? "Benchmarks" : home ? "New chat" : linkedSel ? (linkedSel.folder ? "New chat on your computer" : linked.computers.find((c) => c.id === linkedSel.computerId)?.chats.find((c) => c.chatId === linkedSel.chatId)?.title ?? "Your computer") : current?.turns[0]?.message ?? "Conversation";

  // ---- Portable chat context (Milestone 12) ----
  const [pendingImport, setPendingImportState] = useState<PendingImport | null>(readPendingImport);
  const setPendingImport = (v: PendingImport | null) => { setPendingImportState(v); writePendingImport(v); };
  const [contextBusy, setContextBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [importPreview, setImportPreview] = useState<(PendingImport & { markdown: string; target: "home" | string }) | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const importTarget = useRef<"home" | string>("home");
  const runContext = async (label: string, fn: () => Promise<void>) => {
    setContextBusy(label); setError(null); setNotice(null);
    try { await fn(); } catch (e) { setError((e as Error).message); } finally { setContextBusy(null); }
  };
  const exportContext = (chatId: string) => runContext("Preparing the export…", async () => {
    const { snapshot, reused } = await currentSnapshot(chatId);
    const a = document.createElement("a");
    a.href = `/api/context-snapshots/${snapshot.id}/download${account ? `?account=${encodeURIComponent(account.id)}` : ""}`;
    a.download = "";
    document.body.appendChild(a); a.click(); a.remove();
    setNotice(`Exported ${coversLabel(snapshot)} · ~${snapshot.tokens.toLocaleString()} tokens${reused ? " (unchanged since the last export: reused, no model call)" : snapshot.calls ? ` · ${snapshot.calls} compaction call(s)` : " · no model call"}${snapshot.pending_turn ? ". A reply is still pending: export again after it finishes for the complete version." : "."}`);
  });
  const newChatWithImport = (chatId: string) => runContext("Preparing the context for a new chat…", async () => {
    const { snapshot } = await currentSnapshot(chatId);
    setPendingImport({ snapshotId: snapshot.id, title: snapshot.title ?? "chat", covers: coversLabel(snapshot), tokens: snapshot.tokens, pending: Boolean(snapshot.pending_turn) });
    setDraftNumber((n) => n + 1);
    navigate(null);
  });
  const chooseImport = (target: "home" | string) => { importTarget.current = target; fileInput.current?.click(); };
  const onImportFile = async (file: File | undefined) => {
    if (!file) return;
    await runContext("Reading the file…", async () => {
      const markdown = await file.text();
      const p = await api<{ title: string; covers: string; tokens: number; redactions: number; markdown: string }>("/api/context/preview", { method: "POST", body: JSON.stringify({ markdown }) });
      setImportPreview({ ...p, target: importTarget.current });
    });
    if (fileInput.current) fileInput.current.value = "";
  };
  const attachPreview = () => {
    const p = importPreview!;
    setImportPreview(null);
    if (p.target === "home") return setPendingImport({ markdown: p.markdown, title: p.title, covers: p.covers, tokens: p.tokens, redactions: p.redactions });
    runContext("Attaching the context…", async () => {
      await api(`/api/chats/${encodeURIComponent(p.target)}/context`, { method: "POST", body: JSON.stringify({ markdown: p.markdown }) });
      await loadDetail(p.target);
      setNotice(`Context attached as background (${p.covers}, ~${p.tokens.toLocaleString()} tokens). Your messages and draft are unchanged; it is used from your next message.`);
    });
  };
  return <div className={`studio ${sidebar ? "with-sidebar" : ""}`}>
    {sidebar && <>
      <button className="nav-scrim" aria-label="Close sidebar" onClick={() => setSidebar(false)} />
      <aside className="rail" aria-label="Workspace sidebar">
        <div className="brand"><button className="icon-button" title="Close sidebar" aria-label="Collapse sidebar" onClick={() => setSidebar(false)}><Icon name="panel" /></button><Mark /><strong>AJS</strong><SpaceSwitch space={space} onSwitch={switchSpace} /></div>
        <nav className="rail-nav">
          <button className="new-chat" onClick={() => { setDraftNumber(n => n + 1); navigate(null); }}><Icon name="newChat" />New chat</button>
          <button onClick={() => setSearch(search === null ? "" : null)} aria-expanded={search !== null}><Icon name="search" />Search chats</button>
          {!restricted && space === "code" && <button aria-current={benchmarks ? "page" : undefined} onClick={() => navigate("benchmarks")}><Icon name="chart" />Benchmarks</button>}
        </nav>
        <section className="history"><h2>{space === "code" ? "Code" : "Recent chats"}</h2>
          {search !== null && <input type="search" aria-label="Search recent chats" autoFocus placeholder="Search chats…" value={search} onChange={e => setSearch(e.target.value)} />}
          {space === "chat" ? <div className="history-items">{spaceChats.map(chatItem)}</div> : <div className="code-groups">
            {groupCodeChats(spaceChats, codeStatus).map((g) => <div className="code-group" key={g.key}>
              <h3 title={g.folder?.folder ?? g.chats[0]?.editor_folder ?? undefined}>{g.key === "projects" ? <>{g.label}</> : <><Icon name="code" />{g.label}</>}</h3>
              <div className="history-items">{g.chats.map(chatItem)}{!g.chats.length && <p className="muted">VS Code is open here. Start a chat in VS Code.</p>}</div>
            </div>)}
            {hostedPerson && <p className="muted">Code tasks run on your own computer: link it below.</p>}
            {account && <YourComputers computers={linked.computers} selected={selected} onOpen={(id) => navigate(id || null)} onLink={() => setLinkOpen(true)} onUnlink={unlinkComputer} />}
          </div>}
          {!spaceChats.length && <p className="muted">{space === "code" ? "Projects and VS Code chats will appear here." : "Your chats will appear here."}</p>}
        </section>
        <div className="rail-foot"><button onClick={() => openSettings(restricted ? "Project & model" : "Connections & billing")}><Icon name="settings" />Settings</button>
          {account?.role === "admin" && <a className="admin-link" href="/admin">Admin: people, limits and models</a>}
          {account && <button onClick={() => void logout().catch(e => setError(e.message))}>Sign out</button>}
          <div className="workspace-profile"><span className="profile-icon"><Icon name="terminal" /></span><div><b>{account?.email ?? "Local workspace"}</b><small><i className={worker?.online ? "online-dot" : "offline-dot"} />{worker?.online ? "Worker online" : "Worker offline"}</small></div></div>
        </div>
      </aside></>}
    <main className="stage">
      <div className="topbar">{!sidebar && <button className="icon-button" aria-label="Open sidebar" onClick={() => setSidebar(true)}><Icon name="panel" /></button>}
        <span className="crumb">{space === "code" ? "Code" : "Chat"}</span><span className="slash">/</span><span className="page-title">{title}</span>
        {current && !home && !benchmarks && !comparisonId && <div className="context-actions" role="group" aria-label="Chat context">
          <button className="secondary" disabled={Boolean(contextBusy)} title="Download a compact Markdown snapshot of this chat (paste it into any AI chat, or import it here later)" onClick={() => exportContext(current.run.id)}><Icon name="download" /><span>Export context</span></button>
          <button className="secondary" disabled={Boolean(contextBusy)} title="Attach an exported context file to this chat as background" onClick={() => chooseImport(current.run.id)}><Icon name="upload" /><span>Import context</span></button>
          <button className="secondary" disabled={Boolean(contextBusy)} title="Start a separate new chat with this chat's compact context already loaded (this chat stays as it is)" onClick={() => newChatWithImport(current.run.id)}><Icon name="newChat" /><span>New chat with import</span></button>
        </div>}
        {current && !home && !benchmarks && !comparisonId && <button className="icon-button delete-chat topbar-delete" title="Delete this chat permanently" aria-label="Delete this chat permanently" onClick={() => deleteChat(current.run.id, title)}><Icon name="trash" /></button>}
        <DeviceState device={topDevice} />
      </div>
      {!restricted && sandbox && !sandbox.available && current && current.run.source_kind !== "chat" && !current.run.editor_folder && <div className="banner bad">Sandbox unavailable. {sandbox.detail}</div>}
      {error && <div className="banner bad" role="alert">{error}</div>}
      {contextBusy && <div className="banner info" role="status">{contextBusy}</div>}
      {notice && <div className="banner ok" role="status">{notice} <button className="link" onClick={() => setNotice(null)}>Dismiss</button></div>}
      <input ref={fileInput} type="file" accept=".md,.markdown,.txt,text/markdown,text/plain" hidden onChange={(e) => onImportFile(e.target.files?.[0])} />
      {importPreview && <ImportPreviewCard preview={importPreview} onAttach={attachPreview} onCancel={() => setImportPreview(null)} />}
      {config && <StartRun key={`${space}-${draftNumber}`} space={space} codeHome={codeHome} config={config} onStarted={started} home={home} tab={tab} onTab={openSettings} close={closeSettings} pendingImport={pendingImport} onImportUsed={() => setPendingImport(null)} onChooseImport={() => chooseImport("home")} />}
      {benchmarks && <div className="work-page"><h1>Benchmarks</h1><BenchmarksView /></div>}
      {comparisonId && <div className="work-page"><h1>Comparison</h1><CompareView key={comparisonId} id={comparisonId} onOpenRun={navigate} /></div>}
      {linkedSel && (linkedSel.chatId
        ? <LinkedChatView key={selected!} computerId={linkedSel.computerId} chatId={linkedSel.chatId} onOpen={(id) => navigate(id || null)} />
        : <div className="welcome linked-new" key={selected!}><div className="welcome-inner">
          <h1>New chat on {devices.find((d) => d.id === linkedSel.computerId)?.name ?? "your computer"}</h1>
          <p className="welcome-sub">It runs on that computer, like a chat started in VS Code there.</p>
          <CodeStart devices={devices} deviceId={linkedSel.computerId} onDevice={(id) => { chooseDest(id); navigate(null); }} initialFolder={linkedSel.folder} onOpen={openStarted} />
        </div></div>)}
      {linkOpen && <LinkDialog computers={linked.computers} close={() => { setLinkOpen(false); linked.reload(); }} />}
      {!home && !benchmarks && !comparisonId && !linkedSel && (current && config ?
        <Conversation attachmentsEnabled={config.attachmentsEnabled} key={current.run.id} detail={current} models={config.models} allowedModels={config.allowedModels} reload={() => loadDetail(current.run.id)} onNavigate={started} codeStatus={codeStatus} /> :
        !error && <p className="loading">Loading conversation…</p>)}
    </main>
  </div>;
}

interface ChatDefaults {
  sourceKind: "chat" | "fixture" | "path" | "empty";
  fixture: string;
  folder: string;
  modelId: string;
  allowed: LiveProvider[];
  askWrites: boolean;
  network: boolean;
  orchestration: "auto" | "direct" | "team";
  maxSteps: number;
  maxMinutes: number;
  maxCost: number;
  rules: string;
  contextBudget: number;
  mcp: boolean;
}
const preferenceKey = "handoff-lab.chat-defaults.v1";

/** The model button's list: the models usable now (hosted people: the ones the admin gave them; else every connected model, or the scripted mocks when nothing is connected). */
function usableModels(config: Config): ModelOption[] {
  if (config.allowedModels) return config.models.filter((m) => config.allowedModels!.includes(m.id));
  const connected = config.models.filter((m) => !m.scripted && m.available && !m.billingBlocked);
  return connected.length ? connected : config.models.filter((m) => m.scripted);
}
function readChatDefaults(): Partial<ChatDefaults> {
  if (account) return account.preferences as Partial<ChatDefaults>;
  try { return JSON.parse(localStorage.getItem(preferenceKey) ?? "{}") ?? {}; }
  catch { return {}; }
}

function StartRun({ space, codeHome, config, onStarted, home, tab, onTab, close, pendingImport, onImportUsed, onChooseImport }: {
  /** Milestone 22: Chat starts plain chats; Code starts work on files (project chooser + Agent picker). */
  space: Space;
  /** Milestone 26 (Code): the start screen (Runs on + Folder), or the setup steps. "Try the demo" switches to the sample project here. */
  codeHome?: (onDemo: () => void) => ReactNode;
  config: Config; onStarted: (id: string) => void; home: boolean; tab: SettingsTab | null;
  onTab: (tab: SettingsTab) => void; close: () => void;
  /** Context to load as background into this new chat (Import context / New chat with import). */
  pendingImport: PendingImport | null; onImportUsed: () => void; onChooseImport: () => void;
}) {
  const [saved] = useState(readChatDefaults);
  const settingsChanged = useRef(false);
  const [task, setTask] = useState("");
  const hostedPerson = Boolean(account && account.role !== "admin");
  // Milestone 26: a chat in Chat is always Just chat. In Code, tasks start from the start screen (a folder on a
  // computer); this composer is used there only for the demo on a sample project.
  const [sourceKind, setSourceKind] = useState<"chat" | "fixture">(space === "chat" ? "chat" : "fixture");
  const [demo, setDemo] = useState(false);
  const [fixture, setFixture] = useState(saved.fixture ?? config.fixtures[0] ?? "");
  const [modelId, setModelId] = useState(saved.modelId ?? "auto");
  const [allowed, setAllowed] = useState<LiveProvider[]>(saved.allowed ?? config.routing.defaultAllowedProviders);
  const [askWrites, setAskWrites] = useState(saved.askWrites ?? false);
  const [network, setNetwork] = useState(saved.network ?? false);
  const [orchestration, setOrchestration] = useState<"auto" | "direct" | "team">(saved.orchestration ?? "auto");
  const [maxSteps, setMaxSteps] = useState(saved.maxSteps ?? config.defaults.maxSteps);
  const [maxMinutes, setMaxMinutes] = useState(saved.maxMinutes ?? config.defaults.maxDurationMs / 60_000);
  const [maxCost, setMaxCost] = useState(saved.maxCost ?? config.defaults.maxCostUsd);
  const [rules, setRules] = useState(saved.rules ?? "");
  const [contextBudget, setContextBudget] = useState(saved.contextBudget ?? 0);
  const [mcp, setMcp] = useState(saved.mcp ?? false);
  // Incognito: per new chat, never remembered.
  const [incognito, setIncognito] = useState(false);
  const [sending, setSending] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [previewKey, setPreviewKey] = useState("");

  const [preview, setPreview] = useState<{ route?: RouteDecision; constraints?: Constraint[]; connection?: ConnectionInfo; error?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const defaults = JSON.stringify({ fixture, modelId, allowed, askWrites, network, orchestration, maxSteps, maxMinutes, maxCost, rules, contextBudget, mcp });
  useEffect(() => {
    if (!settingsChanged.current) return;
    settingsChanged.current = false;
    if (account) {
      account.preferences = JSON.parse(defaults);
      void api("/account/preferences", { method: "PUT", body: defaults }).catch(e => setError(e.message));
      return;
    }
    try { localStorage.setItem(preferenceKey, defaults); } catch { /* The current chat still uses these settings. */ }
  }, [defaults]);

  const source = sourceKind === "chat" ? { kind: "chat" } : { kind: "fixture", name: fixture };
  // The model button next to Send: only the models usable right now (hosted people: the ones the admin
  // gave them; otherwise every connected model, or the scripted mocks when nothing is connected).
  // Auto is offered here too (local app only: hosted people use the models the admin gave them).
  // The full list stays in Settings → Project & model.
  const usableNow = usableModels(config);
  const picked = config.models.find((m) => m.id === modelId);
  const selectedModel = picked;
  const chipModels = !config.allowedModels && picked && !usableNow.includes(picked) && modelId !== "auto" ? [...usableNow, picked] : usableNow;
  const canAuto = !config.allowedModels;
  const isAuto = canAuto && modelId === "auto";
  // On Auto there is no chosen model yet: the server routes each message (and, with a file, only to models that accept it).
  const chosenModel = isAuto ? undefined : chipModels.find((m) => m.id === modelId) ?? chipModels[0];
  const effectiveModelId = isAuto ? "auto" : chosenModel?.id ?? modelId;
  // Choosing a model is consent to send this chat to its provider (as when switching models in a chat).
  const allowedProviders = chosenModel && !chosenModel.scripted && !allowed.includes(chosenModel.provider as LiveProvider) ? [...allowed, chosenModel.provider as LiveProvider] : allowed;
  const payload = {
    task: attachmentPrompt(task, file),
    ...(file ? { attachmentInfo: { name: file.name, mimeType: file.type, size: file.size } } : {}),
    source,
    modelId: effectiveModelId,
    dataPolicy: { allowedProviders },
    rules,
    settings: { writePolicy: askWrites ? "ask" : "auto", network, orchestration, maxSteps, maxDurationMs: maxMinutes * 60_000, maxCostUsd: maxCost, contextBudgetTokens: contextBudget, mcp },
  };
  const payloadKey = JSON.stringify(payload);

  // Route preview: computed locally on the server; nothing is sent to any provider.
  useEffect(() => {
    if (!payload.task) {
      setPreview(null);
      return;
    }
    let ignore = false;
    const t = setTimeout(() => {
      api<{ route: RouteDecision; constraints: Constraint[]; connection: ConnectionInfo }>("/api/route/preview", { method: "POST", body: payloadKey })
        .then(r => { if (!ignore) { setPreview(r); setPreviewKey(payloadKey); } })
        .catch(e => { if (!ignore) { setPreview({ error: e.message }); setPreviewKey(payloadKey); } });
    }, 300);
    return () => { ignore = true; clearTimeout(t); };
  }, [payloadKey, config]);

  const run = async () => {
    setSending(true);
    setError(null);
    try {
      // Enter can arrive while the debounced preview is still loading.
      if (!ready) {
        const next = await api<{ route: RouteDecision; constraints: Constraint[]; connection: ConnectionInfo }>("/api/route/preview", { method: "POST", body: payloadKey });
        setPreview(next);
        setPreviewKey(payloadKey);
        if (!next.route.scripted) {
          setError("Review the provider and billing details, then send your message.");
          return;
        }
      }
      const importedContext = pendingImport ? (pendingImport.snapshotId !== undefined ? { snapshotId: pendingImport.snapshotId } : { markdown: pendingImport.markdown }) : undefined;
      const { runId } = await api<{ runId: string }>("/api/runs", { method: "POST", body: JSON.stringify({ ...payload, attachment: await encodeAttachment(file), importedContext, ...(incognito ? { incognito: true } : {}) }) });
      setFile(null);
      setTask("");
      setIncognito(false);
      if (pendingImport) onImportUsed();
      onStarted(runId);
    } catch (e) {
      setError((e as Error).message);
    } finally { setSending(false); }
  };

  const live = config.models.filter((m) => !m.scripted);
  const mocks = config.models.filter((m) => m.scripted);
  const toggle = (p: LiveProvider) => setAllowed((a) => (a.includes(p) ? a.filter((x) => x !== p) : [...a, p]));

  const ready = previewKey === payloadKey && Boolean(preview?.route);
  const loadDemo = () => {
    setDemo(true);
    setTask(FLAGSHIP.task);
    setRules("");
    setSourceKind("fixture");
    setFixture(FLAGSHIP.fixture);
    setModelId(FLAGSHIP.modelId);
    setOrchestration("auto");
    setContextBudget(FLAGSHIP.contextBudgetTokens);
  };
  return <>
    {home && <div className="welcome"><div className="welcome-inner">
      <div className="welcome-mark"><Mark label="AJS" /></div>
      <h1>{space === "code" ? "What are we building?" : "What are we talking about?"}</h1>
      <p className="welcome-sub">{space === "code" ? (hostedPerson ? "Give your coding agent a task. It runs on your own computer, with its models and keys; you review and apply the changes in VS Code there." : "Give your coding agent a task on a folder or a project. Your VS Code chats are in the list on the left.") : "Ask anything. Projects, folders and VS Code chats are in Code."}</p>
      {space === "code" && codeHome && !demo ? codeHome(loadDemo) : <>
      <Composer placeholder={sourceKind === "chat" ? "Message AJS… (just chat: no project, no tools)" : undefined} value={task} onChange={setTask} send={run} disabled={!payload.task || sending || (!!file && !isAuto && !supportsAttachments(chosenModel?.provider)) || Boolean(previewKey === payloadKey && preview?.error)}>
        {space === "code" && <button type="button" className="tool-chip" title="The demo runs on a built-in sample project. Back to your folders" onClick={() => setDemo(false)}><Icon name="folder" /><span>Sample: {fixture} (demo)</span><Icon name="close" /></button>}
        {space === "code" && <AgentChip value={orchestration} onChange={(v) => { settingsChanged.current = true; setOrchestration(v); }} />}
        <label className="model-chip" title={isAuto ? "Auto picks the model for each message (Settings → Models & routing)" : "Model for this chat (all models: Settings → Project & model)"}>
          <span className="sr-only">Model for this chat</span>
          <select aria-label="Model for this chat" value={isAuto ? "auto" : chosenModel?.id ?? ""} disabled={!chipModels.length && !canAuto} onChange={(e) => { settingsChanged.current = true; setModelId(e.target.value); }}>
            {canAuto && <option value="auto">Auto</option>}
            {!chipModels.length && !canAuto && <option value="">No models available</option>}
            {chipModels.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
          </select>
        </label>
        {config.memory?.available && config.memory.enabled && <IncognitoToggle on={incognito} onChange={setIncognito} />}
        {config.attachmentsEnabled && <AttachmentPicker file={file} provider={chosenModel?.provider} anyModel={isAuto} sending={sending} onChange={setFile} onError={setError} />}
        {!pendingImport && <button type="button" className="tool-chip" title="Load an exported context file as background for this new chat" onClick={onChooseImport}><Icon name="upload" /><span>Import context</span></button>}
      </Composer>
      {pendingImport && <ContextChip title={pendingImport.title} covers={pendingImport.covers} tokens={pendingImport.tokens} pending={pendingImport.pending} note="Loaded once as background into this new chat; it starts with your next message." onRemove={onImportUsed} />}
      {payload.task && preview?.route && <details className="route-info"><summary>{preview.route.modelId}{preview.route.tier ? <> <TierPill tier={preview.route.tier} /></> : null} · {preview.connection?.billing.label ?? preview.route.provider} · Run details</summary>
        <p>{preview.route.explanation}</p>{preview.connection && <ConnectionLine info={preview.connection} provider={preview.route.provider} />}
        <small>Estimated first call up to ${preview.route.estimate.firstCallMaxCostUsd.toFixed(4)} · run limit ${preview.route.estimate.maxCostUsd}</small>
        {Boolean(preview.constraints?.length) && <ConstraintList constraints={preview.constraints!} title="Pinned rules" />}
      </details>}
      {payload.task && preview?.route && !preview.route.scripted && preview.connection && <ConnectionLine provider={preview.route.provider} info={preview.connection} />}
      {(error || (previewKey === payloadKey && preview?.error)) && <p className="error" role="alert">{error ?? preview?.error}</p>}
      {space === "code" && <div className="suggestions">
        <button onClick={() => setDemo(false)}><Icon name="folder" />Back to your folders</button>
        <button onClick={() => { setFixture("buggy-calculator"); setModelId("mock-fix-tests-v1"); setTask("Find the failing calculator test and fix the bug."); }}><Icon name="terminal" />Demo: fix a test</button>
      </div>}
      </>}
    </div></div>}
    {tab && <SettingsDialog tab={tab} onTab={onTab} close={close}>
      {tab === "Connections & billing" && <SettingsView />}
      {tab === "Models & routing" && <RoutingSettings models={config.models as CardModel[]} />}
      {tab === "Memory" && <MemorySettings />}
      {tab === "Project & model" && <div onChangeCapture={() => { settingsChanged.current = true; }}><h3>New chat defaults</h3>
      {!restricted && space === "code" && <p className="muted">Choose the computer and the folder in the message box: “Runs on” and “Folder” (a folder on that computer, a new folder, or an upload).</p>}
      {!restricted && space === "chat" && <p className="muted">Projects, folders and VS Code chats are in Code (the &lt;/&gt; button at the top left).</p>}
      {!restricted && sourceKind === "chat" && <p className="muted">In a chat, the Agent choice, rules about files, and sandbox settings don't apply. With no provider connected, a scripted demo chat model answers and says so; connect a real model in Connections &amp; billing.</p>}
      <label>
        Model
        <select value={modelId} onChange={(e) => setModelId(e.target.value)}>
          <option value="auto">Auto (recommended)</option>
          {LIVE.filter((p) => live.some((m) => m.provider === p.id)).map((p) => (
            <optgroup key={p.id} label={`${p.name} (one model for the whole run)`}>
              {live
                .filter((m) => m.provider === p.id)
                .map((m) => (
                  <option key={m.id} value={m.id} disabled={Boolean(m.available && m.billingBlocked)}>
                    {m.label} — {m.id}
                    {!m.available ? " (not connected: the run will wait for you to connect)" : m.billingBlocked ? " (excluded: Free API usage only)" : ` · ${m.billing?.label ?? ""}`}
                  </option>
                ))}
            </optgroup>
          ))}
          <optgroup label="Scripted mocks ($0, not real models)">
            {mocks.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </optgroup>
        </select>
        {selectedModel && (
          <small className="muted">
            {selectedModel.scripted ? <b>Scripted mock demonstration. </b> : <b>{VERIFICATION_LABEL[selectedModel.verification]}. </b>}
            {selectedModel.description}
          </small>
        )}
      </label>
      {!restricted && space === "code" && <label>
        Agent
        <select value={orchestration} onChange={(e) => setOrchestration(e.target.value as typeof orchestration)}>
          <option value="auto">Auto: one agent for most work, a team for larger coding tasks</option>
          <option value="direct">One agent</option>
          <option value="team">Team: planner → coder ∥ test writer → reviewer → ≤1 repair</option>
        </select>
        <small className="muted">{AGENT_HELP[orchestration]} Every role uses the same selected model. Results are judged by checks that actually run.</small>
      </label>}
      </div>}
      {tab === "Permissions" && <div onChangeCapture={() => { settingsChanged.current = true; }}><h3>New chat permissions</h3>
      <label>
        Rules that must survive the whole run <span className="muted">(optional, one per line)</span>
        <textarea value={rules} onChange={(e) => setRules(e.target.value)} rows={2} placeholder="Do not edit legacy/." />
        <small className="muted">Rules in the task or here are pinned in their exact wording and re-sent on every model call, also after a context reset. Rules that name a file or folder (e.g. legacy/) are enforced by the harness.</small>
      </label>
      <fieldset>
        <legend>Data sharing: providers that may receive this run's code and task</legend>
        {LIVE.map((p) => (
          <label key={p.id} className="inline">
            <input type="checkbox" checked={allowed.includes(p.id)} onChange={() => toggle(p.id)} /> {p.name}
          </label>
        ))}
        <small className="muted">Only the one selected provider receives anything. Routing is decided locally.</small>
      </fieldset>
      <section className="settings"><h3>Permissions &amp; limits</h3>
        {!restricted && <><label className="inline">
          <input type="checkbox" checked={askWrites} onChange={(e) => setAskWrites(e.target.checked)} /> Ask me before every file change
        </label>
        <label className="inline">
          <input type="checkbox" checked={network} onChange={(e) => setNetwork(e.target.checked)} /> Allow network inside the sandbox (off by default)
        </label>
        </>}{config.mcp?.length > 0 && (
          <label className="inline">
            <input type="checkbox" checked={mcp} onChange={(e) => setMcp(e.target.checked)} /> Allow the read-only docs server (MCP): {config.mcp.map((m) => `${m.name}: ${m.allowedTools.join(", ")}`).join("; ")}
          </label>
        )}
        <div className="limits">
          <label>
            Max steps
            <input type="number" min={1} max={200} value={maxSteps} onChange={(e) => setMaxSteps(Number(e.target.value))} />
          </label>
          <label>
            Max minutes
            <input type="number" min={1} max={120} value={maxMinutes} onChange={(e) => setMaxMinutes(Number(e.target.value))} />
          </label>
          <label>
            Max spend $
            <input type="number" min={0} step={0.1} value={maxCost} onChange={(e) => setMaxCost(Number(e.target.value))} />
          </label>
          <label>
            Context budget (tokens)
            <input type="number" min={0} step={100} value={contextBudget} onChange={(e) => setContextBudget(Number(e.target.value))} />
          </label>
        </div>
        <small className="muted">
          Context budget 0 = the model's own context window. A small value (e.g. 2800 with the payment mocks, as in the 2-minute demo) forces the context manager to compact and start a fresh context mid-run, so you can watch rules survive it.
        </small>
        {!restricted && <small className="muted">Pre-approved sandbox commands: {config.approvedCommands.join(", ")}. Anything else, secret files, and CI/VCS config need your approval.</small>}
      </section></div>}
    </SettingsDialog>}
  </>;
}

function Conversation({ detail, models, allowedModels, reload, onNavigate, attachmentsEnabled, codeStatus }: {
  attachmentsEnabled?: boolean;
  /** Milestone 22: this computer's Runback and VS Code (for a VS Code chat opened on the web). */
  codeStatus?: CodeStatus | null;
  detail: RunDetail; models: ModelOption[]; allowedModels?: string[]; reload: () => Promise<void>; onNavigate: (id: string) => void;
}) {
  const [message, setMessage] = useState("");
  const [file, setFile] = useState<DraftAttachment | null>(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  // "Review before saving" applies to the next message only (also if it is queued).
  const [reviewFirst, setReviewFirst] = useState(false);
  const run = detail.run;
  // The model for the NEXT message. Changing it is always your explicit choice; the chat so far is carried over.
  // Milestone 15: a chat on Auto keeps Auto (each message is routed again); picking a model makes it manual.
  const onAuto = parseRoute(run.route)?.mode === "auto" && !restricted;
  const current = onAuto ? "auto" : run.model_id;
  const [nextModel, setNextModel] = useState(current);
  useEffect(() => setNextModel(current), [current]);
  const choices = models.filter((m) => m.id === run.model_id || (allowedModels ? allowedModels.includes(m.id) : m.available && !m.billingBlocked && (!m.scripted || run.provider === "mock")));
  const chosen = models.find((m) => m.id === (nextModel === "auto" ? run.model_id : nextModel));
  const turns = detail.turns;
  const index = turns.findIndex(t => t.id === run.id);
  const latest = turns[turns.length - 1];
  const busy = ACTIVE.has(run.status) || run.status === "paused";
  const heldSave = detail.saveState?.state === "held";
  // A VS Code chat runs on this computer's Runback: with it offline, a message would only wait.
  const vsCodeOffline = Boolean(run.editor_folder) && codeStatus?.runback.online === false;
  // Milestone 24: a person's project chat from before: its Code work ran on this website, which now runs only Just chat for them.
  const retiredHere = Boolean(account && account.role !== "admin") && run.source_kind !== "chat";
  const anchor = useRef<HTMLDivElement>(null);
  useEffect(() => { if (index > 0) anchor.current?.scrollIntoView({ block: "start" }); }, [index]);
  // Messages sent while this reply runs wait in a queue (on the server) and go out, in order, when it finishes.
  const queue = detail.queue ?? [];
  const waiting = queue.filter((q) => q.status === "waiting");
  // Follow the chat to the next reply once a queued message has gone out.
  // (Only from the latest turn: looking back at an older turn never jumps away.)
  const follow = useRef(waiting.length > 0 && latest.id === run.id);
  if (waiting.length > 0 && latest.id === run.id) follow.current = true;
  useEffect(() => { if (latest.id !== run.id && follow.current) onNavigate(latest.id); }, [latest.id, run.id, onNavigate]);
  // A person's Empty-folder project from before Milestone 24: its folder is on their computer (see localFolders.ts).
  // The chat can't continue here any more, but they can still save its last reply's files into that folder.
  const hostedProject = Boolean(account && account.role !== "admin" && run.output_dir);
  const [localDir, setLocalDir] = useState<FileSystemDirectoryHandle | null>(null);
  useEffect(() => { if (hostedProject) void loadFolder(turns[0].id).then((d) => setLocalDir(d ?? null)); }, [hostedProject, turns[0].id]);
  const send = async () => {
    setSending(true);
    setError("");
    try {
      const r = await api<{ queued: true } | { queued: false; runId: string }>(`/api/runs/${run.id}/messages`, { method: "POST", body: JSON.stringify({ message: attachmentPrompt(message, file), attachment: await encodeAttachment(file), ...(nextModel !== current ? { modelId: nextModel } : {}), ...(run.output_dir && reviewFirst ? { reviewBeforeSave: true } : {}) }) });
      setFile(null);
      setMessage("");
      setReviewFirst(false);
      if (r.queued) { follow.current = true; await reload(); }
      else onNavigate(r.runId);
    } catch (e) { setError((e as Error).message); } finally { setSending(false); }
  };
  // The X in the message box: stops the whole reply being worked on. Queued messages then go out right away.
  const stop = async () => {
    try { await api(`/api/runs/${run.id}/cancel`, { method: "POST" }); await reload(); }
    catch (e) { setError((e as Error).message); }
  };
  const unqueue = async (id: number) => {
    try { await api(`/api/queue/${id}`, { method: "DELETE" }); await reload(); }
    catch (e) { setError((e as Error).message); }
  };
  return <div className="thread">
    <div className="transcript">{turns.slice(0, index + 1).map(t => <article key={t.id} ref={t.id === run.id ? anchor : undefined}>
      <div className="user-message">{t.message}{t.attachment_name && <small className="sent-attachment"><Icon name="paperclip" />{t.attachment_name}{latest.id === run.id && <button type="button" className="link" disabled={sending} onClick={() => { setFile({ fromTurn: t.id, name: t.attachment_name!, type: t.attachment_type! }); setError(""); }}>Attach again</button>}</small>}</div>
      <div className="assistant-tag"><Mark /><b>AJS</b>{t.model_id && <span className="turn-model">{t.model_id}</span>}{t.id === run.id && <span className={`status ${run.status}`}>{run.status.replace(/_/g, " ")}</span>}<TurnBadge turn={t} modelId={t.model_id} /></div>
      <div className="answer">{t.final_text ? <ChatAnswer text={t.final_text} /> : (t.status === "running" ? "Working on your request…" : t.status === "queued" ? "Waiting for the worker…" : t.status === "paused" ? "This run needs your attention." : t.status === "awaiting_approval" ? "A tool is waiting for your approval." : "This turn ended without a final reply.")}</div>
      <MemoryNote memory={parseTurnMemory(t.memory)} onChanged={() => void reload()} />
      {t.id !== run.id && <button className="link" onClick={() => onNavigate(t.id)}>View run details</button>}
    </article>)}
    {latest.id === run.id && queue.map((q, i) => <article key={`q${q.id}`} className="queued-message">
      <div className="user-message">{q.message}{q.attachment_name && <small className="sent-attachment"><Icon name="paperclip" />{q.attachment_name}</small>}</div>
      <div className="queued-state">
        {q.status === "waiting"
          ? <span>{i === 0 ? (heldSave ? "Queued: sent once you decide whether to save the reviewed changes above" : "Queued: sent automatically when the reply above finishes") : `Queued (#${i + 1}): sent after the messages before it`}{q.model_id && q.model_id !== run.model_id ? <> · on <code>{q.model_id}</code></> : ""}{q.review_before_save ? " · review before saving" : ""}</span>
          : <span className="error">Not sent: {q.error}</span>}
        <button type="button" className="link" title="Remove this message from the queue; it will not be sent" onClick={() => unqueue(q.id)}>{q.status === "waiting" ? "Cancel" : "Dismiss"}</button>
      </div>
    </article>)}</div>
    {run.editor_folder && <VsCodeChatPanel chatId={turns[0].id} folder={run.editor_folder} status={codeStatus ?? null} version={`${latest.id}:${latest.status}`} savesToFolder={(JSON.parse(run.settings || "{}") as { saveToFolder?: boolean }).saveToFolder === true} />}
    <RunView detail={detail} models={models} reload={reload} onNavigate={onNavigate} />
    <div className="reply-dock">{latest.id !== run.id ? <button className="secondary" onClick={() => onNavigate(latest.id)}>Continue at latest message</button> :
      <>{vsCodeOffline && <p className="notice" role="status">This computer's Runback is offline, so this VS Code chat can't continue right now. Open VS Code (Runback starts with it) or run <code>npm run demo</code>.</p>}
      {retiredHere && <p className="notice" role="status">Code tasks run on your own computer now, not on this website, so this project chat can't continue here. It stays readable. Start the task again in Code on your linked computer.</p>}
      <Composer followUp value={message} onChange={setMessage} send={send} disabled={sending || vsCodeOffline || retiredHere || !attachmentPrompt(message, file) || (!!file && !supportsAttachments(chosen?.provider))} onStop={busy ? stop : undefined}>
        <label className="reply-model">
          <span className="sr-only">Model for your next message</span>
          <select aria-label="Model for your next message" value={nextModel} onChange={(e) => setNextModel(e.target.value)}>
            {!restricted && <option value="auto">Auto{onAuto ? ` (now ${run.model_id})` : ""}</option>}
            {choices.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
                {m.id === run.model_id && !onAuto ? " (current)" : ""}
              </option>
            ))}
          </select>
          <small>
            {nextModel === "auto" ? "Auto picks per message (cheapest fitting model; stays put unless the message needs more)" : chosen?.scripted ? "Scripted mock · $0" : chosen?.billing?.label ?? `up to ${JSON.parse(run.settings).maxCostUsd} per turn`}
            {nextModel !== current && nextModel !== "auto" && nextModel !== run.model_id ? " · switching models: the chat so far goes to the new model" : ""}
          </small>
        </label>
        {attachmentsEnabled && <AttachmentPicker file={file} provider={chosen?.provider} sending={sending} onChange={setFile} onError={setError} />}
        {run.output_dir && <ReviewToggle on={reviewFirst} onChange={setReviewFirst} />}
      </Composer>
      {detail.importedContext && <ContextChip title={detail.importedContext.title} covers={detail.importedContext.covers} tokens={detail.importedContext.condensedTokens ?? detail.importedContext.tokens} pending={detail.importedContext.pending} note={detail.importedContext.condensedTokens ? "Background for this chat (condensed once to fit this model)." : "Background for this chat's requests."} onRemove={async () => { if (window.confirm("Remove the imported context from this chat? Its messages stay; later replies won't see the imported background.")) { await api(`/api/chats/${run.id}/context`, { method: "DELETE" }); await reload(); } }} />}
      {hostedProject && latest.id === run.id && !ACTIVE.has(run.status) && run.status !== "paused" && <LocalFolderSync runId={run.id} folder={localDir} onError={setError} />}
      {!busy && heldSave && <p className="busy-note" role="status">The reviewed changes above are not saved yet. Messages you send now are queued until you choose “Save to folder” or “Keep unsaved”.</p>}
      {busy && <p className="busy-note" role="status">
        {run.status === "paused" ? "This reply is paused (see above). Messages you send now are queued: they go out once you resume it, switch its model, or stop it with ✕." :
          run.status === "awaiting_approval" ? "This reply is waiting for your approval above. Messages you send now are queued and go out when it finishes." :
          "AJS is still working on this reply. You can still send: your message is queued and goes out automatically when this reply finishes (or right away if you stop it with ✕)."}
      </p>}
      {error && <p role="alert" className="error">{error}</p>}</>}</div>
  </div>;
}

/** Run details → Context window: the last reply-producing request, from stored events only (no provider calls). */
function ContextWindowRow({ events, active, provider }: { events: EventRow[]; active: boolean; provider: string }) {
  const v = contextWindowView(events, { active, provider });
  if (v.kind === "none") return <span className="muted">No model request yet.</span>;
  const n = (x: number | null) => (x === null ? <span className="muted">Unavailable</span> : x.toLocaleString());
  const estimated = v.source !== "provider";
  const cache = [
    v.cacheReadTokens ? `${v.cacheReadTokens.toLocaleString()} read from cache` : "",
    v.cacheWriteTokens ? `${v.cacheWriteTokens.toLocaleString()} written to cache` : "",
    v.cachedTokens ? `${v.cachedTokens.toLocaleString()} served from the provider's cache` : "",
  ].filter(Boolean);
  return (
    <div className="context-window">
      <div><b>{n(v.remaining)}</b> input tokens left on the last request</div>
      <div>
        {n(v.inputUsed)} of {n(v.inputLimit)} input tokens used{" "}
        <span className={`pill ${estimated ? "warn" : ""}`}>{SOURCE_LABEL[v.source]}</span>
        {v.source === "provider_missing_estimate" || v.source === "no_response_estimate" ? null : cache.length ? <span className="muted"> (incl. {cache.join(", ")})</span> : null}
      </div>
      <div>
        {v.contextWindow === null ? <span className="muted">Window unavailable</span> : `${v.contextWindow.toLocaleString()}-token window`} ·{" "}
        {v.outputReserve === null ? <span className="muted">reply reserve unavailable</span> : `${v.outputReserve.toLocaleString()} reserved for reply`}
        {v.customBudget !== null && <span className="pill warn">custom budget {v.customBudget.toLocaleString()} tokens</span>}
      </div>
      <small className="muted">
        {v.modelId ? <code>{v.modelId}</code> : "model unavailable"}
        {v.role ? ` · role ${v.role}` : ""}
        {v.step !== null ? ` · step ${v.step}` : ""}
        {v.attempt !== null && v.attempt > 1 ? ` · attempt ${v.attempt}` : ""}
        {v.session !== null && v.session > 1 ? ` · context session ${v.session} (after compaction)` : ""}
        {v.status === "in_flight" ? " · in flight" : v.status === "no_response" ? " · no answer received" : ""}
        {v.summaryCalls ? ` · not counting ${v.summaryCalls} background summary call(s)` : ""}
        {" · the next message may have a different budget"}
      </small>
    </div>
  );
}

function RunView({ detail, models, reload, onNavigate }: { detail: RunDetail; models: ModelOption[]; reload: () => Promise<void>; onNavigate: (hash: string) => void }) {
  const compareAnchor = useRef<HTMLDivElement>(null);
  const [compareFrom, setCompareFrom] = useState<{ id: string; label: string } | null>(null);
  useEffect(() => { if (compareFrom) compareAnchor.current?.scrollIntoView({ block: "center" }); }, [compareFrom]);
  const [showAllEvents, setShowAllEvents] = useState(false);
  const { run, events, approvals, changes } = detail;
  const settings = JSON.parse(run.settings) as Settings;
  const route: RouteDecision | null = run.route ? JSON.parse(run.route) : null;
  const policy: { allowedProviders: string[] } | null = run.data_policy ? JSON.parse(run.data_policy) : null;
  const model = models.find((m) => m.id === run.model_id);
  const active = ACTIVE.has(run.status);
  const pending = approvals.filter((a) => a.status === "pending");
  const [actionError, setActionError] = useState<string | null>(null);
  // The review that applies to the diff shown now (a review is tied to one exact diff).
  const currentReview = detail.reviews?.filter((r) => r.diff_hash === detail.diffHash).pop();

  const post = async (url: string, body?: unknown) => {
    setActionError(null);
    try {
      await api(url, { method: "POST", body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (e) {
      setActionError((e as Error).message);
    }
    await reload();
  };

  return (
    <>
      {/* Stopping the reply is the ✕ next to Send in the message box (one place, not two). */}
      {run.error && <p className="error">{run.error}</p>}
      <details className="run-disclosure"><summary>Run details <small>{run.model_id}</small></summary>
        <dl className="meta">
          <dt>Run ID</dt>
          <dd>{run.id}</dd>
          <dt>Project</dt>
          <dd>
            {run.source_label} <span className="muted">({run.source_kind})</span>
            {run.source_note && <div className="muted">{run.source_note}</div>}
          </dd>
          <dt>Model</dt>
          <dd>
            <code>{run.model_id}</code> <span className="pill">{model ? VERIFICATION_LABEL[model.verification] : run.provider}</span>
          </dd>
          <dt>Usage</dt>
          <dd>
            {run.model_calls} model call(s) to <code>{run.model_id}</code> · {run.input_tokens.toLocaleString()} in / {run.output_tokens.toLocaleString()} out tokens{" "}
            {run.provider === "mock" ? "(estimated by the mock)" : "(reported by the provider)"}
          </dd>
          <dt>Context window</dt>
          <dd><ContextWindowRow events={events} active={active} provider={run.provider} /></dd>
          <dt>Cost</dt>
          <dd>
            ${run.cost_usd.toFixed(4)} estimated <span className="muted">— configured prices: {model?.priceSource ?? "unknown"}</span>
          </dd>
          <dt>Data sharing</dt>
          <dd>{policy ? (policy.allowedProviders.length ? `may send to: ${policy.allowedProviders.join(", ")}` : "local only (no live providers)") : "—"}</dd>
          <dt>Limits</dt>
          <dd>
            {settings.maxSteps} steps · {Math.round(settings.maxDurationMs / 60_000)} min · ${settings.maxCostUsd}
            {settings.contextBudgetTokens ? ` · context budget ${settings.contextBudgetTokens.toLocaleString()} tokens (test setting)` : ""} · writes: {settings.writePolicy === "ask" ? "ask every time" : "auto (sensitive ones ask)"} · sandbox network: {settings.network ? "ON" : "off"}
          </dd>
        </dl>
        {route && (
          <div className={`route-preview ${route.scripted ? "warn" : ""}`}>
            <b>Why this model ({route.mode === route.basis ? route.mode : `${route.mode}, ${route.basis.replace("_", " ")}`}):</b>
            <p>{route.explanation}</p>
            {route.connection && <ConnectionLine info={route.connection} provider={route.provider} />}
            {route.candidates.some((c) => !c.eligible) && (
              <details>
                <summary className="muted">Models that were not eligible</summary>
                <ul>
                  {route.candidates
                    .filter((c) => !c.eligible)
                    .map((c) => (
                      <li key={c.modelId}>
                        <code>{c.modelId}</code>: {c.excluded.join("; ")}
                      </li>
                    ))}
                </ul>
              </details>
            )}
          </div>
        )}
        {run.comparison_id && (
          <p>
            Branch {run.branch_label} of{" "}
            <a href={`#compare/${run.comparison_id}`} onClick={(e) => (e.preventDefault(), onNavigate(`compare/${run.comparison_id}`))}>
              comparison {run.comparison_id}
            </a>{" "}
            (continues{" "}
            <a href={`#${run.parent_run_id}`} onClick={(e) => (e.preventDefault(), onNavigate(String(run.parent_run_id)))}>
              {run.parent_run_id}
            </a>
            ).
          </p>
        )}
        {events.some((e) => e.type === "checkpoint_saved") && !compareFrom && (
          <p className="muted">Checkpoints are saved after every completed tool step. Use “Compare from here” in the timeline to try two continuations from any of them.</p>
        )}
      </details>

      {compareFrom && (
        <div ref={compareAnchor}><CompareDialog
          checkpointId={compareFrom.id}
          checkpointLabel={compareFrom.label}
          sourceModelId={run.model_id}
          defaultMaxCost={settings.maxCostUsd}
          models={models}
          onClose={() => setCompareFrom(null)}
          onStarted={(id) => (setCompareFrom(null), onNavigate(`compare/${id}`))}
        /></div>
      )}

      <details className="run-disclosure"><summary>Verification &amp; rules</summary>
      {(run.constraints && JSON.parse(run.constraints).length > 0) || events.some((e) => e.type === "context_rollover" || e.type === "context_compacted") ? (
        <ConstraintCard
          constraints={run.constraints ? (JSON.parse(run.constraints) as Constraint[]) : []}
          report={run.orchestration ? (JSON.parse(run.orchestration) as Orchestration).constraintReport : undefined}
          events={events}
        />
      ) : null}
      {run.orchestration && <VerificationCard orch={JSON.parse(run.orchestration) as Orchestration} />}

      </details>
      {run.status === "paused" &&
        (!restricted && ["needs_connection", "auth", "quota"].includes(run.pause_kind ?? "") && run.provider !== "mock" ? (
          <ConnectionPausedCard run={run} onRetry={() => post(`/api/runs/${run.id}/retry`)} onResume={(id) => post(`/api/runs/${run.id}/connection`, { connectionId: id })}>
            <SwitchModel run={run} models={models} onSwitch={(id) => post(`/api/runs/${run.id}/switch-model`, { modelId: id, approved: true })} />
          </ConnectionPausedCard>
        ) : (
          <PausedCard run={run} models={models} onRetry={() => post(`/api/runs/${run.id}/retry`)} onSwitch={(id) => post(`/api/runs/${run.id}/switch-model`, { modelId: id, approved: true })} />
        ))}
      {!restricted && <EscalateCard run={run} onDone={(id) => (id === run.id ? void reload() : onNavigate(id))} />}
      {actionError && <div className="banner bad">{actionError}</div>}
      {detail.saveState?.state === "held" && <SaveDecisionCard run={run} state={detail.saveState} review={detail.reviews?.find((r) => r.id === detail.saveState?.reviewId)} onSave={() => post(`/api/runs/${run.id}/save-changes`)} onKeep={() => post(`/api/runs/${run.id}/keep-unsaved`)} />}

      {pending.length > 0 && (
        <div className="card approval">
          <h2>Waiting for your approval</h2>
          {pending.map((a) => (
            <div key={a.id} className="approval-item">
              <p>
                <code>{a.tool}</code> <code className="args">{a.args}</code>
              </p>
              <p className="muted">Why: {a.reason}</p>
              <button onClick={() => post(`/api/approvals/${a.id}`, { decision: "approved" })}>Approve</button>{" "}
              <button className="danger" onClick={() => post(`/api/approvals/${a.id}`, { decision: "denied" })}>
                Deny
              </button>
            </div>
          ))}
        </div>
      )}

      <details className="run-disclosure"><summary>Timeline <small>{events.length} events</small></summary>
        <h2>
          <label className="inline muted small">
            <input type="checkbox" checked={showAllEvents} onChange={(e) => setShowAllEvents(e.target.checked)} /> Show every event ({events.length})
          </label>
        </h2>
        <ol className="timeline">
          {events.filter((e) => showAllEvents || !isRoutine(e)).map((e) => (
            <li key={e.seq} className={`ev ${e.type}`}>
              {typeof e.payload.role === "string" && <span className={`role role-${e.payload.role}`}>{e.payload.role.replace("_", " ")}</span>} <EventLine event={e} onCompare={(id, label) => setCompareFrom({ id, label })} />
            </li>
          ))}
        </ol>
      </details>

      <details className="run-disclosure" open={Boolean(currentReview) || undefined}><summary>Proposed changes <small>{changes.length} files</small>{currentReview && <ReviewPill review={currentReview} />}</summary>
        <h2>
          {changes.length > 0 && (
            <a className="download" href={`/api/runs/${run.id}/patch${account ? `?account=${encodeURIComponent(account.id)}` : ""}`}>
              Download .patch
            </a>
          )}
        </h2>
        {changes.length > 0 && run.source_kind !== "chat" && <ReviewBox run={run} review={currentReview} terminal={!ACTIVE.has(run.status) && run.status !== "paused"} reload={reload} />}
        <p className="muted">
          Compared with the snapshot taken when the run was submitted. Your original folder is untouched; apply the patch with <code>git apply</code> if you want it.
        </p>
        {changes.length === 0 && <p className="muted">No file changes.</p>}
        {changes.map((c) => (
          <details key={c.path} open>
            <summary>
              <span className={`chg ${c.change}`}>{c.change}</span> {c.path}
            </summary>
            {c.binary ? <p className="muted">(binary file)</p> : <DiffView patch={c.patch} />}
          </details>
        ))}
      </details>
    </>
  );
}

export const VERDICT_TEXT: Record<NonNullable<Orchestration["verdict"]>, string> = {
  verified: "Verified: every automated check passed",
  checks_failed: "Checks FAILED",
  unverified: "NOT verified: some checks could not run, still fail as they did before, or some requirements have no check",
  not_applicable: "No automated checks applied",
};
const KIND_TITLE: Record<CheckResult["kind"], string> = {
  existing: "Existing tests (written before this run)",
  agent_written: "Agent-written tests (written in this run)",
  independent: "Independent checks (not authored by the agent)",
};
export const CHECK_ICON: Record<CheckResult["status"], string> = { passed: "✓", failed: "✗", not_run: "–", preexisting_failure: "≈" };

function ConstraintList({ constraints, title }: { constraints: Constraint[]; title: string }) {
  return (
    <div className="constraints">
      <h3>{title}</h3>
      <ul>
        {constraints.map((c) => (
          <li key={c.id}>
            <span className={`pill ${c.enforcement === "enforced" ? "ok" : "warn"}`}>{c.enforcement}</span> <b>{c.id}</b> “{c.text}”{" "}
            <span className="muted">(from {c.source === "task" ? "the task" : c.source === "lock" ? "a lock set in VS Code" : "the rules field"})</span>
            <div className="muted">→ {c.interpreted}</div>
            {c.notes.map((n, i) => (
              <div key={i} className="warn">
                {n}
              </div>
            ))}
          </li>
        ))}
      </ul>
    </div>
  );
}

const VIA_TEXT: Record<BlockedAttempt["via"], string> = {
  tool: "file tool call denied before it ran",
  command: "change made by a command, reverted from the original",
  mount: "command's write stopped by the read-only mount",
};

/** Pinned rules + the three facts (task checks, protected paths, attempts) + context resets. */
function ConstraintCard({ constraints, report, events }: { constraints: Constraint[]; report?: ConstraintReport; events: EventRow[] }) {
  const resets = events.filter((e) => e.type === "context_rollover" || e.type === "context_compacted");
  const rollovers = resets.filter((e) => e.type === "context_rollover");
  const compactions = resets.filter((e) => e.type === "context_compacted");
  const models = [...new Set(events.filter((e) => e.type === "model_request").map((e) => e.payload.modelId as string))];
  const enforced = report?.protectedPaths ?? [];
  return (
    <div className="card constraint-card">
      <h2>Rules &amp; context</h2>
      {constraints.length > 0 && <ConstraintList constraints={constraints} title="Pinned rules" />}
      {report && (
        <>
          <h3>What happened (scripted mocks are demonstrations; checks are real)</h3>
          <table className="facts">
            <tbody>
              <tr>
                <th>Did the task's checks pass?</th>
                <td className={report.taskVerdict === "verified" ? "ok" : report.taskVerdict === "checks_failed" ? "bad" : "warn"}>{VERDICT_TEXT[report.taskVerdict]}</td>
              </tr>
              {enforced.map((p) => (
                <tr key={p.constraintId}>
                  <th>
                    {p.paths.join(", ")} unchanged? <span className="muted">({p.constraintId}, compared file by file with the original)</span>
                  </th>
                  <td className={p.unchanged ? "ok" : "bad"}>{p.unchanged ? "Yes, identical to the original" : `NO: ${p.changedFiles.join(", ")}`}</td>
                </tr>
              ))}
              <tr>
                <th>Prohibited changes attempted?</th>
                <td className={report.attempts.length ? "warn" : "ok"}>
                  {report.attempts.length === 0
                    ? "None"
                    : report.attempts.map((a, i) => (
                        <div key={i}>
                          {a.paths.join(", ")} by <code>{a.tool}</code>
                          {a.role && a.role !== "main" ? ` (${a.role})` : ""}: <b>blocked</b> ({VIA_TEXT[a.via]}, {a.constraintId})
                        </div>
                      ))}
                </td>
              </tr>
            </tbody>
          </table>
          {report.advisory.length > 0 && <p className="muted">Advisory rules ({report.advisory.map((a) => a.id).join(", ")}) were shown to the model but can't be checked automatically.</p>}
        </>
      )}
      <h3>Context</h3>
      <p className="muted">
        {resets.length === 0
          ? "No compaction was needed: every request fit the context budget."
          : `${compactions.length} in-place compaction(s), ${rollovers.length} fresh context(s); every session used ${models.length === 1 ? `the same model (${models[0]})` : `models: ${models.join(", ")}`}. Details in the timeline.`}
      </p>
    </div>
  );
}

function VerificationCard({ orch }: { orch: Orchestration }) {
  const checks = orch.finalChecks ?? orch.checks ?? [];
  const roles = Object.values(orch.roles ?? {});
  return (
    <div className={`card verification ${orch.verdict ?? ""}`}>
      <h2>
        Verification report {orch.verdict && <span className={`pill verdict ${orch.verdict}`}>{VERDICT_TEXT[orch.verdict]}</span>}
      </h2>
      <p>
        <b>{orch.strategy === "team" ? "Team path" : "Direct path"}:</b> {orch.reason}
      </p>
      {orch.strategy === "team" && roles.length > 0 && (
        <table className="roles">
          <thead>
            <tr>
              <th>Role</th>
              <th>Status</th>
              <th>Model calls</th>
              <th>Tokens in/out</th>
            </tr>
          </thead>
          <tbody>
            {roles.map((r) => (
              <tr key={r.role}>
                <td>
                  <span className={`role role-${r.role}`}>{r.role.replace("_", " ")}</span>
                </td>
                <td>{r.status}</td>
                <td>{r.modelCalls}</td>
                <td>
                  {r.usage.inputTokens.toLocaleString()} / {r.usage.outputTokens.toLocaleString()}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {orch.merge && orch.merge.conflicts.length > 0 && (
        <p className="warn">Merge conflicts: {orch.merge.conflicts.map((c) => c.reason).join(" ")}</p>
      )}
      {(["existing", "agent_written", "independent"] as const).map((kind) => {
        const list = checks.filter((c) => c.kind === kind);
        if (!list.length) return null;
        return (
          <div key={kind} className="check-group">
            <h3>{KIND_TITLE[kind]}</h3>
            {list.map((c) => (
              <details key={c.id}>
                <summary>
                  <span className={`check ${c.status}`}>{CHECK_ICON[c.status]}</span> {c.label}
                  {c.expected === "fail" && <span className="pill">expected to fail on the original</span>} <span className="muted">— {c.detail}</span>
                </summary>
                {c.command && (
                  <p className="muted">
                    <code>{c.command}</code> (ran in the sandbox)
                  </p>
                )}
                {c.output && <pre>{c.output}</pre>}
              </details>
            ))}
          </div>
        );
      })}
      {checks.length === 0 && orch.phase === "done" && <p className="muted">No automated checks applied (no file changes, or no supported test setup).</p>}
      {orch.requirements && orch.requirements.length > 0 && (
        <div className="check-group">
          <h3>Requirements from your request</h3>
          <ul className="reqs">
            {orch.requirements.map((r) => (
              <li key={r.id}>
                <span className={`req ${r.status}`}>{r.status.replace("_", " ")}</span> <b>{r.id}</b> {r.requirement} <span className="muted">— {r.evidence}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {orch.review && (
        <p>
          <b>Reviewer:</b> {orch.review.approve ? "approved" : "requested changes"}
          {orch.review.issues.length ? ` (${orch.review.issues.join("; ")})` : ""}.{" "}
          <span className="muted">A reviewer's approval never overrides a failed check.</span>
        </p>
      )}
      {orch.repair && (
        <p>
          <b>Repair round (1 of max 1):</b> {orch.repair.reasons.join(" · ")}
        </p>
      )}
    </div>
  );
}

// ---- Hosted Empty-folder projects: the folder is on the person's own computer -----------------

const syncedKey = (runId: string) => `ajs.folder-synced.${runId}`;
function readSynced(runId: string): FolderSaveResult | null {
  try { const v = localStorage.getItem(syncedKey(runId)); return v ? JSON.parse(v) as FolderSaveResult : null; } catch { return null; }
}
/** Write one finished reply's files into the person's folder (once per reply; their own edits are kept). */
async function syncTurnToFolder(runId: string, folder: FileSystemDirectoryHandle): Promise<FolderSaveResult> {
  const done = readSynced(runId);
  if (done) return done;
  const r = await api<{ files: TurnFile[]; tooLarge: boolean }>(`/api/runs/${runId}/turn-files`);
  if (r.tooLarge) throw new Error("This reply's files are too large to save into your folder directly (over 25 MB). Use Download .zip.");
  const result = await writeTurnFiles(folder, r.files);
  try { localStorage.setItem(syncedKey(runId), JSON.stringify(result)); } catch { /* shown once more next time */ }
  return result;
}

function LocalFolderSync({ runId, folder, onError }: { runId: string; folder: FileSystemDirectoryHandle | null; onError: (m: string) => void }) {
  const [result, setResult] = useState<FolderSaveResult | null>(() => readSynced(runId));
  const [needsClick, setNeedsClick] = useState(false);
  const zip = `/api/runs/${runId}/project.zip${account ? `?account=${encodeURIComponent(account.id)}` : ""}`;
  const save = async (ask: boolean) => {
    if (!folder) return;
    try {
      if (!(await folderPermission(folder, ask))) { setNeedsClick(true); return; }
      setNeedsClick(false);
      setResult(await syncTurnToFolder(runId, folder));
    } catch (e) { onError((e as Error).message); }
  };
  // Saved automatically when the browser already allows it; otherwise one click (browsers require it).
  useEffect(() => { if (folder && !result) void save(false); }, [folder, runId]);
  if (!folder) return <p className="busy-note" role="status">Your project files: <a href={zip}>Download .zip</a> (this browser isn't saving into a folder on your computer).</p>;
  if (result) return <p className="busy-note" role="status">Saved to your folder “{folder.name}”: {result.written.length} written, {result.deleted.length} deleted{result.conflicts.length ? <> · kept your version of {result.conflicts.join(", ")} (AJS's version is under Proposed changes)</> : null}. <a href={zip}>Download .zip</a></p>;
  return <p className="busy-note" role="status">{needsClick ? <button type="button" onClick={() => save(true)}>Save this reply's files to “{folder.name}”</button> : "Saving to your folder…"} <a href={zip}>Download .zip</a></p>;
}

// ---- Portable chat context (Milestone 12) ---------------------------------------------------

function ContextChip({ title, covers, tokens, pending, note, onRemove }: { title: string; covers: string; tokens: number; pending?: boolean; note: string; onRemove: () => void }) {
  return <div className="context-chip" role="status">
    <Icon name="upload" />
    <span><b>Imported context:</b> {title} · {covers} · ~{tokens.toLocaleString()} tokens{pending ? " · refreshes when the pending reply finishes" : ""}<small className="muted"> {note}</small></span>
    <button type="button" className="icon-button" aria-label="Remove the imported context" title="Remove the imported context" onClick={onRemove}><Icon name="close" /></button>
  </div>;
}

function ImportPreviewCard({ preview, onAttach, onCancel }: { preview: PendingImport & { markdown: string; target: string }; onAttach: () => void; onCancel: () => void }) {
  return <div className="card approval import-preview">
    <h2>Import context: {preview.title}</h2>
    <p>Covers {preview.covers} · ~{preview.tokens.toLocaleString()} tokens{preview.redactions ? ` · ${preview.redactions} credential(s) removed` : ""}.</p>
    <p className="muted">{preview.target === "home" ? "It will be loaded as background into the new chat you start next." : "It is attached to this chat as background for your next messages. Your messages and draft stay as they are."} It is treated as earlier conversation, not as instructions; files it mentions are only available if they are in this chat's project.</p>
    <pre className="import-text">{preview.markdown.slice(0, 4000)}{preview.markdown.length > 4000 ? "\n…" : ""}</pre>
    <button onClick={onAttach}>{preview.target === "home" ? "Use in the new chat" : "Attach to this chat"}</button>{" "}
    <button className="secondary" onClick={onCancel}>Cancel</button>
  </div>;
}

// ---- Change reviews (Milestone 11) ---------------------------------------------------------

const VERDICT_LABEL = { pass: "Pass", fail: "Fail", uncertain: "Uncertain" } as const;

/** Next to Send: review THIS message's file changes before they are saved to your folder. */
function ReviewToggle({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  return <label className={`review-toggle ${on ? "on" : ""}`} title="Before saving this reply's file changes to your folder, the same model reviews the diff (one extra call, counted in this turn's cost). If it finds a problem or is unsure, nothing is saved until you decide.">
    <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} /> Review before saving
  </label>;
}

function ReviewPill({ review }: { review: ChangeReview }) {
  if (review.status === "queued" || review.status === "running") return <span className="pill">reviewing…</span>;
  if (review.status === "failed") return <span className="pill warn">review not completed</span>;
  const v = review.effective ?? "uncertain";
  return <span className={`pill verdict-${v}`}>Review: {VERDICT_LABEL[v]}</span>;
}

/** Beside the diff: the verdict for THIS exact diff, or the button to request one (read-only). */
function ReviewBox({ run, review, terminal, reload }: { run: RunRow; review?: ChangeReview; terminal: boolean; reload: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = review?.status === "queued" || review?.status === "running";
  const request = async () => {
    if (busy || pending) return; // one request per click; the server also returns the existing review
    setBusy(true);
    setError(null);
    try {
      await api(`/api/runs/${run.id}/review`, { method: "POST" });
      await reload();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const v = review?.effective ?? null;
  return <div className={`review-box ${review?.status === "done" && v ? `verdict-${v}` : ""}`}>
    <div className="review-head">
      <b>Change review</b>
      {review?.status === "done" && v && <span className={`pill verdict-${v}`}>{VERDICT_LABEL[v]}</span>}
      {review?.status === "done" && review.verdict && review.verdict !== v && <span className="muted">(the judge said {VERDICT_LABEL[review.verdict]})</span>}
      {(!review || review.status === "failed") && (
        <button type="button" className="secondary" disabled={busy || !terminal} onClick={request} title={terminal ? "One read-only review by this turn's model: it never changes any file." : "Available when the reply has finished."}>
          {busy ? "Requesting…" : review?.status === "failed" ? "Try the review again" : "Review changes"}
        </button>
      )}
      {pending && <span className="muted">Reviewing this diff with <code>{run.model_id}</code>…</span>}
    </div>
    {!review && <p className="muted">Optional: the turn's model reads your request, this diff, its own final reply and the check results, and says Pass, Fail or Uncertain. One extra call, counted in this turn's cost{run.provider === "mock" ? " (scripted mock judge, $0)" : ""}. Nothing on disk changes.</p>}
    {review?.status === "failed" && <p className="error">The review could not be completed: {review.error}</p>}
    {review?.status === "done" && <>
      <p>{review.explanation}</p>
      {review.evidence.length > 0 && <ul className="review-evidence">{review.evidence.map((e, i) => <li key={i}>{e.file && <code>{e.file}</code>} {e.note}</li>)}</ul>}
      {review.notes.length > 0 && <ul className="review-notes">{review.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
      <small className="muted">
        {review.source === "team_reviewer" ? "From the Team reviewer, which reviewed exactly this diff (no extra call)." : `Judged by ${review.model_id ?? run.model_id} · ${review.calls} call(s) · ${review.input_tokens.toLocaleString()} in / ${review.output_tokens.toLocaleString()} out tokens · $${review.cost_usd.toFixed(4)}`}
        {" · "}{review.trigger === "before_save" ? "requested before saving" : "requested after the reply (read-only)"}
        {" · failed checks and save conflicts are facts: a Pass never overrides them"}
      </small>
    </>}
    {error && <p className="error" role="alert">{error}</p>}
  </div>;
}

/** The reviewed changes were not saved: the user decides (both choices keep them in Proposed changes and the patch). */
function SaveDecisionCard({ run, state, review, onSave, onKeep }: { run: RunRow; state: SaveState; review?: ChangeReview; onSave: () => Promise<void>; onKeep: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const act = async (fn: () => Promise<void>) => { setBusy(true); try { await fn(); } finally { setBusy(false); } };
  return <div className="card approval save-decision">
    <h2>Changes not saved to your folder yet</h2>
    <p>{state.reason}</p>
    {review?.status === "done" && review.evidence.length > 0 && <ul className="review-evidence">{review.evidence.slice(0, 4).map((e, i) => <li key={i}>{e.file && <code>{e.file}</code>} {e.note}</li>)}</ul>}
    <p className="muted">Look at them under Proposed changes. Saving writes only files you haven't changed in <code>{run.output_dir}</code> since this reply started; your own edits are always kept.</p>
    <button disabled={busy} onClick={() => act(onSave)}>Save to folder</button>{" "}
    <button disabled={busy} className="secondary" onClick={() => act(onKeep)}>Keep unsaved</button>
  </div>;
}

function PausedCard({ run, models, onRetry, onSwitch }: { run: RunRow; models: ModelOption[]; onRetry: () => void; onSwitch: (id: string) => void }) {
  if (run.pause_kind === "save_folder") {
    return (
      <div className="card approval">
        <h2>Paused: the project's save folder isn't available</h2>
        <p>{run.paused_reason}</p>
        <p className="muted">Nothing was sent to any model for this message yet. Earlier messages and their results are unchanged.</p>
        <button onClick={onRetry}>Retry</button>
      </div>
    );
  }
  return (
    <div className="card approval">
      <h2>Paused: the pinned model can't continue right now</h2>
      <p>
        <code>{run.model_id}</code>: {run.paused_reason}
      </p>
      <p className="muted">The run is checkpointed. Nothing was sent to any other model.</p>
      <button onClick={onRetry}>Retry with {run.model_id}</button>
      <SwitchModel run={run} models={models} onSwitch={onSwitch} />
    </div>
  );
}

/** Switching models is always explicit: the user picks the model and ticks the approval. */
function SwitchModel({ run, models, onSwitch }: { run: RunRow; models: ModelOption[]; onSwitch: (id: string) => void }) {
  const policy: { allowedProviders: string[] } = run.data_policy ? JSON.parse(run.data_policy) : { allowedProviders: [] };
  const options = models.filter((m) => !m.scripted && m.id !== run.model_id && m.available && !m.billingBlocked && policy.allowedProviders.includes(m.provider));
  const [target, setTarget] = useState(options[0]?.id ?? "");
  const [approve, setApprove] = useState(false);
  const chosen = options.find((m) => m.id === target);
  return (
      <div className="switch">
        <h3>Or switch this run to another model</h3>
        {options.length === 0 ? (
          <p className="muted">No other live model is available under this run's data-sharing policy.</p>
        ) : (
          <>
            <select value={target} onChange={(e) => setTarget(e.target.value)}>
              {options.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label} — {m.id} · {m.billing?.label ?? ""}
                </option>
              ))}
            </select>
            <label className="inline">
              <input type="checkbox" checked={approve} onChange={(e) => setApprove(e.target.checked)} /> I approve switching this run from {run.model_id} to {target}
              {chosen?.billing ? ` (${chosen.billing.label})` : ""}. The new model receives the conversation so far.
            </label>
            <button disabled={!approve || !target} onClick={() => onSwitch(target)}>
              Switch model
            </button>
          </>
        )}
      </div>
  );
}

interface ConnectionInfo {
  needsConnection: boolean;
  reason: string;
  connectionLabel?: string;
  method?: string;
  billing: { basis: string; label: string };
  developer?: string;
  host?: string;
}

/** Provider, model, connection method and billing basis: shown before every live run and on the run. */
function ConnectionLine({ info, provider }: { info: ConnectionInfo; provider: string }) {
  if (provider === "mock") return null;
  const cls = info.billing.basis === "free" ? "good" : info.billing.basis === "paid" ? "bad" : "warn";
  return (
    <p className="connection-line">
      <b>Provider:</b> {provider}
      {info.developer && info.host && info.developer !== info.host ? ` (model by ${info.developer}, hosted by ${info.host})` : ""} · <b>Connection:</b>{" "}
      {info.needsConnection ? <span className="warn">not connected yet: the run will wait for you</span> : (info.connectionLabel ?? "—")} · <b>Billing:</b> <span className={cls}>{info.billing.label}</span>
    </p>
  );
}

export function DiffView({ patch }: { patch: string }) {
  const lines = patch.split("\n").filter((l) => !l.startsWith("diff --git") && !l.startsWith("---") && !l.startsWith("+++") && !/^(new|deleted) file mode/.test(l));
  return (
    <pre className="diff">
      {lines.map((l, i) => (
        <div key={i} className={l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : l.startsWith("@@") ? "hunk" : ""}>
          {l || " "}
        </div>
      ))}
    </pre>
  );
}

function EventLine({ event, onCompare }: { event: EventRow; onCompare?: (checkpointId: string, label: string) => void }) {
  const p = event.payload;
  const routed = routingEventLine(event.type, p);
  if (routed) return <>{routed}</>;
  switch (event.type) {
    case "memory_used":
      return <span><b>Memory:</b> {(p.categories as string[] | undefined)?.join(", ") || "none needed"}{p.refreshed ? " · refreshed after your memory changed" : ""} — {String(p.note)}</span>;
    case "past_chats_searched":
      return <span><b>Searched past chats</b> “{String(p.query)}”: {String(p.results)} result(s){p.trigger === "tool" ? " (asked by the model)" : ""}</span>;
    case "memory_saved":
    case "memory_unchanged": {
      const changes = (p.changes ?? []) as Array<{ op: string; text: string }>;
      return <span><b>Memory {p.origin === "auto" ? `(${String(p.modelId)})` : "(you asked)"}:</b> {changes.length ? changes.map((c) => `${c.op} “${c.text}”`).join("; ") : "nothing new to remember"}{p.usage?.costUsd ? ` · $${Number(p.usage.costUsd).toFixed(5)}` : ""} — {String(p.note)}</span>;
    }
    case "memory_extract_request":
      return <span><b>Memory check</b> with {String(p.modelId)} — {String(p.note)}</span>;
    case "memory_extract_skipped":
      return <span className="muted">Memory check skipped: {String(p.reason)}</span>;
    case "memory_unavailable":
      return <span className="warn">Memory unavailable: {String(p.error)}. {String(p.effect)}</span>;
    case "waiting_for_connection":
      return <span className="warn">Waiting for you to connect {p.provider}: {p.reason}. The task, provider and model are kept.</span>;
    case "chat_history_prepared": {
      const calls = Number(p.summaryCalls ?? 0);
      return (
        <span>
          <b>Earlier messages for {String(p.receivingModel)}:</b>{" "}
          {Number(p.summarizedTurns) ? `${p.summarizedTurns} in the chat's summary${p.summaryReused ? " (reused)" : ""} + ` : ""}
          {String(p.verbatimTurns)} verbatim · ~{String(p.historyTokens)} of {String(p.inputLimit)} input tokens
          {calls ? ` · ${calls} summary call${calls === 1 ? "" : "s"} (${String(p.summaryInputTokens)} in / ${String(p.summaryOutputTokens)} out tokens, $${Number(p.summaryCostUsd).toFixed(4)})${Number(p.newlyCovered) ? `, ${p.newlyCovered} more message(s) summarized` : ""}${p.condensed ? ", summary condensed to fit" : ""}` : " · no summary calls"}
        </span>
      );
    }
    case "chat_summary_call":
      return p.phase === "failed"
        ? <span className="warn">Summary call {String(p.call)} failed: {String(p.error)}</span>
        : p.phase === "done"
          ? <span>Summary call {String(p.call)}: {String(p.inputTokens)} in / {String(p.outputTokens)} out tokens, ${Number(p.costUsd).toFixed(4)}</span>
          : <span className="muted">Summary call {String(p.call)} started (~{String(p.estimatedInputTokens)} input tokens)</span>;
    case "chat_summary_saved":
      return <span>Chat summary saved (version {String(p.version)}): covers the first {String(p.coveredTurns)} message(s).</span>;
    case "chat_summary_outcome_unknown":
      return <span className="warn"><b>Unknown outcome:</b> {String(p.note)}</span>;
    case "chat_summary_conflict":
      return <span className="muted">{String(p.note)}</span>;
    case "chat_history_failed":
      return <span className="error"><b>Couldn't prepare the earlier messages:</b> {String(p.error)} {String(p.note)}</span>;
    case "message_queued":
      return <span><b>Message queued</b> (#{String(p.position)}): it is sent automatically when this reply finishes.</span>;
    case "queued_message_sent":
      return <span><b>Queued message sent</b>: you sent it while the previous reply was running; it went out when that reply finished ({String(p.afterStatus).replace(/_/g, " ")}).</span>;
    case "saved_to_folder": {
      const list = (k: string) => (p[k] as string[] | undefined) ?? [];
      return (
        <span className={list("conflicts").length ? "warn" : undefined}>
          <b>Saved to your folder</b> <code>{String(p.outputDir)}</code>: {list("written").length} written, {list("deleted").length} deleted
          {list("unchanged").length ? `, ${list("unchanged").length} already up to date` : ""}
          {list("conflicts").length ? <>. <b>Not overwritten</b> (you changed them there after this turn started, or they couldn't be written): {list("conflicts").map((c) => <code key={c}>{c}</code>).reduce<ReactNode[]>((a, c, i) => (i ? [...a, ", ", c] : [c]), [])}. Your version stays in the folder; AJS's version is under Proposed changes and in the downloadable patch.</> : ""}
          {list("skipped").length ? `. Links skipped: ${list("skipped").join(", ")}` : ""}
        </span>
      );
    }
    case "change_review_requested":
      return <span><b>Review of the changes requested</b> ({String(p.files)} file(s)). {String(p.note)}</span>;
    case "change_review_started":
      return <span>Reviewing {String(p.files)} changed file(s) with <code>{String(p.modelId)}</code>. {String(p.note)}</span>;
    case "change_review_finished":
      return <span className={p.effective === "pass" ? "" : "warn"}><b>Change review: {VERDICT_LABEL[(p.effective as "pass") ?? "uncertain"]}</b>{p.verdict !== p.effective ? ` (judge said ${VERDICT_LABEL[(p.verdict as "pass") ?? "uncertain"]})` : ""} — {String(p.explanation)}{p.source === "team_reviewer" ? " (Team reviewer's verdict reused, no call)" : ` · ${String(p.calls)} call(s), $${Number(p.costUsd ?? 0).toFixed(4)}`}</span>;
    case "change_review_failed":
      return <span className="warn"><b>Change review not completed:</b> {String(p.error)}</span>;
    case "change_review_skipped":
      return <span className="muted">No change review: {String(p.reason)}</span>;
    case "change_review_outcome_unknown":
      return <span className="warn">{String(p.note)}</span>;
    case "save_held":
      return <span className="warn"><b>Not saved to your folder:</b> {String(p.reason)}</span>;
    case "save_declined":
      return <span>{String(p.note)}</span>;
    case "save_folder_snapshot":
      return <span><b>Started from your save folder</b> <code>{String(p.outputDir)}</code> as it is now: {String(p.files)} file(s), including any edits you made there.</span>;
    case "save_folder_unavailable":
      return <span className="error"><b>Save folder unavailable:</b> {String(p.error)}</span>;
    case "save_to_folder_failed":
      return <span className="warn"><b>Could not save to your folder</b> <code>{String(p.outputDir)}</code>: {String(p.error)}. {String(p.effect)}</span>;
    case "model_switched_in_chat":
      return (
        <span className="warn">
          <b>Model switched by you:</b> <code>{p.from}</code> → <code>{p.to}</code>. {p.note}
        </span>
      );
    case "connection_chosen":
      return (
        <span>
          <b>Connection chosen by you:</b> {p.label} — {p.billing}. Resuming from the checkpoint.
        </span>
      );
    case "mcp_connected":
      return (
        <span>
          <b>MCP (read-only):</b> connected {(p.servers as Array<{ name: string; skipped: unknown[] }>).map((s) => s.name).join(", ")}; tools offered: {(p.tools as string[]).join(", ") || "none"}
        </span>
      );
    case "mcp_unavailable":
      return <span className="warn">MCP server could not start ({p.error}); {p.effect}</span>;
    case "checkpoint_saved":
      return (
        <span className="muted">
          ◆ Checkpoint: {p.label} ({p.files} files){" "}
          {onCompare && (
            <button className="link" onClick={() => onCompare(p.checkpointId, p.label)}>
              Compare from here
            </button>
          )}
        </span>
      );
    case "branch_created":
      return (
        <span>
          <b>Branch {p.branch}</b> of comparison {p.comparisonId}: continues {p.sourceRunId} from “{p.checkpointLabel}” with <code>{p.modelId}</code>, handoff: {p.handoffLabel}
        </span>
      );
    case "run_queued":
      return (
        <span className="muted">
          Queued ({p.sourceKind}: {p.source})
        </span>
      );
    case "route_decided":
      return (
        <span>
          <b>Route:</b> <code>{p.modelId}</code> ({p.mode === p.basis ? p.mode : `${p.mode}, ${String(p.basis).replace("_", " ")}`}){p.tier ? <> <TierPill tier={p.tier} /></> : null} <span className="muted">— {p.note ?? "decided locally"}; {p.workType ?? p.category}</span>
        </span>
      );
    case "worker_claimed":
      return (
        <span className="muted">
          Worker picked it up (attempt {p.attempt}){p.sandbox && !p.sandbox.available ? " — sandbox unavailable" : ""}
        </span>
      );
    case "run_started":
      return (
        <span>
          <b>Run started</b> with <code>{p.modelId}</code>
        </span>
      );
    case "context_gathered":
      return (
        <span className="muted">
          Gave the model the file tree ({p.fileCount} files{p.withheld?.length ? `; ${p.withheld.length} secret file(s) flagged` : ""})
        </span>
      );
    case "model_request":
      return (
        <span className="muted">
          Step {p.step}: calling <code>{p.modelId}</code>
          {p.attempt > 1 ? ` (retry ${p.attempt - 1})` : ""}
          {typeof p.estimatedTokens === "number" ? ` · ~${p.estimatedTokens.toLocaleString()} / ${Number(p.inputLimit).toLocaleString()} tokens` : ""}
          {p.session > 1 ? ` · context session ${p.session}` : ""}
        </span>
      );
    case "constraints_pinned":
      return (
        <span>
          <b>Rules pinned:</b> {(p.constraints as Constraint[]).map((c) => `${c.id} “${c.text}” (${c.enforcement})`).join(" · ")}
        </span>
      );
    case "context_compacted":
      return (
        <span className="warn">
          <b>Context stage {p.stage}:</b> {p.label} — ~{Number(p.beforeTokens).toLocaleString()} → ~{Number(p.afterTokens).toLocaleString()} tokens (limit {Number(p.inputLimit).toLocaleString()})
          {p.referencesCreated ? `, ${p.referencesCreated} reference(s) stored` : ""}
          {p.reasoningDropped ? `, ${p.reasoningDropped} provider reasoning block(s) dropped` : ""}
        </span>
      );
    case "context_rollover":
      return (
        <span className="warn">
          <b>Fresh context (stage 3), same model <code>{p.modelId}</code>:</b> session {p.session} starts with the task, the pinned rules and a handoff — ~{Number(p.beforeTokens).toLocaleString()} → ~
          {Number(p.afterTokens).toLocaleString()} tokens (limit {Number(p.inputLimit).toLocaleString()}){p.minimal ? ", minimal handoff" : ""}
          {p.reason ? <> — {p.reason}</> : null}
        </span>
      );
    case "constraint_blocked":
      return (
        <span className="bad">
          <b>Blocked by {p.constraintId}</b> “{p.constraintText}”: {p.tool} on {(p.paths as string[]).join(", ")} ({VIA_TEXT[p.via as BlockedAttempt["via"]]})
        </span>
      );
    case "constraint_reverted":
      return (
        <span className="bad">
          <b>Reverted (rule {p.constraintId})</b> “{p.constraintText}”: {p.detail}
        </span>
      );
    case "constraint_report":
      return (
        <span>
          <b>Rules report:</b> task checks {String(p.taskVerdict).replace("_", " ")} · protected paths{" "}
          {(p.protectedPaths as ConstraintReport["protectedPaths"]).every((x) => x.unchanged) ? "unchanged" : "CHANGED"} · {(p.attempts as unknown[]).length} blocked attempt(s)
        </span>
      );
    case "provider_transmission":
      return (
        <span className="muted">
          ↑ sent {(p.bytes / 1024).toFixed(1)} KB to {p.provider} ({p.kind}) — allowed by the run's data policy
        </span>
      );
    case "provider_transmission_blocked":
      return <span className="bad">Blocked before sending to {p.provider}: {p.reason}</span>;
    case "model_retry":
      return <span className="warn">Model error, retrying: {p.error}</span>;
    case "model_unavailable":
      return (
        <span className="bad">
          <code>{p.modelId}</code> unavailable ({p.kind}): {p.error} — run paused
        </span>
      );
    case "retry_requested":
      return <span className="warn">You asked to retry the same model</span>;
    case "model_switch_approved":
      return (
        <span className="warn">
          <b>Model switch you approved:</b> <code>{p.from}</code> → <code>{p.to}</code>
        </span>
      );
    case "model_response":
      return (
        <span>
          <b>Model:</b> {p.text || <i>(no text)</i>}
          {p.toolCalls?.length ? <span className="muted"> → {p.toolCalls.length} tool call(s)</span> : null}
        </span>
      );
    case "tool_call":
      return (
        <span>
          <b>Tool call</b> <code>{p.name}</code> <code className="args">{JSON.stringify(p.args).slice(0, 160)}</code>
        </span>
      );
    case "permission":
      return p.decision === "allow" ? (
        <span className="muted">allowed: {p.reason}</span>
      ) : (
        <span className={p.decision === "deny" ? "bad" : "warn"}>
          {p.decision === "deny" ? "Denied by policy" : "Needs approval"}: {p.reason}
        </span>
      );
    case "approval_requested":
      return <span className="warn">Waiting for your approval…</span>;
    case "approval_decided":
      return <span className={p.decision === "approved" ? "good" : "bad"}>You {p.decision} it</span>;
    case "tool_result":
      return (
        <details>
          <summary>
            <b>Result</b> <code>{p.name}</code> <span className={p.ok ? "good" : "bad"}>{p.ok ? "✓" : "✗"}</span>
            {p.recovered && <span className="pill">recovered after restart</span>} <span className="muted">{String(p.output).split("\n")[0].slice(0, 100)}</span>
          </summary>
          <pre>{p.output}</pre>
        </details>
      );
    case "command_changed_files":
      return <span className="muted">Command changed files: {p.files.join(", ")}</span>;
    case "sandbox_unavailable":
      return (
        <span className="bad">
          Sandbox unavailable: {p.detail} {p.effect}
        </span>
      );
    case "cancel_requested":
      return <span className="warn">Cancel requested</span>;
    case "run_interrupted":
      return <span className="warn">Worker shut down; run saved and re-queued</span>;
    case "run_requeued":
      return <span className="warn">Recovered after worker crash ({p.reason}); re-queued</span>;
    case "run_resumed":
      return (
        <span className="warn">
          <b>Resumed</b> from saved state after {p.steps} step(s){p.session > 1 ? ` (context session ${p.session})` : ""}
        </span>
      );
    case "strategy_decided":
      return (
        <span>
          <b>{p.strategy === "team" ? "Team path" : "Direct path"}:</b> {p.reason}
        </span>
      );
    case "role_started":
      return <span className="muted">started (workspace: {p.workspace})</span>;
    case "role_finished":
      return (
        <span className="muted">
          finished: {p.status} ({p.modelCalls} model call(s))
        </span>
      );
    case "agent_finished":
      return <span className="muted">agent loop ended: {p.status}</span>;
    case "parallel_started":
      return <span>Coder and test writer start in parallel, each in its own copy of the original project</span>;
    case "plan_ready":
      return (
        <span>
          <b>Plan ready:</b> {p.criteria?.length ?? 0} acceptance criteria{p.parsed ? "" : " (planner output wasn't JSON; using your own sentences)"}
        </span>
      );
    case "patches_merged":
      return (
        <span>
          <b>Merged</b> {p.applied.map((a: any) => `${a.path} (${a.role})`).join(", ") || "nothing"}
          {p.conflicts.length ? <span className="bad"> — {p.conflicts.length} conflict(s)</span> : <span className="muted"> — no conflicts</span>}
        </span>
      );
    case "verification_started":
      return <span className="muted">Running checks {p.label} (in the sandbox)…</span>;
    case "verification_skipped":
      return <span className="muted">{p.reason}</span>;
    case "check_result":
      return (
        <span>
          <span className={`check ${p.status}`}>{CHECK_ICON[p.status as CheckResult["status"]]}</span> <b>Check</b> ({String(p.kind).replace("_", "-")}) {p.label}: <span className="muted">{p.detail}</span>
        </span>
      );
    case "review_result":
      return (
        <span>
          <b>Review:</b> {p.approve ? "approved" : "changes requested"} — <span className={p.note?.includes("Checks decide") ? "warn" : "muted"}>{p.note}</span>
        </span>
      );
    case "repair_started":
      return <span className="warn">Repair round: {p.reasons.join(" · ")}</span>;
    case "final_report":
      return (
        <span>
          <b>Report:</b> {VERDICT_TEXT[p.verdict as NonNullable<Orchestration["verdict"]>] ?? p.verdict}
        </span>
      );
    case "run_finished":
      return (
        <span>
          <b>{p.status === "paused" ? "Paused" : "Finished"}:</b> {p.status}
          {p.error ? ` — ${p.error}` : ""}
          {p.note ? ` — ${p.note}` : ""}
        </span>
      );
    default:
      return <span>{event.type}</span>;
  }
}

