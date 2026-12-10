import { useEffect, useRef, useState } from "react";
import { api } from "./App";
import { Composer, Icon } from "./ChatUI";
import { AGENT_HELP, AgentChip, type Agent } from "./Code";
import { blocked, linkedPath, relay, type LinkedComputer } from "./Linked";
import { DEFAULT_UPLOAD_LIMITS, mb, plainName, readPicked, sendParts, tooBig, type Picked, type UploadLimits } from "./upload";

// Milestone 26: one way to start a Code task, wherever you are (a laptop or a phone). In the message box:
// "Runs on" (the computers you can use, with their state) and "Folder" (that computer's folders, New
// folder…, Upload folder…). Send is off, with the reason, when the computer is off, isn't linked, or
// isn't running Runback. The task runs on that computer, as a chat VS Code shows too.

export interface DeviceFolder {
  folder: string; name: string; vscodeOpen: boolean; chats?: number; from?: "chats" | "vscode" | "projects";
  /** In that computer's projects folder: each reply is saved into it (else Apply in VS Code there). */
  inProjects?: boolean;
}
export interface Device {
  /** "this" (the computer this page comes from) or a linked computer's id. */
  id: string;
  name: string;
  /** Why a task can't start there now; null: it can. */
  blocked: string | null;
  /** "ready", "offline since 12:40", "Runback not running", "view only", "Docker off". */
  state: string;
  folders: DeviceFolder[] | null;
  projectsDir: string | null;
  models: Array<{ id: string; label: string }>;
  limits: UploadLimits;
}

export const deviceLabel = (d: Device) => `${d.name} · ${d.state}`;

/** "12:40" today, else "9 Dec, 12:40". */
export function sinceTime(iso: string | null): string {
  if (!iso) return "never";
  const d = new Date(iso);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString() ? time : `${d.toLocaleDateString([], { day: "numeric", month: "short" })}, ${time}`;
}

/** A linked computer as a place to run (its state from its last call to the website). */
export function linkedDevice(c: LinkedComputer): Device {
  const state = c.mode === "view" ? "view only" : !c.online ? `offline since ${sinceTime(c.lastSeenAt)}` : c.info.worker === false ? "Runback not running" : "ready";
  return {
    id: c.id,
    name: c.name,
    blocked: blocked(c),
    state,
    folders: c.info.folders ?? [],
    projectsDir: c.info.projectsDir ?? null,
    models: (c.info.models ?? []).filter((m) => m.available),
    limits: c.info.uploads ?? DEFAULT_UPLOAD_LIMITS,
  };
}

export interface ThisComputerFolders { folders: DeviceFolder[]; projectsDir: string; limits: UploadLimits }

/** The folders this computer offers (polled while the Code start screen is open). */
export function useThisComputerFolders(enabled: boolean, everyMs = 5000): ThisComputerFolders | null {
  const [state, setState] = useState<ThisComputerFolders | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let stop = false;
    const load = () => api<ThisComputerFolders>("/api/code/folders").then((s) => { if (!stop) setState(s); }).catch(() => {});
    load();
    const t = setInterval(load, everyMs);
    return () => { stop = true; clearInterval(t); };
  }, [enabled, everyMs]);
  return state;
}

/** This computer: ready when its worker runs (VS Code or npm run demo); Docker only for commands run in Docker. */
export function thisDevice(o: { workerOnline: boolean | undefined; sandboxAvailable: boolean | undefined; folders: ThisComputerFolders | null; models: Array<{ id: string; label: string }> }): Device {
  const off = o.workerOnline === false;
  return {
    id: "this",
    name: "This computer",
    blocked: off ? "Runback isn't running on this computer, so nothing would run. Start it (open VS Code with Runback, or run npm run demo)." : null,
    state: off ? "Runback not running" : o.workerOnline === undefined ? "checking…" : o.sandboxAvailable === false ? "ready (Docker off)" : "ready",
    folders: o.folders?.folders ?? null,
    projectsDir: o.folders?.projectsDir ?? null,
    models: o.models,
    limits: o.folders?.limits ?? DEFAULT_UPLOAD_LIMITS,
  };
}

/** The chat's computer and its state, in the top right (instead of "Sandbox ready"). */
export function DeviceState({ device }: { device: Device | null }) {
  if (!device) return null;
  return <span className="sandbox-indicator device-state" role="status" aria-label="Computer" title={device.blocked ?? `${device.name} is ready: tasks run there.`}>
    <i className={device.blocked ? "offline-dot" : "online-dot"} /><span>{deviceLabel(device)}</span>
  </span>;
}

const NEW = "\u0000new";
const UPLOAD = "\u0000upload";
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const sep = (dir: string | null) => (dir?.includes("\\") ? "\\" : "/");

/** The folder a name means on that computer (as the PC decides: its projects folder first, else the one folder with that name). */
function folderNamed(d: Device, name: string): DeviceFolder | null {
  const all = (d.folders ?? []).filter((f) => same(f.name, name));
  return all.find((f) => f.inProjects || f.from === "projects") ?? (all.length === 1 ? all[0] : null);
}

