// Milestone 16: memory across chats. Settings → Memory, and the small note under each reply.
import { useEffect, useState } from "react";
import { api } from "./App";

interface Category { id: string; label: string; always: boolean }
interface Entry {
  id: number;
  scope: string;
  category: string;
  text: string;
  status: "active" | "history";
  origin: "explicit" | "auto" | "manual";
  sensitive: number;
  source_chat: string | null;
  note: string | null;
  updated_at: string;
}
interface MemoryView {
  available: boolean;
  disabledReason: string | null;
  prefs: { enabled: boolean; autoSave: boolean; search: boolean };
  categories: Category[];
  caps: { alwaysTokens: number; snapshotTokens: number; lateTokens: number; entryChars: number };
  extractorModels: string[];
  entries: Entry[];
  projects: string[];
}

export interface PastChatHit { rootId: string; runId: string; title: string; date: string; snippet: string }
export interface SavedChange { changeId: number; op: "ADD" | "UPDATE" | "DELETE" | "FORGET"; category: string; text: string; previous?: string; origin: "explicit" | "auto"; scope: string; undone?: boolean }
export interface TurnMemory {
  off?: string;
  incognito?: boolean;
  used?: string[];
  frozen?: { categories: string[]; version: number; refreshed?: boolean };
  late?: string[];
  history?: number;
  searches?: { query: string; trigger: "recall" | "tool"; hits: PastChatHit[] }[];
  saved?: SavedChange[];
  extract?: { state: "pending" | "done" | "skipped"; reason?: string; modelId?: string; costUsd?: number };
}

export const parseTurnMemory = (json: string | null | undefined): TurnMemory | null => {
  if (!json) return null;
  try { return JSON.parse(json) as TurnMemory; } catch { return null; }
};
/** Still waiting for this turn's memory step (the reply is done; the extractor runs after it). */
export const memoryPending = (m: TurnMemory | null) => m?.extract?.state === "pending";

const LABELS: Record<string, string> = {
  about: "About you", style: "Response style", coding: "Coding", work: "Work & goals", learning: "Learning",
  interests: "Interests & hobbies", food: "Food & lifestyle", tools: "Tools & setup", other: "Other", project: "Project memory",
};
const label = (c: string) => LABELS[c] ?? c;
const projectName = (scope: string) => scope.replace(/^project:/, "").replace(/^(path|fixture|empty):/, "");

