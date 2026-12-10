import { useEffect, useRef, useState } from "react";
import { api, DiffView } from "./App";
import { ChatAnswer, Composer, Icon, Mark } from "./ChatUI";

// Milestone 23: "Your computers" in the Code space. Each account links its own computers (Runback in
// VS Code: "Runback: Link to Runback web"). Their VS Code chats are copied here; while a computer is
// online (and linked as "View and continue"), a follow-up, an approval, Stop or a new chat is relayed
// to it and runs THERE, with its own models and keys. Apply stays in VS Code on that computer.
// Milestone 24: every Code task can start here on a linked computer ("Runs on"), in a folder that
// computer offers or as a new project in its projects folder.
// Milestone 26: starting a task moved to CodeStart.tsx (one device picker and one Folder choice for
// every computer); whether a computer is online shows there and at the top right, not in the sidebar.

export interface LinkedChatSummary { chatId: string; title: string; folder: string; status: string; updated: number }
export interface LinkedComputer {
  id: string;
  name: string;
  mode: "continue" | "view";
  online: boolean;
  lastSeenAt: string | null;
  linkedAt: string;
  info: {
    name?: string;
    worker?: boolean;
    /** Milestone 24: the folders that computer offers to the website (it checks each request again). */
    folders?: Array<{ folder: string; name: string; vscodeOpen: boolean; chats?: number; from?: "chats" | "vscode" | "projects"; inProjects?: boolean }>;
    /** Where that computer creates new projects. */
    projectsDir?: string;
    /** Milestone 26: what "Upload folder…" may send to it. */
    uploads?: { bytes: number; files: number };
    models?: Array<{ id: string; label: string; available: boolean; scripted?: boolean }>;
  };
  chats: LinkedChatSummary[];
}
interface LinkedChat {
  chatId: string;
  folder: string;
  title: string;
  status: string;
  orchestration: "auto" | "direct" | "team";
  totalCostUsd: number;
  turns: Array<{ id: string; message: string; reply: string | null; status: string; modelId: string; costUsd: number; createdAt: string }>;
  progress: string[];
  approvals: Array<{ id: number; runId: string; tool: string; summary: string; reason: string }>;
  changes: { runId: string | null; files: Array<{ path: string; change: string; binary: boolean; locked: boolean; yours: string; patch: string | null; cut: boolean }> };
  redactions: number;
  /** Milestone 26: each reply is saved into the folder on that computer (else Apply in VS Code there). */
  savesToFolder?: boolean;
}

/** "linked/<computer>/<chat>" or "linked/<computer>/new/<folder>" (the hash of the page). */
export function parseLinked(selected: string | null): { computerId: string; chatId?: string; folder?: string } | null {
  const m = /^linked\/([^/]+)\/(?:new\/(.+)|([^/]+))$/.exec(selected ?? "");
  if (!m) return null;
  return m[2] !== undefined ? { computerId: m[1], folder: decodeURIComponent(m[2]) } : { computerId: m[1], chatId: m[3] };
}
export const linkedPath = (computerId: string, chatId: string) => `linked/${computerId}/${chatId}`;
export const linkedNewPath = (computerId: string, folder: string) => `linked/${computerId}/new/${encodeURIComponent(folder)}`;

function since(iso: string | null): string {
  if (!iso) return "never";
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 90) return `${Math.max(s, 1)} s ago`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : new Date(iso).toLocaleDateString();
}

export function useLinkedComputers(enabled: boolean, everyMs = 3000) {
  const [state, setState] = useState<{ computers: LinkedComputer[]; address: string } | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let stop = false;
    const load = () => api<{ computers: LinkedComputer[]; address: string }>("/api/link/computers").then((s) => { if (!stop) setState(s); }).catch(() => {});
    load();
    const t = setInterval(load, everyMs);
    return () => { stop = true; clearInterval(t); };
  }, [enabled, everyMs, tick]);
  return { ...(state ?? { computers: [], address: "" }), loaded: state !== null, reload: () => setTick((n) => n + 1) };
}