export function CodeStart({ devices, deviceId, onDevice, onOpen, onDemo, onLink, initialFolder }: {
  devices: Device[];
  deviceId: string;
  onDevice: (id: string) => void;
  /** Open the new chat: a local run id, or a linked chat's path. */
  onOpen: (id: string) => void;
  /** "Try the demo" (the sample project): not for people on the website. */
  onDemo?: () => void;
  onLink?: () => void;
  initialFolder?: string;
}) {
  const device = devices.find((d) => d.id === deviceId) ?? devices[0] ?? null;
  const [folderChoice, setFolderChoice] = useState(initialFolder ?? "");
  const [newName, setNewName] = useState("");
  const [picked, setPicked] = useState<Picked | null>(null);
  const [uploadName, setUploadName] = useState("");
  const [message, setMessage] = useState("");
  const [modelId, setModelId] = useState("auto");
  const [agent, setAgent] = useState<Agent>("auto");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const folderInput = useRef<HTMLInputElement>(null);
  const filesInput = useRef<HTMLInputElement>(null);
  useEffect(() => { folderInput.current?.setAttribute("webkitdirectory", ""); }, []);

  const folders = device?.folders ?? [];
  // The chosen folder; else the first the computer offers (open in VS Code first); New folder when it offers none.
  const choice = folderChoice === NEW || folderChoice === UPLOAD ? folderChoice : folders.find((f) => same(f.folder, folderChoice))?.folder ?? folders[0]?.folder ?? NEW;
  const chosen = folders.find((f) => f.folder === choice);
  const name = choice === NEW ? newName.trim() : choice === UPLOAD ? uploadName.trim() : "";
  const nameProblem = (choice === NEW || (choice === UPLOAD && picked)) && name ? plainName(name) : null;
  const existing = device && name && !nameProblem ? folderNamed(device, name) : null;
  const big = choice === UPLOAD && picked && !existing && device ? tooBig(picked, device.limits) : null;
  const missing = choice === NEW ? (name ? null : "Name the new folder.") : choice === UPLOAD ? (!picked ? "Choose the folder to upload." : !name ? "Name the folder." : null) : null;
  const why = !device ? "No computer to run on yet." : device.blocked ?? nameProblem ?? big;
  const where = (n: string) => `${device?.projectsDir ?? "its projects folder"}${sep(device?.projectsDir ?? null)}${n}`;
  const models = device?.models ?? [];
  const modelValue = modelId === "auto" || models.some((m) => m.id === modelId) ? modelId : "auto";

  const pick = async (list: FileList | null) => {
    const files = Array.from(list ?? []);
    if (!files.length) return;
    setError(null);
    try {
      const p = await readPicked(files);
      setPicked(p);
      setUploadName(p.name);
    } catch (e) {
      setError((e as Error).message);
    }
    if (folderInput.current) folderInput.current.value = "";
    if (filesInput.current) filesInput.current.value = "";
  };

  const start = async () => {
    if (!device || why || missing) return;
    setError(null);
    setBusy(`Starting it on ${device.name}…`);
    try {
      const common = { message, modelId: modelValue || "auto", orchestration: agent };
      let body: Record<string, unknown>;
      if (choice === NEW) body = { name, ...common };
      else if (choice !== UPLOAD) body = { folder: choice, ...common };
      else if (existing) body = { name, upload: true, ...common }; // already on that computer: nothing is sent
      else {
        const base = device.id === "this" ? "/api/code/uploads" : `/api/link/computers/${encodeURIComponent(device.id)}/uploads`;
        const { id } = await api<{ id: string }>(base, { method: "POST", body: JSON.stringify({ name }) });
        try {
          await sendParts(picked!, (files) => api(`${base}/${id}/files`, { method: "POST", body: JSON.stringify({ files }) }), (sent) => setBusy(`Uploading to ${device.name}… ${mb(sent)} of ${mb(picked!.bytes)}`));
        } catch (e) {
          void api(`${base}/${id}`, { method: "DELETE" }).catch(() => {});
          throw e;
        }
        body = { name, uploadId: id, ...common };
        setBusy(`Starting it on ${device.name}…`);
      }
      if (device.id === "this") {
        const r = await api<{ chatId: string }>("/api/code/tasks", { method: "POST", body: JSON.stringify(body) });
        onOpen(r.chatId);
      } else {
        const kind = choice === NEW ? "newProject" : choice === UPLOAD ? "upload" : "newChat";
        const r = await relay(device.id, { kind, ...body });
        onOpen(linkedPath(device.id, String(r.chatId)));
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  };

  const dest = !device ? null
    : choice === NEW ? (!name ? null : existing ? <>“{name}” is already on {device.name} (<code title={existing.folder}>{existing.folder}</code>): the task runs in that folder. Nothing new is made.</>
      : <>A new folder on {device.name}: <code title={where(name)}>{where(name)}</code>. Each reply's files are saved there; a file you change there meanwhile is kept.</>)
    : choice === UPLOAD ? (!picked ? null : existing ? <>“{name}” is already on {device.name} (<code title={existing.folder}>{existing.folder}</code>): nothing is uploaded and nothing there is overwritten. The task runs in that folder.</>
      : big ? null : <>Uploads {picked.files.length.toLocaleString()} file{picked.files.length === 1 ? "" : "s"} ({mb(picked.bytes)}) to {device.name} as <code title={where(name)}>{where(name)}</code>. Each reply's files are saved there.{picked.skipped ? ` Left out: ${picked.skipped.toLocaleString()} file${picked.skipped === 1 ? "" : "s"} in node_modules, .git or .env.` : ""}</>)
    : chosen ? (chosen.inProjects || chosen.from === "projects"
      ? <>Runs on {device.name} in <code title={chosen.folder}>{chosen.folder}</code>. Each reply's files are saved into it; a file you change there meanwhile is kept.</>
      : <>Runs on {device.name} in <code title={chosen.folder}>{chosen.folder}</code>. The agent works on a copy; you review and apply its changes in VS Code there.</>)
    : null;

  return <div className="code-start">
    <input ref={folderInput} data-upload="folder" type="file" multiple hidden aria-hidden="true" tabIndex={-1} onChange={(e) => void pick(e.target.files)} />
    <input ref={filesInput} data-upload="files" type="file" multiple hidden aria-hidden="true" tabIndex={-1} onChange={(e) => void pick(e.target.files)} />
    <Composer value={message} onChange={setMessage} send={() => void start()} disabled={!device || Boolean(why) || Boolean(missing) || Boolean(busy) || !message.trim()}
      placeholder={choice === NEW || (choice === UPLOAD && !existing) ? "Describe what to build…" : "Describe a change, or ask to create or run a file…"}>
      <label className="model-chip device-chip" title={device?.blocked ?? "Where the task runs"}>
        <i className={device && !device.blocked ? "online-dot" : "offline-dot"} />
        <span className="sr-only">Runs on</span>
        <select aria-label="Runs on" value={device?.id ?? ""} disabled={!devices.length} onChange={(e) => onDevice(e.target.value)}>
          {!devices.length && <option value="">No computer</option>}
          {devices.map((d) => <option key={d.id} value={d.id}>{deviceLabel(d)}</option>)}
        </select>
      </label>
      <label className="model-chip folder-chip" title={chosen?.folder ?? (choice === NEW ? "A new folder in the computer's projects folder" : "Send a folder to the computer")}>
        <Icon name="folder" />
        <span className="sr-only">Folder</span>
        <select aria-label="Folder" value={choice} disabled={!device} onChange={(e) => { setFolderChoice(e.target.value); setError(null); }}>
          {device?.folders === null && <option value="" disabled>Loading folders…</option>}
          {folders.map((f) => <option key={f.folder} value={f.folder}>{f.name}{f.vscodeOpen ? " · open in VS Code" : ""}</option>)}
          <option value={NEW}>New folder…</option>
          <option value={UPLOAD}>Upload folder…</option>
        </select>
      </label>
      <AgentChip value={agent} onChange={setAgent} />
      <label className="model-chip" title="Model (from that computer's connections)">
        <span className="sr-only">Model</span>
        <select aria-label="Model" value={modelValue} onChange={(e) => setModelId(e.target.value)}>
          <option value="auto">Auto</option>
          {models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
        </select>
      </label>
    </Composer>
    {choice === NEW && device && <label className="code-name">
      <span>New folder on {device.name}</span>
      <input type="text" aria-label="New folder name" placeholder="my-app" maxLength={60} value={newName} onChange={(e) => setNewName(e.target.value)} />
    </label>}
    {choice === UPLOAD && device && <div className="upload-panel" role="group" aria-label="Upload a folder">
      <div className="upload-buttons">
        <button type="button" className="secondary" onClick={() => folderInput.current?.click()}><Icon name="folder" />Choose a folder</button>
        <button type="button" className="secondary" onClick={() => filesInput.current?.click()}><Icon name="upload" />Files or a .zip</button>
      </div>
      {picked && <label className="code-name">
        <span>Folder name on {device.name}</span>
        <input type="text" aria-label="Upload folder name" maxLength={60} value={uploadName} onChange={(e) => setUploadName(e.target.value)} />
      </label>}
      {!picked && <p className="muted">A folder from this device goes to {device.name}, into <code>{device.projectsDir ?? "its projects folder"}</code>. node_modules, .git and .env files are left out. Up to {mb(device.limits.bytes)} and {device.limits.files.toLocaleString()} files: open a bigger repository in VS Code on {device.name}, then pick it in the folder list.</p>}
    </div>}
    {dest && <p className="code-dest" aria-label="Destination">{dest}</p>}
    {why && <p className="notice" role="status">{why}</p>}
    {!why && missing && message.trim() && <p className="hint" role="status">{missing}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {busy && <p className="muted" role="status">{busy}</p>}
    <p className="muted agent-help">{AGENT_HELP[agent]}</p>
    <div className="suggestions">
      {onDemo && <button type="button" onClick={onDemo} title="Load the 2-minute demo on a sample project"><Icon name="play" />Try the demo</button>}
      {onLink && <button type="button" onClick={onLink}><Icon name="code" />Link a computer</button>}
    </div>
  </div>;
}
