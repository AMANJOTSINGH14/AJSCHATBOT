import { useEffect, useState } from "react";
import { api, DiffView } from "./App";
import { Icon } from "./ChatUI";
import type { CodeFolder, CodeStatus, Space } from "./codeSpace";
export { groupCodeChats, spaceFromPath, spacePath, type CodeFolder, type CodeStatus, type Space } from "./codeSpace";

// Milestone 22: the web app's Code space. Chat holds plain chats; Code holds everything that works on
// files: local folders, sample and new projects, and this computer's VS Code chats (shown here,
// continued here, applied in VS Code).

export function SpaceSwitch({ space, onSwitch }: { space: Space; onSwitch: (s: Space) => void }) {
  return <div className="space-switch" role="group" aria-label="Chat or Code">
    <button type="button" className="icon-button" aria-pressed={space === "chat"} title="Chat: plain conversations" aria-label="Chat" onClick={() => onSwitch("chat")}><Icon name="chat" /></button>
    <button type="button" className="icon-button" aria-pressed={space === "code"} title="Code: projects, folders and your VS Code chats" aria-label="Code" onClick={() => onSwitch("code")}><Icon name="code" /></button>
  </div>;
}

/** This computer's Runback and VS Code, polled while the Code space is open. */
export function useCodeStatus(enabled: boolean, everyMs = 3000): CodeStatus | null {
  const [status, setStatus] = useState<CodeStatus | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let stop = false;
    const tick = () => api<CodeStatus>("/api/code/status").then((s) => { if (!stop) setStatus(s); }).catch(() => {});
    tick();
    const t = setInterval(tick, everyMs);
    return () => { stop = true; clearInterval(t); };
  }, [enabled, everyMs]);
  return status;
}

export function VsCodeSign({ folder }: { folder?: CodeFolder }) {
  const open = Boolean(folder?.vscode.open);
  return <span className="vscode-sign" title={open ? "VS Code is open on this folder: Apply there." : "Open this folder in VS Code to apply changes."}>
    <i className={open ? "online-dot" : "offline-dot"} />VS Code: {open ? "open" : "not open"}
  </span>;
}

interface CodeChanges {
  chatId: string;
  folder: string;
  runId: string | null;
  status: string;
  files: Array<{ path: string; change: "added" | "modified" | "deleted"; binary: boolean; locked: boolean; yours: "ready" | "applied" | "changed"; patch: string | null; cut: boolean }>;
}

const YOURS: Record<CodeChanges["files"][number]["yours"], string> = {
  ready: "ready to apply in VS Code",
  applied: "already in your folder",
  changed: "your file changed since (VS Code shows it as a conflict)",
};

/** A VS Code chat opened on the web: where it lives, whether VS Code is open, and its changes (Apply is in VS Code). */
export function VsCodeChatPanel({ chatId, folder, status, version, savesToFolder = false }: {
  chatId: string; folder: string; status: CodeStatus | null; version: string;
  /** Milestone 26: a folder in the projects folder (New folder / Upload): each reply is saved into it. */
  savesToFolder?: boolean;
}) {
  const [changes, setChanges] = useState<CodeChanges | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let stop = false;
    api<CodeChanges>(`/api/code/chats/${encodeURIComponent(chatId)}/changes`).then((c) => { if (!stop) { setChanges(c); setError(null); } }).catch((e) => { if (!stop) setError((e as Error).message); });
    return () => { stop = true; };
  }, [chatId, version]);
  const info = status?.folders.find((f) => f.folder.toLowerCase() === folder.toLowerCase());
  const name = folder.split(/[\\/]/).filter(Boolean).pop() ?? folder;
  return <section className="vscode-panel" aria-label="VS Code chat">
    <header>
      <b><Icon name="code" /> VS Code chat · {name}</b>
      <VsCodeSign folder={info} />
      <small className="muted" title={folder}>{folder}</small>
    </header>
    <p className="muted">{savesToFolder
      ? "Messages you send here run on this computer, like messages sent in VS Code. Each reply's files are saved into this folder; a file you changed there meanwhile is kept."
      : "Messages you send here run on this computer, like messages sent in VS Code. Apply and Discard happen in VS Code, because only VS Code can see your unsaved edits."}</p>
    {error && <p className="error" role="alert">{error}</p>}
    {changes && (changes.files.length === 0
      ? <p className="muted">{savesToFolder ? "No changes." : "No changes to apply."}</p>
      : <details className="vscode-changes" open>
        <summary>Changes · {changes.files.length} file{changes.files.length === 1 ? "" : "s"} · <b>{savesToFolder ? "saved into the folder" : "Apply in VS Code"}</b></summary>
        {changes.files.map((f) => <details key={f.path} className="vscode-file">
          <summary><code>{f.path}</code> <span className={`tag ${f.change}`}>{f.change}</span>{f.locked && <span className="tag locked">🔒 locked</span>} <span className="muted">{YOURS[f.yours]}</span></summary>
          {f.binary ? <p className="muted">Binary file: not shown, and never applied.</p> : f.patch ? <><DiffView patch={f.patch} />{f.cut && <p className="muted">Cut here: open it in VS Code to see all of it.</p>}</> : null}
        </details>)}
      </details>)}
  </section>;
}

export type Agent = "auto" | "direct" | "team";

export const AGENT_HELP: Record<Agent, string> = {
  auto: "Runback decides: one agent for most work, a team for larger coding tasks on existing code.",
  direct: "One agent does the whole task.",
  team: "A planner, a coder and a test writer in parallel, a reviewer, and at most one repair. More model calls; with commands on your computer you may be asked by two agents.",
};

/** The Agent picker (Team mode): next to the model in the Code space. */
export function AgentChip({ value, onChange }: { value: Agent; onChange: (v: Agent) => void }) {
  return <label className="model-chip agent-chip" title={AGENT_HELP[value]}>
    <span className="sr-only">Agent</span>
    <select aria-label="Agent" value={value} onChange={(e) => onChange(e.target.value as Agent)}>
      <option value="auto">Agent: Auto</option>
      <option value="direct">Agent: One agent</option>
      <option value="team">Agent: Team</option>
    </select>
  </label>;
}