/** The sidebar: each linked computer with its VS Code chats by folder, and "Link a computer". */
export function YourComputers({ computers, selected, onOpen, onLink, onUnlink }: {
  computers: LinkedComputer[]; selected: string | null; onOpen: (id: string) => void; onLink: () => void; onUnlink: (c: LinkedComputer) => void;
}) {
  return <div className="your-computers">
    <h3 className="computers-head">Your computers<button type="button" className="link" onClick={onLink}>Link a computer</button></h3>
    {!computers.length && <p className="muted">Link your computer: Code tasks run there, and its VS Code chats show here.</p>}
    {computers.map((c) => {
      const folders = new Map<string, LinkedChatSummary[]>();
      for (const chat of c.chats) folders.set(chat.folder, [...(folders.get(chat.folder) ?? []), chat]);
      return <div className="code-group computer" key={c.id}>
        <h3 title={`Linked ${new Date(c.linkedAt).toLocaleString()} · ${c.mode === "view" ? "View only" : "View and continue"}`}><Icon name="code" />{c.name}</h3>
        {[...folders].map(([folder, chats]) => <div key={folder} className="computer-folder">
          <div className="folder-name" title={folder}><span>{folder.split(/[\\/]/).filter(Boolean).pop() ?? folder}</span>
            {c.mode === "continue" && <button type="button" className="icon-button" title={`New chat in ${folder} (runs on ${c.name})`} aria-label={`New chat in ${folder} on ${c.name}`} disabled={!c.online} onClick={() => onOpen(linkedNewPath(c.id, folder))}><Icon name="newChat" /></button>}
          </div>
          <div className="history-items">{chats.map((chat) => <div className="history-item" key={chat.chatId}>
            <button title={chat.title} aria-current={selected === linkedPath(c.id, chat.chatId) ? "page" : undefined} onClick={() => onOpen(linkedPath(c.id, chat.chatId))}>
              <span>{chat.title}</span>{chat.status === "awaiting_approval" && <i className="needs-attention" title="Waiting for your approval" />}
            </button>
          </div>)}</div>
        </div>)}
        {!c.chats.length && <p className="muted">No VS Code chats copied yet.</p>}
        <button type="button" className="link unlink" onClick={() => onUnlink(c)}>Unlink {c.name}</button>
      </div>;
    })}
  </div>;
}

