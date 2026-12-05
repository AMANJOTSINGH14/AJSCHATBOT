import { useCallback, useEffect, useRef, useState } from "react";
import { ChatAnswer, Composer, Icon, Mark, SettingsDialog, type SettingsTab } from "./ChatUI";
import { BenchmarksView } from "./Benchmarks";
import { ConnectionPausedCard, SettingsView } from "./Connections";
import { CompareDialog, CompareView } from "./Compare";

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
  source: "task" | "rules";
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
  fixtures: string[];
  models: ModelOption[];
  routing: { defaultModel: string; defaultAllowedProviders: LiveProvider[] };
  defaults: Settings;
  approvedCommands: string[];
  mcp: Array<{ name: string; description: string; allowedTools: string[] }>;
  sandbox: SandboxStatus;
  worker: WorkerInfo;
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
  pause_kind?: string | null;
  comparison_id?: string | null;
  branch_label?: string | null;
  handoff_kind?: string | null;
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
interface ChatTurn {
  id: string;
  message: string;
  final_text: string | null;
  status: string;
  model_id?: string;
}
interface ChatSummary {
  id: string;
  title: string;
  status: string;
  branch_label?: string;
}
interface RunDetail {
  turns: ChatTurn[];
  run: RunRow;
  events: EventRow[];
  approvals: Approval[];
  changes: FileChange[];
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
  const res = await fetch(url, { headers: { "Content-Type": "application/json" }, ...init });
  const body = await res.json();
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
  const [tab, setTab] = useState<SettingsTab | null>(() => location.hash === "#settings" ? "Connections & billing" : null);
  const [sidebar, setSidebar] = useState(() => window.innerWidth > 760);
  const [draftNumber, setDraftNumber] = useState(0);
  const [search, setSearch] = useState<string | null>(null);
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
      if (id === "settings") setTab("Connections & billing");
    };
    window.addEventListener("hashchange", sync);
    window.addEventListener("focus", refreshConfig);
    refreshConfig();
    refreshRuns();
    const t = setInterval(() => {
      api<NonNullable<typeof status>>("/api/status").then(setStatus).catch(() => {});
      refreshRuns();
    }, 2000);
    return () => { clearInterval(t); window.removeEventListener("hashchange", sync); window.removeEventListener("focus", refreshConfig); };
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
    if (!selected || selected.startsWith("compare/") || selected === "benchmarks" || selected === "settings") return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const d = await api<RunDetail>(`/api/runs/${selected}`);
        if (stop) return;
        setDetail(d);
        timer = setTimeout(tick, ACTIVE.has(d.run.status) ? 700 : 4000);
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
  const title = comparisonId ? "Comparison" : benchmarks ? "Benchmarks" : home ? "New chat" : current?.turns[0]?.message ?? "Conversation";
  return <div className={`studio ${sidebar ? "with-sidebar" : ""}`}>
    {sidebar && <>
      <button className="nav-scrim" aria-label="Close sidebar" onClick={() => setSidebar(false)} />
      <aside className="rail" aria-label="Workspace sidebar">
        <div className="brand"><Mark /><strong>AJS</strong><button className="icon-button" title="Close sidebar" aria-label="Collapse sidebar" onClick={() => setSidebar(false)}><Icon name="panel" /></button></div>
        <nav className="rail-nav">
          <button className="new-chat" onClick={() => { setDraftNumber(n => n + 1); navigate(null); }}><Icon name="newChat" />New chat</button>
          <button onClick={() => setSearch(search === null ? "" : null)} aria-expanded={search !== null}><Icon name="search" />Search chats</button>
          <button aria-current={benchmarks ? "page" : undefined} onClick={() => navigate("benchmarks")}><Icon name="chart" />Benchmarks</button>
        </nav>
        <section className="history"><h2>Recent chats</h2>
          {search !== null && <input type="search" aria-label="Search recent chats" autoFocus placeholder="Search chats…" value={search} onChange={e => setSearch(e.target.value)} />}
          <div className="history-items">{chats.filter(c => c.title.toLowerCase().includes((search ?? "").toLowerCase())).map(c => <button key={c.id} title={c.title} aria-current={c.id === selected ? "page" : undefined} onClick={() => navigate(c.id)}>
            {c.branch_label && <small>{c.branch_label}</small>}<span>{c.title}</span>{["paused", "awaiting_approval"].includes(c.status) && <i className="needs-attention" title={c.status} />}
          </button>)}</div>
          {!chats.length && <p className="muted">Your chats will appear here.</p>}
        </section>
        <div className="rail-foot"><button onClick={() => openSettings("Connections & billing")}><Icon name="settings" />Settings</button>
          <div className="workspace-profile"><span className="profile-icon"><Icon name="terminal" /></span><div><b>Local workspace</b><small><i className={worker?.online ? "online-dot" : "offline-dot"} />{worker?.online ? "Worker online" : "Worker offline"}</small></div></div>
        </div>
      </aside></>}
    <main className="stage">
      <div className="topbar">{!sidebar && <button className="icon-button" aria-label="Open sidebar" onClick={() => setSidebar(true)}><Icon name="panel" /></button>}
        <span className="crumb">Workspace</span><span className="slash">/</span><span className="page-title">{title}</span>
        {sandbox && <span className="sandbox-indicator" title={sandbox.detail}><i className={sandbox.available ? "online-dot" : "offline-dot"} />{sandbox.available ? "Sandbox ready" : "Sandbox offline"}</span>}
      </div>
      {sandbox && !sandbox.available && <div className="banner bad">Sandbox unavailable. {sandbox.detail}</div>}
      {error && <div className="banner bad" role="alert">{error}</div>}
      {config && <StartRun key={draftNumber} config={config} onStarted={started} home={home} tab={tab} onTab={openSettings} close={closeSettings} />}
      {benchmarks && <div className="work-page"><h1>Benchmarks</h1><BenchmarksView /></div>}
      {comparisonId && <div className="work-page"><h1>Comparison</h1><CompareView key={comparisonId} id={comparisonId} onOpenRun={navigate} /></div>}
      {!home && !benchmarks && !comparisonId && (current && config ?
        <Conversation key={current.run.id} detail={current} models={config.models} reload={() => loadDetail(current.run.id)} onNavigate={started} /> :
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
function readChatDefaults(): Partial<ChatDefaults> {
  try { return JSON.parse(localStorage.getItem(preferenceKey) ?? "{}") ?? {}; }
  catch { return {}; }
}

function StartRun({ config, onStarted, home, tab, onTab, close }: {
  config: Config; onStarted: (id: string) => void; home: boolean; tab: SettingsTab | null;
  onTab: (tab: SettingsTab) => void; close: () => void;
}) {
  const [saved] = useState(readChatDefaults);
  const settingsChanged = useRef(false);
  const [task, setTask] = useState("");
  const [sourceKind, setSourceKind] = useState<"chat" | "fixture" | "path" | "empty">(saved.sourceKind ?? "fixture");
  const [fixture, setFixture] = useState(saved.fixture ?? config.fixtures[0] ?? "");
  const [folder, setFolder] = useState(saved.folder ?? "");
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
  const [sending, setSending] = useState(false);
  const [previewKey, setPreviewKey] = useState("");

  const [preview, setPreview] = useState<{ route?: RouteDecision; constraints?: Constraint[]; connection?: ConnectionInfo; error?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const defaults = JSON.stringify({ sourceKind, fixture, folder, modelId, allowed, askWrites, network, orchestration, maxSteps, maxMinutes, maxCost, rules, contextBudget, mcp });
  useEffect(() => {
    if (!settingsChanged.current) return;
    settingsChanged.current = false;
    try { localStorage.setItem(preferenceKey, defaults); } catch { /* The current chat still uses these settings. */ }
  }, [defaults]);

  const source = sourceKind === "chat" ? { kind: "chat" } : sourceKind === "fixture" ? { kind: "fixture", name: fixture } : sourceKind === "path" ? { kind: "path", path: folder } : { kind: "empty" };
  const payload = {
    task,
    source,
    modelId,
    dataPolicy: { allowedProviders: allowed },
    rules,
    settings: { writePolicy: askWrites ? "ask" : "auto", network, orchestration, maxSteps, maxDurationMs: maxMinutes * 60_000, maxCostUsd: maxCost, contextBudgetTokens: contextBudget, mcp },
  };
  const payloadKey = JSON.stringify(payload);

  // Route preview: computed locally on the server; nothing is sent to any provider.
  useEffect(() => {
    if (!task.trim() || (sourceKind === "path" && !folder.trim())) {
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
      const { runId } = await api<{ runId: string }>("/api/runs", { method: "POST", body: payloadKey });
      setTask("");
      onStarted(runId);
    } catch (e) {
      setError((e as Error).message);
    } finally { setSending(false); }
  };

  const live = config.models.filter((m) => !m.scripted);
  const mocks = config.models.filter((m) => m.scripted);
  const selectedModel = config.models.find((m) => m.id === modelId);
  const toggle = (p: LiveProvider) => setAllowed((a) => (a.includes(p) ? a.filter((x) => x !== p) : [...a, p]));

  const sourceName = sourceKind === "chat" ? "Just chat" : sourceKind === "fixture" ? fixture : sourceKind === "empty" ? "Empty project" : folder || "Choose folder";
  const ready = previewKey === payloadKey && Boolean(preview?.route);
  const loadDemo = () => {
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
      <h1>What are we working on?</h1>
      <p className="welcome-sub">Ask a question or give your coding agent a task.</p>
      <Composer placeholder={sourceKind === "chat" ? "Message AJS… (just chat: no project, no tools)" : undefined} value={task} onChange={setTask} send={run} disabled={!task.trim() || sending || (sourceKind === "path" && !folder.trim()) || Boolean(previewKey === payloadKey && preview?.error)}>
        <button type="button" className="tool-chip" onClick={() => onTab("Project & model")}><Icon name="folder" /><span>{sourceName}</span></button>
        <button type="button" className="model-chip" onClick={() => onTab("Project & model")}><span>{selectedModel?.label ?? "Auto model"}</span><Icon name="down" /></button>
      </Composer>
      {task.trim() && previewKey === payloadKey && preview?.route && <details className="route-info"><summary>{preview.route.modelId} · {preview.connection?.billing.label ?? preview.route.provider} · Run details</summary>
        <p>{preview.route.explanation}</p>{preview.connection && <ConnectionLine info={preview.connection} provider={preview.route.provider} />}
        <small>Estimated first call up to ${preview.route.estimate.firstCallMaxCostUsd.toFixed(4)} · run limit ${preview.route.estimate.maxCostUsd}</small>
        {Boolean(preview.constraints?.length) && <ConstraintList constraints={preview.constraints!} title="Pinned rules" />}
      </details>}
      {task.trim() && previewKey === payloadKey && preview?.route && !preview.route.scripted && preview.connection && <ConnectionLine provider={preview.route.provider} info={preview.connection} />}
      {(error || (previewKey === payloadKey && preview?.error)) && <p className="error" role="alert">{error ?? preview?.error}</p>}
      <div className="suggestions">
        <button onClick={() => setTask(DEFAULT_TASK)}><Icon name="code" />Explore project</button>
        <button onClick={() => { setSourceKind("fixture"); setFixture("buggy-calculator"); setModelId("mock-fix-tests-v1"); setTask("Find the failing calculator test and fix the bug."); }}><Icon name="terminal" />Fix a test</button>
        <button onClick={loadDemo} title="Load the 2-minute demo"><Icon name="play" />Try the demo</button>
      </div>
    </div></div>}
    {tab && <SettingsDialog tab={tab} onTab={onTab} close={close}>
      {tab === "Connections & billing" && <SettingsView />}
      {tab === "Project & model" && <div onChangeCapture={() => { settingsChanged.current = true; }}><h3>New chat defaults</h3>
      <fieldset className="source-options">
        <legend>What should this chat work on?</legend>
        <label className="inline">
          <input type="radio" checked={sourceKind === "chat"} onChange={() => setSourceKind("chat")} /> <b>Just chat</b> (no project)
        </label>
        <small className="muted source-hint">A normal conversation: ask questions, get explanations or code snippets right in the chat. No files, no tools, no sandbox, nothing to check.</small>
        <label className="inline">
          <input type="radio" checked={sourceKind === "fixture"} onChange={() => setSourceKind("fixture")} /> Sample project
        </label>
        <small className="muted source-hint">A small built-in practice project (e.g. a buggy calculator). The agent reads, edits and tests a copy of it. Good for trying AJS safely.</small>
        {sourceKind === "fixture" && (
          <select value={fixture} onChange={(e) => setFixture(e.target.value)}>
            {config.fixtures.map((f) => (
              <option key={f}>{f}</option>
            ))}
          </select>
        )}
        <label className="inline">
          <input type="radio" checked={sourceKind === "path"} onChange={() => setSourceKind("path")} /> Local folder / repository
        </label>
        <small className="muted source-hint">Your own code. AJS copies the folder (including uncommitted changes) and works on the copy; your folder is never modified. You get a diff and a .patch to apply yourself.</small>
        {sourceKind === "path" && <input type="text" placeholder="C:\\path\\to\\repo  or  /home/me/repo" value={folder} onChange={(e) => setFolder(e.target.value)} />}
        <label className="inline">
          <input type="radio" checked={sourceKind === "empty"} onChange={() => setSourceKind("empty")} /> Empty folder
        </label>
        <small className="muted source-hint">Start from nothing: the agent creates new files (e.g. "build a small CLI that…") in a fresh folder, with tools and the sandbox available.</small>
        <details className="source-compare">
          <summary>How these differ</summary>
          <table className="facts">
            <thead>
              <tr>
                <th></th>
                <th>Just chat</th>
                <th>Sample project</th>
                <th>Local folder</th>
                <th>Empty folder</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <th>Files the agent sees</th>
                <td>None</td>
                <td>A built-in practice project</td>
                <td>A copy of your folder</td>
                <td>None at first</td>
              </tr>
              <tr>
                <th>Can read/edit files and run tests</th>
                <td>No: answers only</td>
                <td>Yes, in the copy</td>
                <td>Yes, in the copy</td>
                <td>Yes, creates new files</td>
              </tr>
              <tr>
                <th>Your own files changed</th>
                <td>Never</td>
                <td>Never</td>
                <td>Never (you apply the patch)</td>
                <td>Never</td>
              </tr>
              <tr>
                <th>Diff, checks, checkpoints</th>
                <td>No</td>
                <td>Yes</td>
                <td>Yes</td>
                <td>Yes</td>
              </tr>
              <tr>
                <th>Best for</th>
                <td>Questions, explanations, snippets</td>
                <td>Trying AJS safely</td>
                <td>Real work on your code</td>
                <td>New projects from scratch</td>
              </tr>
            </tbody>
          </table>
        </details>
      </fieldset>
      {sourceKind === "chat" && <p className="muted">In a chat, “How to run it”, rules about files, and sandbox settings don't apply. With no provider connected, a scripted demo chat model answers and says so; connect a real model in Connections &amp; billing.</p>}
      <label>
        Model
        <select value={modelId} onChange={(e) => setModelId(e.target.value)}>
          <option value="auto">Auto (recommended)</option>
          {LIVE.map((p) => (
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
      <label>
        How to run it
        <select value={orchestration} onChange={(e) => setOrchestration(e.target.value as typeof orchestration)}>
          <option value="auto">Auto: simple tasks direct, larger coding tasks as a team</option>
          <option value="direct">Direct: one agent</option>
          <option value="team">Team: planner → coder ∥ test writer → reviewer → ≤1 repair</option>
        </select>
        <small className="muted">Every role uses the same selected model. Results are judged by checks that actually run.</small>
      </label>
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
        <label className="inline">
          <input type="checkbox" checked={askWrites} onChange={(e) => setAskWrites(e.target.checked)} /> Ask me before every file change
        </label>
        <label className="inline">
          <input type="checkbox" checked={network} onChange={(e) => setNetwork(e.target.checked)} /> Allow network inside the sandbox (off by default)
        </label>
        {config.mcp?.length > 0 && (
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
        <small className="muted">Pre-approved sandbox commands: {config.approvedCommands.join(", ")}. Anything else, secret files, and CI/VCS config need your approval.</small>
      </section></div>}
    </SettingsDialog>}
  </>;
}

function Conversation({ detail, models, reload, onNavigate }: {
  detail: RunDetail; models: ModelOption[]; reload: () => Promise<void>; onNavigate: (id: string) => void;
}) {
  const [message, setMessage] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const run = detail.run;
  // The model for the NEXT message. Changing it is always your explicit choice; the chat so far is carried over.
  const [nextModel, setNextModel] = useState(run.model_id);
  useEffect(() => setNextModel(run.model_id), [run.model_id]);
  const choices = models.filter((m) => m.id === run.model_id || (m.available && !m.billingBlocked && (!m.scripted || run.provider === "mock")));
  const chosen = models.find((m) => m.id === nextModel);
  const turns = detail.turns;
  const index = turns.findIndex(t => t.id === run.id);
  const latest = turns[turns.length - 1];
  const busy = ACTIVE.has(run.status) || run.status === "paused";
  const anchor = useRef<HTMLDivElement>(null);
  useEffect(() => { if (index > 0) anchor.current?.scrollIntoView({ block: "start" }); }, [index]);
  const send = async () => {
    setSending(true);
    setError("");
    try {
      const r = await api<{ runId: string }>(`/api/runs/${run.id}/messages`, { method: "POST", body: JSON.stringify({ message, ...(nextModel !== run.model_id ? { modelId: nextModel } : {}) }) });
      setMessage("");
      onNavigate(r.runId);
    } catch (e) { setError((e as Error).message); } finally { setSending(false); }
  };
  return <div className="thread">
    <div className="transcript">{turns.slice(0, index + 1).map(t => <article key={t.id} ref={t.id === run.id ? anchor : undefined}>
      <div className="user-message">{t.message}</div>
      <div className="assistant-tag"><Mark /><b>AJS</b>{t.model_id && <span className="turn-model">{t.model_id}</span>}{t.id === run.id && <span className={`status ${run.status}`}>{run.status.replace(/_/g, " ")}</span>}</div>
      <div className="answer">{t.final_text ? <ChatAnswer text={t.final_text} /> : (t.status === "running" ? "Working on your request…" : t.status === "queued" ? "Waiting for the worker…" : t.status === "paused" ? "This run needs your attention." : t.status === "awaiting_approval" ? "A tool is waiting for your approval." : "This turn ended without a final reply.")}</div>
      {t.id !== run.id && <button className="link" onClick={() => onNavigate(t.id)}>View run details</button>}
    </article>)}</div>
    <RunView detail={detail} models={models} reload={reload} onNavigate={onNavigate} />
    <div className="reply-dock">{latest.id !== run.id ? <button className="secondary" onClick={() => onNavigate(latest.id)}>Continue at latest message</button> :
      <><Composer followUp value={message} onChange={setMessage} send={send} disabled={busy || sending || !message.trim()}>
        <label className="reply-model">
          <span className="sr-only">Model for your next message</span>
          <select aria-label="Model for your next message" value={nextModel} onChange={(e) => setNextModel(e.target.value)}>
            {choices.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
                {m.id === run.model_id ? " (current)" : ""}
              </option>
            ))}
          </select>
          <small>
            {chosen?.scripted ? "Scripted mock · $0" : chosen?.billing?.label ?? `up to ${JSON.parse(run.settings).maxCostUsd} per turn`}
            {nextModel !== run.model_id ? " · switching models: the chat so far goes to the new model" : ""}
          </small>
        </label>
      </Composer>{error && <p role="alert" className="error">{error}</p>}</>}</div>
  </div>;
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
      {active || run.status === "paused" ? <button className="secondary stop-run" onClick={() => post(`/api/runs/${run.id}/cancel`)}>Cancel run</button> : null}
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
        (["needs_connection", "auth", "quota"].includes(run.pause_kind ?? "") && run.provider !== "mock" ? (
          <ConnectionPausedCard run={run} onRetry={() => post(`/api/runs/${run.id}/retry`)} onResume={(id) => post(`/api/runs/${run.id}/connection`, { connectionId: id })}>
            <SwitchModel run={run} models={models} onSwitch={(id) => post(`/api/runs/${run.id}/switch-model`, { modelId: id, approved: true })} />
          </ConnectionPausedCard>
        ) : (
          <PausedCard run={run} models={models} onRetry={() => post(`/api/runs/${run.id}/retry`)} onSwitch={(id) => post(`/api/runs/${run.id}/switch-model`, { modelId: id, approved: true })} />
        ))}
      {actionError && <div className="banner bad">{actionError}</div>}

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

      <details className="run-disclosure"><summary>Proposed changes <small>{changes.length} files</small></summary>
        <h2>
          {changes.length > 0 && (
            <a className="download" href={`/api/runs/${run.id}/patch`}>
              Download .patch
            </a>
          )}
        </h2>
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
            <span className="muted">(from the {c.source === "task" ? "task" : "rules field"})</span>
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

function PausedCard({ run, models, onRetry, onSwitch }: { run: RunRow; models: ModelOption[]; onRetry: () => void; onSwitch: (id: string) => void }) {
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
  switch (event.type) {
    case "waiting_for_connection":
      return <span className="warn">Waiting for you to connect {p.provider}: {p.reason}. The task, provider and model are kept.</span>;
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
          <b>Route:</b> <code>{p.modelId}</code> ({p.mode === p.basis ? p.mode : `${p.mode}, ${String(p.basis).replace("_", " ")}`}) <span className="muted">— decided locally; {p.category}</span>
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