export function MemorySettings() {
  const [view, setView] = useState<MemoryView | null>(null);
  const [error, setError] = useState("");
  const [adding, setAdding] = useState({ text: "", category: "other", scope: "user" });
  const [editing, setEditing] = useState<{ id: number; text: string } | null>(null);
  const load = async () => {
    try { setView(await api<MemoryView>("/api/memory")); } catch (e) { setError((e as Error).message); }
  };
  useEffect(() => void load(), []);
  const act = async (fn: () => Promise<unknown>) => {
    setError("");
    try { await fn(); await load(); } catch (e) { setError((e as Error).message); }
  };
  if (!view) return <p className="muted">{error || "Loading…"}</p>;
  if (!view.available) return <div className="memory-settings"><h3>Memory</h3><p className="muted">{view.disabledReason ?? "Memory is turned off on this server."}</p></div>;
  const p = view.prefs;
  const savePref = (patch: Record<string, boolean>) => act(() => api("/api/settings/memory", { method: "POST", body: JSON.stringify(patch) }));
  const active = view.entries.filter((e) => e.status === "active");
  const history = view.entries.filter((e) => e.status === "history");
  const userCats = view.categories.filter((c) => c.id !== "project");
  const projects = [...new Set([...view.projects, ...active.filter((e) => e.scope !== "user").map((e) => e.scope)])];
  const row = (e: Entry) => <li key={e.id} className="memory-entry">
    {editing?.id === e.id
      ? <form onSubmit={(ev) => { ev.preventDefault(); void act(() => api(`/api/memory/entries/${e.id}`, { method: "POST", body: JSON.stringify({ text: editing.text }) })).then(() => setEditing(null)); }}>
          <input type="text" aria-label="Edit memory entry" value={editing.text} maxLength={view.caps.entryChars} onChange={(ev) => setEditing({ id: e.id, text: ev.target.value })} autoFocus />
          <button type="submit" className="link">Save</button><button type="button" className="link" onClick={() => setEditing(null)}>Cancel</button>
        </form>
      : <>
          <span className="memory-text">{e.text}</span>
          <span className="memory-meta">
            {e.origin === "auto" ? "learned" : e.origin === "explicit" ? "you asked" : "added by you"}
            {e.sensitive ? " · sensitive" : ""}
            {e.source_chat && <> · <a href={`#${e.source_chat}`}>from chat</a></>}
          </span>
          <button type="button" className="link" onClick={() => setEditing({ id: e.id, text: e.text })}>Edit</button>
          <button type="button" className="link" aria-label={`Delete: ${e.text}`} onClick={() => act(() => api(`/api/memory/entries/${e.id}`, { method: "DELETE" }))}>Delete</button>
        </>}
  </li>;
  return <div className="memory-settings">
    <h3>Memory</h3>
    <p className="muted">
      AJS remembers short facts about you across chats, stored only on this computer (in its database, one line each). <b>Response style</b> and <b>About you</b> go with every chat (about {view.caps.alwaysTokens} tokens);
      other categories only when a chat is about them. A chat keeps the memory it started with, so the provider's prompt cache keeps working; it changes only when you say “remember …” / “forget …” or edit here.
    </p>
    <fieldset>
      <legend>Switches</legend>
      <label className="inline"><input type="checkbox" checked={p.enabled} onChange={(e) => savePref({ enabled: e.target.checked })} /> <b>Use memory</b></label>
      <small className="muted toggle-hint">Off pauses everything: nothing is used, saved or searched. Saved entries are kept.</small>
      <label className="inline"><input type="checkbox" checked={p.autoSave} disabled={!p.enabled} onChange={(e) => savePref({ autoSave: e.target.checked })} /> <b>Learn automatically from my messages</b></label>
      <small className="muted toggle-hint">After a reply, only when your message says something about you (a local check first), one short call to the first of {view.extractorModels.join(", ")} this chat may use; its cost is added to that reply. It only sees your message (code removed) and your saved entries. Off: AJS saves only what you ask it to remember.</small>
      <label className="inline"><input type="checkbox" checked={p.search} disabled={!p.enabled} onChange={(e) => savePref({ search: e.target.checked })} /> <b>Search past chats when I refer to them</b></label>
      <small className="muted toggle-hint">Keyword search on this computer (no model call), only when you ask about an earlier chat or the model asks for it. Never incognito chats; a project chat searches only that project's chats.</small>
    </fieldset>
    <p className="muted">Never saved: passwords, API keys or other secrets. Health, religion, politics, money and similar topics are saved only when you ask (“remember that …”). An incognito chat uses and saves nothing.</p>
    {error && <p className="error" role="alert">{error}</p>}

    <form className="memory-add" onSubmit={(ev) => { ev.preventDefault(); void act(() => api("/api/memory/entries", { method: "POST", body: JSON.stringify(adding) })).then(() => setAdding({ ...adding, text: "" })); }}>
      <input type="text" aria-label="New memory entry" placeholder="Add something AJS should remember…" maxLength={view.caps.entryChars} value={adding.text} onChange={(e) => setAdding({ ...adding, text: e.target.value })} />
      <select aria-label="Where it belongs" value={adding.scope === "user" ? adding.category : adding.scope} onChange={(e) => setAdding(e.target.value.startsWith("project:") ? { ...adding, scope: e.target.value, category: "project" } : { ...adding, scope: "user", category: e.target.value })}>
        {userCats.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
        {projects.map((s) => <option key={s} value={s}>Project: {projectName(s)}</option>)}
      </select>
      <button type="submit" className="secondary" disabled={!adding.text.trim()}>Add</button>
    </form>

    {active.length === 0 && <p className="muted">Nothing saved yet. Tell AJS “remember that …” in any chat, or add an entry above.</p>}
    {userCats.map((c) => {
      const list = active.filter((e) => e.scope === "user" && e.category === c.id);
      return list.length ? <section key={c.id} className="memory-cat"><h4>{c.label}{c.always && <span className="pill">every chat</span>}</h4><ul>{list.map(row)}</ul></section> : null;
    })}
    {projects.map((s) => {
      const list = active.filter((e) => e.scope === s);
      return list.length ? <section key={s} className="memory-cat"><h4>Project memory: {projectName(s)}<span className="pill">that project's chats</span></h4><ul>{list.map(row)}</ul></section> : null;
    })}

    {history.length > 0 && <details className="memory-history">
      <summary>History ({history.length}): entries replaced by newer ones</summary>
      <ul>{history.map((e) => <li key={e.id} className="memory-entry"><span className="memory-text">{e.text}</span><span className="memory-meta">{label(e.category)}{e.note ? ` · ${e.note}` : ""}</span>
        <button type="button" className="link" onClick={() => act(() => api(`/api/memory/entries/${e.id}`, { method: "DELETE" }))}>Delete</button></li>)}</ul>
    </details>}

    <p><button type="button" className="danger" disabled={!view.entries.length} onClick={() => { if (window.confirm("Delete every memory entry and its history? Your chats are kept.")) void act(() => api("/api/memory/reset", { method: "POST", body: JSON.stringify({ confirm: true }) })); }}>Reset memory</button></p>
  </div>;
}

/** Under a reply: what memory did for this turn. Nothing at all when memory played no part. */
export function MemoryNote({ memory, onChanged }: { memory: TurnMemory | null; onChanged: () => void }) {
  const [error, setError] = useState("");
  if (!memory) return null;
  if (memory.incognito) return <div className="memory-note muted">Incognito: memory not used or saved</div>;
  const used = memory.used ?? [];
  const saved = memory.saved ?? [];
  const searches = (memory.searches ?? []).filter((s) => s);
  if (!used.length && !saved.length && !searches.length && memory.extract?.state !== "pending") return null;
  const undo = async (id: number) => {
    setError("");
    try { await api(`/api/memory/changes/${id}/undo`, { method: "POST" }); onChanged(); } catch (e) { setError((e as Error).message); }
  };
  const verb = (s: SavedChange) => s.op === "ADD" ? "Saved" : s.op === "UPDATE" ? "Updated" : "Forgot";
  return <div className="memory-note">
    {used.length > 0 && <span title="Saved memory sent with this message">Used memory: {used.map(label).join(", ")}{memory.history ? ` + ${memory.history} earlier ${memory.history === 1 ? "note" : "notes"}` : ""}</span>}
    {saved.map((s) => <span key={s.changeId} className={s.undone ? "undone" : ""}>
      {verb(s)}{s.scope !== "user" ? " (project)" : ""}: “{s.text}”{s.previous && s.op === "UPDATE" ? <small className="muted"> (was “{s.previous}”)</small> : null}
      {s.undone ? <small className="muted"> · undone</small> : <button type="button" className="link" onClick={() => undo(s.changeId)}>Undo</button>}
    </span>)}
    {searches.map((s, i) => <details key={i} className="memory-search">
      <summary>Searched past chats: {s.hits.length} {s.hits.length === 1 ? "match" : "matches"} <small className="muted">“{s.query}”</small></summary>
      {s.hits.length ? <ul>{s.hits.map((h) => <li key={h.runId}><a href={`#${h.runId}`}>{h.title}</a> <small className="muted">{h.date.slice(0, 10)}</small><div className="muted">{h.snippet}</div></li>)}</ul> : <p className="muted">No earlier chat matched.</p>}
    </details>)}
    {memory.extract?.state === "pending" && <span className="muted">Checking for anything to remember…</span>}
    {error && <span className="error">{error}</span>}
  </div>;
}

export function IncognitoToggle({ on, onChange }: { on: boolean; onChange: (v: boolean) => void }) {
  return <label className={`review-toggle ${on ? "on" : ""}`} title="An incognito chat doesn't use your memory, saves nothing to it, and never shows up in past-chat search.">
    <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} /> Incognito
  </label>;
}