/** Link a computer: a one-time code (10 minutes) and what to do with it in VS Code. */
export function LinkDialog({ close, computers }: { close: () => void; computers: LinkedComputer[] }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [code, setCode] = useState<{ code: string; expiresAt: string; address: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const before = useRef(new Set(computers.map((c) => c.id)));
  useEffect(() => {
    ref.current?.showModal();
    api<{ code: string; expiresAt: string; address: string }>("/api/link/codes", { method: "POST", body: "{}" }).then(setCode).catch((e) => setError((e as Error).message));
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const linked = computers.find((c) => !before.current.has(c.id));
  const left = code ? Math.max(0, Math.round((Date.parse(code.expiresAt) - now) / 1000)) : 0;
  return <dialog className="settings-dialog link-dialog" aria-labelledby="link-title" ref={ref} onCancel={close}>
    <div className="dialog-inner"><div className="dialog-head"><h2 id="link-title">Link a computer</h2><button className="icon-button" aria-label="Close" onClick={close}><Icon name="close" /></button></div>
      <div className="settings-content">
        {error && <p className="error" role="alert">{error}</p>}
        {linked ? <p className="good" role="status">Linked: <b>{linked.name}</b>. Its VS Code chats appear under Your computers.</p> : code && <>
          <ol>
            <li>On the computer, open VS Code with Runback.</li>
            <li>Run <b>Runback: Link to Runback web</b> (Ctrl+Shift+P).</li>
            <li>Enter this address and code, then choose <b>View and continue from the browser</b> or <b>View only</b>.</li>
          </ol>
          <p className="link-code-row">Address <code className="link-address">{code.address}</code></p>
          <p className="link-code-row">Code <code className="link-code">{code.code}</code> <span className="muted">{left > 0 ? `valid for ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}` : "expired: close and open this again for a new code"}</span></p>
          <p className="muted">The computer's Runback keeps one outgoing connection to this website (no port is opened on it). Its chats run there, with its own models and keys. Secrets are removed before anything is copied here. Apply stays in VS Code.</p>
        </>}
        <div className="dialog-actions"><button type="button" onClick={close}>{linked ? "Done" : "Close"}</button></div>
      </div></div>
  </dialog>;
}

/** Send a request to the computer and wait for its answer (it runs there). */
export async function relay(computerId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { id } = await api<{ id: number }>(`/api/link/computers/${computerId}/commands`, { method: "POST", body: JSON.stringify(body) });
  for (let i = 0; i < 300; i++) {
    const r = await api<{ status: string; result: Record<string, unknown> | null; error: string | null }>(`/api/link/commands/${id}`);
    if (r.status === "done") return r.result ?? {};
    if (r.status === "failed") throw new Error(r.error ?? "The computer couldn't do that.");
    await new Promise((res) => setTimeout(res, 400));
  }
  throw new Error("No answer from the computer yet. It may be busy or going offline.");
}

const ACTIVE = new Set(["queued", "running", "awaiting_approval"]);

/** Why the browser can't act on this computer right now (null: it can). */
export function blocked(c: LinkedComputer | null): string | null {
  if (!c) return "Loading…";
  if (c.mode === "view") return `${c.name} is linked as View only. To send from here, unlink it and link it again with “View and continue from the browser”.`;
  if (!c.online) return `${c.name} is offline (last seen ${since(c.lastSeenAt)}). Turn it on and open VS Code (Runback starts with it) to continue from here.`;
  if (c.info.worker === false) return `${c.name} is online, but its Runback worker isn't running, so nothing would run. Open the Runback panel in VS Code there.`;
  return null;
}

function AgentAndModel({ computer, modelId, setModelId, agent, setAgent, fresh = false }: {
  /** A new chat: no "as before" choices. */
  fresh?: boolean;
  computer: LinkedComputer | null; modelId: string; setModelId: (v: string) => void; agent: string; setAgent: (v: string) => void;
}) {
  const models = (computer?.info.models ?? []).filter((m) => m.available);
  return <>
    <label className="model-chip"><span className="sr-only">Model</span>
      <select aria-label="Model" value={modelId} onChange={(e) => setModelId(e.target.value)}>
        {!fresh && <option value="">Model: as before</option>}
        <option value="auto">Auto</option>
        {models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
      </select>
    </label>
    <label className="model-chip agent-chip"><span className="sr-only">Agent</span>
      <select aria-label="Agent" value={agent} onChange={(e) => setAgent(e.target.value)}>
        {!fresh && <option value="">Agent: as before</option>}
        <option value="auto">Agent: Auto</option>
        <option value="direct">Agent: One agent</option>
        <option value="team">Agent: Team</option>
      </select>
    </label>
  </>;
}

/** A linked computer's VS Code chat (its copy), and the composer that relays to the computer. */
export function LinkedChatView({ computerId, chatId, onOpen }: { computerId: string; chatId: string; onOpen: (id: string) => void }) {
  const [data, setData] = useState<{ computer: LinkedComputer; chat: LinkedChat } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const [modelId, setModelId] = useState("");
  const [agent, setAgent] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const d = await api<{ computer: LinkedComputer; chat: LinkedChat }>(`/api/link/computers/${computerId}/chats/${chatId}`);
        if (stop) return;
        setData(d);
        setError(null);
        timer = setTimeout(load, ACTIVE.has(d.chat.status) ? 1200 : 3000);
      } catch (e) {
        if (!stop) setError((e as Error).message);
        timer = setTimeout(load, 4000);
      }
    };
    void load();
    return () => { stop = true; clearTimeout(timer); };
  }, [computerId, chatId, tick]);
  const computer = data?.computer ?? null;
  const chat = data?.chat;
  const why = blocked(computer);
  const act = async (label: string, body: Record<string, unknown>) => {
    setBusy(label);
    setError(null);
    try {
      await relay(computerId, { ...body, chatId });
      setTick((n) => n + 1);
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(null);
    }
  };
  if (!chat) return error ? <div className="banner bad" role="alert">{error}</div> : <p className="loading">Loading conversation…</p>;
  const running = ACTIVE.has(chat.status);
  return <div className="thread linked-chat">
    <section className="vscode-panel" aria-label="Linked computer">
      <header>
        <b><Icon name="code" /> {computer?.name} · {chat.folder.split(/[\\/]/).filter(Boolean).pop()}</b>
        <small className="muted" title={chat.folder}>{chat.folder}</small>
      </header>
      <p className="muted">A copy of a VS Code chat on {computer?.name}. Messages you send here run on that computer, with its models and keys. {chat.savesToFolder ? "Each reply’s files are saved into the folder there (a file changed there meanwhile is kept)." : "Apply happens in VS Code there."}{chat.redactions ? ` ${chat.redactions} secret${chat.redactions === 1 ? " was" : "s were"} removed from this copy.` : ""}</p>
    </section>
    <div className="transcript">{chat.turns.map((t) => <article key={t.id}>
      <div className="user-message">{t.message}</div>
      <div className="assistant-tag"><Mark /><b>AJS</b>{t.modelId && <span className="turn-model">{t.modelId}</span>}<span className={`status ${t.status}`}>{t.status.replace(/_/g, " ")}</span></div>
      <div className="answer">{t.reply ? <ChatAnswer text={t.reply} /> : ACTIVE.has(t.status) ? "Working on it on your computer…" : "This turn ended without a final reply."}</div>
    </article>)}</div>
    {chat.progress.length > 0 && <details className="vscode-changes" open={running}><summary>Progress of the latest message</summary><pre className="linked-progress">{chat.progress.join("\n")}</pre></details>}
    {chat.approvals.map((a) => <div key={a.id} className="approval-card notice" role="group" aria-label="Approval">
      <b>Waiting for your approval:</b> <code>{a.tool}</code> {a.summary && <code>{a.summary}</code>}
      <div className="muted">{a.reason}</div>
      <div className="dialog-actions">
        <button type="button" disabled={Boolean(why) || Boolean(busy)} onClick={() => void act("Approving…", { kind: "approval", approvalId: a.id, decision: "approved" })}>Approve</button>
        <button type="button" className="secondary" disabled={Boolean(why) || Boolean(busy)} onClick={() => void act("Denying…", { kind: "approval", approvalId: a.id, decision: "denied" })}>Deny</button>
      </div>
    </div>)}
    {chat.changes.files.length > 0 && <details className="vscode-changes" open>
      <summary>Changes · {chat.changes.files.length} file{chat.changes.files.length === 1 ? "" : "s"} · <b>{chat.savesToFolder ? `saved into the folder on ${computer?.name}` : `Apply in VS Code on ${computer?.name}`}</b></summary>
      {chat.changes.files.map((f) => <details key={f.path} className="vscode-file">
        <summary><code>{f.path}</code> <span className={`tag ${f.change}`}>{f.change}</span>{f.locked && <span className="tag locked">🔒 locked</span>}</summary>
        {f.binary ? <p className="muted">Binary file: not shown.</p> : f.patch ? <><DiffView patch={f.patch} />{f.cut && <p className="muted">Cut here: open it in VS Code to see all of it.</p>}</> : <p className="muted">Too large to copy here: open it in VS Code.</p>}
      </details>)}
    </details>}
    <div className="reply-dock">
      {why && <p className="notice" role="status">{why}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {busy && <p className="muted" role="status">{busy}</p>}
      <Composer followUp value={message} onChange={setMessage} disabled={Boolean(why) || Boolean(busy) || !message.trim()}
        onStop={running && !why ? () => void act("Stopping…", { kind: "stop" }) : undefined}
        send={async () => { if (await act("Sending to your computer…", { kind: "message", message, ...(modelId ? { modelId } : {}), ...(agent ? { orchestration: agent } : {}) })) setMessage(""); }}>
        <AgentAndModel computer={computer} modelId={modelId} setModelId={setModelId} agent={agent} setAgent={setAgent} />
      </Composer>
      <button type="button" className="link" onClick={() => onOpen("")}>Back to Code</button>
    </div>
  </div>;
}

/** No linked computer yet: what to do first (Code tasks run on your own computer). */
export function CodeSetup({ onLink }: { onLink: () => void }) {
  return <div className="code-setup" role="region" aria-label="Set up your computer">
    <h2>Code runs on your own computer</h2>
    <p className="muted">Your computer reads and edits the files, runs the commands and tests, and calls the models with its own keys. This website shows the progress and relays what you send. You can use it from a phone too.</p>
    <ol>
      <li>On your computer, install <b>Runback for VS Code</b> (the <code>runback-0.1.0.vsix</code> from your admin: <i>Extensions → … → Install from VSIX</i>).</li>
      <li>Here: <button type="button" className="link" onClick={onLink}>Link a computer</button>. It shows an address and a one-time code.</li>
      <li>In VS Code: <b>Runback: Link to Runback web</b>, enter the address and code, and choose <b>View and continue from the browser</b>.</li>
    </ol>
    <p className="muted">Then choose the computer and a folder here, or start a new project on it.</p>
  </div>;
}
