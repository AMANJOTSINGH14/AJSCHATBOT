import { Component, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChatAnswer } from "../../src/web/ChatAnswer";
import type { AgentChoice, ViewAction, ViewState } from "../src/viewState";

// Milestone 22: the Agent picker (the web app's Code space has the same one).
const AGENT_HELP: Record<AgentChoice, string> = {
  auto: "Auto: Runback decides. Here commands run on your computer or in Docker, so that is one agent (two would ask you twice for the same commands).",
  direct: "One agent does the whole task.",
  team: "Team: a planner, a coder and a test writer in parallel, a reviewer, and at most one repair. More model calls; two agents may ask you about commands.",
};

// Milestone 17: the chat panel. It renders the state the extension host sends and posts actions back.
// It never talks to Runback itself (no token, no network: see the Content-Security-Policy).

type VsCodeApi = { postMessage(msg: unknown): void };
declare function acquireVsCodeApi(): VsCodeApi;
// The page's first (inline) script already acquired it: VS Code allows that only once per page.
const vscode: VsCodeApi = (window as unknown as { __runbackVscode?: VsCodeApi }).__runbackVscode ?? acquireVsCodeApi();
const send = (a: ViewAction) => vscode.postMessage(a);

/** A rendering error shows here (and in the Runback output channel) instead of a blank panel. */
export class PanelErrorBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  state = { error: null as string | null };
  static getDerivedStateFromError(err: Error) {
    return { error: err.message };
  }
  componentDidCatch(err: Error) {
    send({ type: "panelError", message: `${err.message}\n${err.stack ?? ""}` });
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="pad">
        <div className="err">The Runback panel hit an error: {this.state.error}</div>
        <button onClick={() => this.setState({ error: null })}>Try again</button>
      </div>
    );
  }
}

const CONTEXT_MARK = "\n\n---\nContext attached from the editor";
const ACTIVE = ["queued", "running", "awaiting_approval"];
/** Finished for good (a paused run still waits for you). */
const ENDED = ["succeeded", "failed", "checks_failed", "cancelled", "step_limit", "time_limit", "budget_exceeded"];

function seconds(fromIso: string | null | undefined, now: number): string {
  if (!fromIso) return "";
  const s = Math.max(0, Math.round((now - Date.parse(fromIso)) / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

export function App() {
  const [state, setState] = useState<ViewState | null>(null);
  const [draft, setDraft] = useState("");
  const [now, setNow] = useState(Date.now());
  const endRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onMsg = (e: MessageEvent) => {
      if (e.data?.type === "state") setState(e.data.state as ViewState);
    };
    window.addEventListener("message", onMsg);
    send({ type: "ready" });
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      window.removeEventListener("message", onMsg);
      clearInterval(t);
    };
  }, []);
  // A block body on purpose: an effect must return nothing or a cleanup function, and returning
  // scrollIntoView's result made React call a non-function on the next update (the blank panel).
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: "end" });
  }, [state?.chat?.turns.length, state?.live?.lines.length]);
  // Milestone 20: "Branch from here" puts that message in the box to edit.
  useEffect(() => {
    if (state?.prefill) setDraft(state.prefill.text);
  }, [state?.prefill?.seq]);

  if (!state) return <div className="pad muted">Loading…</div>;
  const s = state;
  if (s.connection.state !== "connected") return <Disconnected s={s} />;

  const running = Boolean(s.live && ACTIVE.includes(s.live.status));
  const submit = () => {
    if (!draft.trim()) return;
    send({ type: "send", message: draft });
    setDraft("");
  };

  return (
    <div className="app">
      <header className="bar">
        <select value={s.chat?.id ?? ""} onChange={(e) => (e.target.value ? send({ type: "openChat", id: e.target.value }) : send({ type: "newChat" }))}>
          <option value="">New chat</option>
          {s.chats.map((c) => (
            <option key={c.id} value={c.id}>
              {c.title.split(CONTEXT_MARK)[0].slice(0, 60)}
            </option>
          ))}
        </select>
        <button className="ghost" title="New chat" onClick={() => send({ type: "newChat" })}>
          +
        </button>
      </header>
      {s.folderInfo?.large && (
        <div className="warn">
          This folder has {s.folderInfo.files} project files (more than {s.folderInfo.largeAbove}). The first turn copies them all; later turns reuse the files you didn't change but still make the agent's own copy, so each turn takes several seconds to start.
        </div>
      )}

      <main className="transcript">
        {!s.chat && <p className="muted">Ask about {s.folder ? s.folder.split(/[\\/]/).pop() : "this folder"}. Runback works on a copy of your saved files; nothing changes in your folder until you press Apply.</p>}
        {s.chat?.background && (
          <div className="note">
            Started with background from another chat: {s.chat.background.covers} of “{s.chat.background.title.split(CONTEXT_MARK)[0].slice(0, 80)}” (~{s.chat.background.tokens} tokens).
          </div>
        )}
        {s.chat?.turns.map((t) => (
          <section key={t.id} className="turn">
            <div className="you">{t.checkOnly ? <em>Re-run checks on my saved files</em> : t.message.split(CONTEXT_MARK)[0]}</div>
            {t.snapshot && (t.snapshot.carried.length > 0 || t.snapshot.dropped.length > 0) && (
              <div className="note">
                {t.snapshot.carried.length > 0 && <div>Continued the agent's unapplied changes: {t.snapshot.carried.join(", ")}</div>}
                {t.snapshot.dropped.map((d) => (
                  <div key={d.path}>
                    Not continued: {d.path} ({d.reason})
                  </div>
                ))}
              </div>
            )}
            {t.final_text && (
              <div className="answer">
                <ChatAnswer text={t.final_text} />
              </div>
            )}
            {t.error && <div className="err">{t.error}</div>}
            {t.pausedReason && <div className="warn">{t.pausedReason}</div>}
            {s.options?.adopted && s.options.turnId === t.id && (
              <div className="note">Using {modelLabel(s, s.options.alternatives.find((a) => a.runId === s.options!.adopted)?.modelId)}'s version of this turn (see “This turn” below).</div>
            )}
            <div className="meta">
              {t.checkOnly ? "no model" : t.model_id} · {s.live?.runId === t.id ? s.live.status : t.status} · ${t.cost_usd.toFixed(4)}
              {t.snapshot ? ` · copied ${t.snapshot.files} files in ${(t.snapshot.ms / 1000).toFixed(1)} s` : ""}
            </div>
          </section>
        ))}
        {s.live && (running || s.live.status === "paused") && <Live s={s} now={now} />}
        <div ref={endRef} />
      </main>

      {s.changes && (s.changes.files.length > 0 || s.changes.dropped.length > 0) && <ChangesPanel s={s} />}
      {s.options?.turnId && <TurnOptionsPanel s={s} />}
      <TestedPanel s={s} />
      {s.lastApply && <ApplyResultPanel s={s} />}
      <LocksPanel s={s} />
      {s.chat && s.checkpoints.length > 0 && <TimelinePanel s={s} />}

      {s.notice && <div className="note">{s.notice}</div>}
      {s.error && <div className="err">{s.error}</div>}

      <footer className="composer">
        <div className="chips">
          {s.chips.map((c) => (
            <button key={c.id} className={`chip ${c.enabled ? "on" : ""}`} title={c.enabled ? "Attached: click to remove" : "Click to attach"} onClick={() => send({ type: "toggleChip", id: c.id })}>
              {c.label} · ~{c.tokens} tok {c.enabled ? "×" : "+"}
            </button>
          ))}
        </div>
        {!s.chat && s.branch && (
          <div className="note">
            New chat from message {s.branch.n} of “{s.branch.fromTitle.split(CONTEXT_MARK)[0].slice(0, 60)}”: it starts with {s.branch.n === 1 ? "no earlier conversation" : `the conversation before message ${s.branch.n} as background`}
            {s.branch.status === "preparing" ? " (being condensed by that chat's model…)" : s.branch.status === "failed" ? `. It couldn't be prepared: ${s.branch.error ?? "unknown error"}` : ""}. The original chat stays as it is.{" "}
            <button className="ghost small" onClick={() => send({ type: "cancelBranch" })}>
              Cancel
            </button>
          </div>
        )}
        <textarea
          value={draft}
          placeholder={s.chat ? "Reply…" : "Ask Runback to do something in this folder…"}
          onChange={(e) => {
            setDraft(e.target.value);
            send({ type: "draft", message: e.target.value });
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) submit();
          }}
        />
        <div className="row">
          <select value={s.modelId} onChange={(e) => send({ type: "setModel", modelId: e.target.value })}>
            <option value="auto">Auto</option>
            {s.models.map((m) => (
              <option key={m.id} value={m.id} disabled={!m.available}>
                {m.label}
                {m.available ? "" : " (not connected)"}
              </option>
            ))}
          </select>
          <select
            className="commands"
            value={s.commands}
            title={s.commands === "computer" ? "Commands run on this computer with your installed tools. You approve every command." : "Commands run in a Docker container for each reply (network on; the agent can install packages). You approve commands outside the safe list."}
            onChange={(e) => send({ type: "setCommands", commands: e.target.value as "computer" | "docker" })}
          >
            <option value="computer">Run: this computer</option>
            <option value="docker">Run: Docker{s.docker && !s.docker.available ? " (not running)" : ""}</option>
          </select>
          <select
            className={s.autoApprove ? "commands auto-on" : "commands"}
            value={s.autoApprove ? "auto" : "ask"}
            title={
              s.autoApprove
                ? "Auto: the agent runs every command and action without asking you, installs included. Stop still works."
                : "Ask: you approve each command (and anything else the agent asks about)."
            }
            onChange={(e) => send({ type: "setAutoApprove", autoApprove: e.target.value === "auto" })}
          >
            <option value="ask">Approve: Ask</option>
            <option value="auto">Approve: Auto</option>
          </select>
          <select
            className={s.orchestration === "team" ? "commands auto-on" : "commands"}
            aria-label="Agent"
            value={s.orchestration}
            title={AGENT_HELP[s.orchestration]}
            onChange={(e) => send({ type: "setAgent", orchestration: e.target.value as AgentChoice })}
          >
            <option value="auto">Agent: Auto</option>
            <option value="direct">Agent: One agent</option>
            <option value="team">Agent: Team</option>
          </select>
          {running ? (
            <button onClick={() => send({ type: "stop" })}>Stop</button>
          ) : null}
          <button className="primary" disabled={!draft.trim() || Boolean(s.busy)} onClick={submit} title="Ctrl+Enter">
            {s.busy ?? (running ? "Queue" : "Send")}
          </button>
        </div>
        {!s.chat && s.preview && (
          <div className="muted small">
            {s.preview.modelId}
            {s.preview.firstCallMaxCostUsd !== undefined ? ` · first call ≤ $${s.preview.firstCallMaxCostUsd.toFixed(4)}` : ""} — {s.preview.explanation}
          </div>
        )}
      </footer>
    </div>
  );
}

function Disconnected({ s }: { s: ViewState }) {
  return (
    <div className="pad">
      <h3>Runback</h3>
      <p>{s.connection.message}</p>
      <div className="row">
        {s.connection.state !== "not_found" && s.connection.state !== "starting" && <button className="primary" onClick={() => send({ type: "startEngine" })}>Start Runback</button>}
        <button onClick={() => send({ type: "locateEngine" })}>Where is Runback?</button>
        <button className="ghost" onClick={() => send({ type: "refresh" })}>Try again</button>
      </div>
      {s.connection.enginePath && <p className="muted small">Runback folder: {s.connection.enginePath}</p>}
      {s.notice && <div className="note">{s.notice}</div>}
    </div>
  );
}

function Live({ s, now }: { s: ViewState; now: number }) {
  const live = s.live!;
  return (
    <section className="live">
      <div className="meta">
        {live.checkOnly ? "Checking your saved files" : `Working with ${live.modelId}`} · {seconds(live.startedAt ?? live.createdAt, now)}
      </div>
      {live.lines.slice(-12).map((l) => (
        <div key={l.seq} className="line">
          {l.text}
        </div>
      ))}
      {live.waiting && (
        <div className="line wait">
          Waiting for {live.waiting.modelId}… {seconds(live.waiting.since, now)}
        </div>
      )}
      {live.text && (
        <div className="live-text" title="What the model is writing right now">
          {live.text}
        </div>
      )}
      {live.approvals.map((a) => (
        <div key={a.id} className="approval">
          <div>
            <strong>{a.tool === "run_command" ? "Run this command?" : "Allow this?"}</strong>
          </div>
          <code className="cmd">{a.summary}</code>
          {a.reason && <div className="muted small">{a.reason}</div>}
          <div className="row">
            <button className="primary" onClick={() => send({ type: "approval", id: a.id, decision: "approved" })}>
              Approve
            </button>
            <button onClick={() => send({ type: "approval", id: a.id, decision: "denied" })}>Deny</button>
          </div>
        </div>
      ))}
      {live.status === "queued" && !live.workerOffline && <div className="line wait">Queued…</div>}
      {(live.stuck || live.workerOffline) && (
        <div className="warn">
          {live.workerOffline ? "The Runback worker isn't running, so nothing can start." : "No heartbeat from the worker for over 10 seconds: it may have stopped."}
          <div className="row">
            <button onClick={() => send({ type: "stop" })}>Stop</button>
            <button onClick={() => send({ type: "retry" })}>Retry</button>
          </div>
        </div>
      )}
      {live.status === "paused" && (
        <div className="row">
          <button onClick={() => send({ type: "retry" })}>Retry</button>
          <button onClick={() => send({ type: "stop" })}>Stop</button>
        </div>
      )}
    </section>
  );
}

const STATE_LABEL: Record<string, string> = {
  ready: "ready",
  applied: "applied",
  conflict: "conflict",
  unsaved: "conflict (unsaved edits)",
  not_applicable: "not applied",
};

function ChangesPanel({ s }: { s: ViewState }) {
  const c = s.changes!;
  const pending = c.files.filter((f) => f.state !== "applied");
  const readyCount = c.files.filter((f) => f.state === "ready").length;
  return (
    <section className="panel">
      <div className="panel-head">
        <strong>Changes</strong>
        <span className="muted small">
          {c.files.length} file{c.files.length === 1 ? "" : "s"} · {readyCount} ready
        </span>
        <span className="spacer" />
        <button className="primary" disabled={!c.applyAllowed || readyCount === 0 || Boolean(s.busy)} onClick={() => send({ type: "applyAll" })}>
          Apply all
        </button>
        <button className="ghost" disabled={!c.applyAllowed || pending.length === 0} onClick={() => send({ type: "discard", paths: pending.map((f) => f.path) })}>
          Discard all
        </button>
      </div>
      {!c.applyAllowed && <div className="muted small">Apply is available when the reply has finished.</div>}
      {c.files.map((f) => (
        <div key={f.path} className={`file ${f.state}`}>
          <button className="link" title="Open the diff" onClick={() => send({ type: "openDiff", path: f.path })}>
            {f.path}
          </button>
          <span className="tag">{f.change}</span>
          {f.binary && <span className="tag">binary</span>}
          {f.carried && <span className="tag">from an earlier turn</span>}
          {f.locked && <span className="tag locked" title="Locked for the agent: unlock it to apply this change">🔒 locked</span>}
          <span className={`state ${f.state}`} title={f.reason ?? ""}>
            {STATE_LABEL[f.state]}
          </span>
          <span className="spacer" />
          {(f.state === "conflict" || f.state === "unsaved") && (
            <>
              <button className="ghost small" onClick={() => send({ type: "openDiff", path: f.path, which: "agent" })}>
                Agent's change
              </button>
              <button className="ghost small" onClick={() => send({ type: "openDiff", path: f.path, which: "yours" })}>
                Your change
              </button>
            </>
          )}
          {f.state === "ready" && (
            <button className="small" disabled={!c.applyAllowed} onClick={() => send({ type: "applyFile", path: f.path })}>
              Apply
            </button>
          )}
          {f.state === "ready" && f.change === "modified" && !f.binary && (
            <button className="ghost small" disabled={!c.applyAllowed} title="Choose which of this file's changes to apply" onClick={() => send({ type: "applyPart", path: f.path })}>
              Apply part…
            </button>
          )}
          {f.state === "not_applicable" && f.agentPath && (
            <button className="ghost small" onClick={() => send({ type: "openAgentCopy", path: f.path })}>
              Show agent's copy
            </button>
          )}
          {f.state !== "applied" && (
            <button className="ghost small" disabled={!c.applyAllowed} onClick={() => send({ type: "discard", paths: [f.path] })}>
              Discard
            </button>
          )}
          {f.reason && f.state !== "ready" && f.state !== "applied" && <div className="reason">{f.reason}</div>}
        </div>
      ))}
      {c.dropped.map((d) => (
        <div key={d.path} className="muted small">
          Not continued from the earlier turn: {d.path} ({d.reason})
        </div>
      ))}
    </section>
  );
}

// ---- Milestone 20: locks you can see, the checkpoint timeline ----

function LocksPanel({ s }: { s: ViewState }) {
  const locks = s.locks.list;
  const rules = s.chat?.rules ?? [];
  return (
    <section className="panel locks">
      <div className="panel-head">
        <strong>Locks</strong>
        <span className="muted small">the agent can't change these</span>
        <span className="spacer" />
        <button className="ghost small" onClick={() => send({ type: "lockPick" })}>
          Lock a file or folder…
        </button>
      </div>
      {!locks.length && !rules.length && <div className="muted small">Nothing is locked. Lock files here, or right-click them in the Explorer.</div>}
      {locks.map((l) => (
        <div key={l.path} className="lock-row">
          <span>🔒 {l.path}</span>
          <span className="muted small">every chat in this folder</span>
          <span className="spacer" />
          <button className="ghost small" onClick={() => send({ type: "unlock", path: l.path })}>
            Unlock
          </button>
        </div>
      ))}
      {s.locks.note && <div className="muted small">{s.locks.note}</div>}
      {rules.map((r) => (
        <div key={r.id} className="lock-row" title={r.notes.join(" ")}>
          {r.kind === "no_write" ? <span>🔒 {r.paths.join(", ")}</span> : <span>“{r.text}”</span>}
          <span className="muted small">{r.kind === "no_write" ? `this chat's rule ${r.id}: “${r.text}”` : "this chat's rule: shown to the model, not enforced"}</span>
        </div>
      ))}
    </section>
  );
}

function TimelinePanel({ s }: { s: ViewState }) {
  const list = s.checkpoints;
  const r = s.lastRewind;
  return (
    <details className="panel timeline" open>
      <summary>
        <strong>Timeline</strong>{" "}
        <span className="muted small">
          {list.length} checkpoint{list.length === 1 ? "" : "s"}: your saved files when each message started
        </span>
      </summary>
      {list.map((c) => (
        <div key={c.runId} className="version">
          <div className="row tight">
            <strong>{c.checkOnly ? `Before re-check (#${c.n})` : `Before message ${c.n}`}</strong>
            <span className="muted small">{c.at ? new Date(c.at).toLocaleString() : ""}</span>
          </div>
          <div className="muted small">
            {c.checkOnly ? "Re-run checks on my saved files" : `“${c.message.split(CONTEXT_MARK)[0].slice(0, 120)}”`} · {c.checkOnly ? "no model" : modelLabel(s, c.modelId)} · {c.status} · {usd(c.costUsd)}
            {c.tries ? ` · ${c.tries} other model${c.tries === 1 ? "" : "s"} tried it` : ""}
          </div>
          {c.available ? (
            <div className="row tight">
              <button className="ghost small" title="The files that differ between this checkpoint and your folder now" onClick={() => send({ type: "compareCheckpoint", runId: c.runId })}>
                Compare with now
              </button>
              <button className="ghost small" title="Put files back as they were here (you choose which; one Ctrl+Z undoes the text changes)" onClick={() => send({ type: "rewind", runId: c.runId })}>
                Rewind files…
              </button>
              {!c.checkOnly && (
                <button className="ghost small" title="A new chat that starts with the conversation before this message" onClick={() => send({ type: "branch", runId: c.runId })}>
                  Branch from here
                </button>
              )}
            </div>
          ) : (
            <div className="muted small">{c.reason}</div>
          )}
        </div>
      ))}
      {r && (r.restored.length > 0 || r.deleted.length > 0 || r.recreated.length > 0 || r.skipped.length > 0) && (
        <div className="note">
          {r.n ? `Rewound to before message ${r.n}: ` : "Rewound: "}
          {[r.restored.length && `put back ${r.restored.join(", ")}`, r.deleted.length && `deleted ${r.deleted.join(", ")}`, r.recreated.length && `recreated ${r.recreated.join(", ")}`].filter(Boolean).join("; ") || "nothing changed"}.
          {r.skipped.map((k) => (
            <div key={k.path}>
              Skipped {k.path}: {k.reason}
            </div>
          ))}
        </div>
      )}
    </details>
  );
}

// ---- Milestone 19: other models' tries of the turn, retry on a stronger model, second opinion ----

function modelLabel(s: ViewState, id: string | null | undefined): string {
  if (!id) return "another model";
  return s.models.find((m) => m.id === id)?.label ?? id;
}

const usd = (n: number | undefined) => (n === undefined ? "?" : n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);
const VERDICT: Record<string, string> = { verified: "checks passed", checks_failed: "checks failed" };
const verdictLabel = (v: string | null) => (v === null ? "not tested" : (VERDICT[v] ?? "checks incomplete"));

function TurnOptionsPanel({ s }: { s: ViewState }) {
  const o = s.options!;
  const usable = s.models.filter((m) => m.available);
  const [tryWith, setTryWith] = useState("");
  const [reviewer, setReviewer] = useState("");
  // Defaults: a connected model other than the turn's own.
  const other = usable.find((m) => m.id !== o.turn?.modelId)?.id ?? usable[0]?.id ?? "";
  const tryModel = usable.some((m) => m.id === tryWith) ? tryWith : other;
  const reviewModel = usable.some((m) => m.id === reviewer) ? reviewer : other;
  const versions = o.turn ? [{ ...o.turn, own: true }, ...o.alternatives.map((a) => ({ ...a, own: false }))] : [];
  const inUse = o.adopted ?? o.turnId;
  const failed = Boolean(o.turn && ["failed", "checks_failed"].includes(o.turn.status) && o.latestId === o.turnId);
  const opinions = o.reviews.filter((r) => r.reviewer);
  return (
    <section className="panel">
      <div className="panel-head">
        <strong>This turn</strong>
        <span className="muted small">other models, a stronger retry, a second opinion</span>
      </div>

      {versions.length > 1 && (
        <div className="versions">
          {versions.map((v) => {
            const done = ENDED.includes(v.status);
            return (
              <div key={v.runId} className={`version ${v.runId === inUse ? "in-use" : ""}`}>
                <div className="row tight">
                  <strong>{modelLabel(s, v.modelId)}</strong>
                  {v.own && <span className="tag">the turn</span>}
                  {v.runId === inUse && <span className="tag">in use</span>}
                  <span className="muted small">
                    {v.status} · {verdictLabel(v.verdict)} · {v.files === null ? "?" : v.files} file{v.files === 1 ? "" : "s"} · {usd(v.costUsd)}
                  </span>
                  <span className="spacer" />
                  {!v.own && done && (v.files ?? 0) > 0 && (
                    <button className="ghost small" onClick={() => send({ type: "showAltChanges", runId: v.runId })}>
                      Show changes
                    </button>
                  )}
                  {done && v.runId !== inUse && v.status !== "cancelled" && (
                    <button className="small" disabled={!o.idle || Boolean(s.busy)} onClick={() => send({ type: "adopt", runId: v.own ? null : v.runId })}>
                      {v.own ? "Switch back" : "Use this version"}
                    </button>
                  )}
                  {!v.own && !done && (
                    <button className="ghost small" title="Stop this try (the turn itself isn't affected)" onClick={() => send({ type: "stopTry", runId: v.runId })}>
                      Stop
                    </button>
                  )}
                </div>
                {!v.own && v.reply && <div className="muted small reply">{v.reply.slice(0, 300)}</div>}
                {v.error && <div className="err small">{v.error}</div>}
                {v.pausedReason && <div className="warn small">{v.pausedReason}</div>}
                {!v.own &&
                  v.approvals.map((a) => (
                    <div key={a.id} className="approval">
                      <div>
                        <strong>{a.tool === "run_command" ? "Run this command?" : "Allow this?"}</strong> <span className="muted small">({modelLabel(s, v.modelId)}'s try)</span>
                      </div>
                      <code className="cmd">{a.tool === "run_command" ? String(a.args.command ?? "") : `${a.tool} ${JSON.stringify(a.args).slice(0, 200)}`}</code>
                      {a.reason && <div className="muted small">{a.reason}</div>}
                      <div className="row">
                        <button className="primary" onClick={() => send({ type: "approval", id: a.id, decision: "approved", runId: v.runId })}>
                          Approve
                        </button>
                        <button onClick={() => send({ type: "approval", id: a.id, decision: "denied", runId: v.runId })}>Deny</button>
                      </div>
                    </div>
                  ))}
              </div>
            );
          })}
        </div>
      )}

      <div className="row">
        <select value={tryModel} disabled={usable.length === 0} onChange={(e) => setTryWith(e.target.value)} title="Run the same message on this model, from the files the turn started with">
          {usable.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
        <button disabled={Boolean(o.tryBlocked) || !tryModel || Boolean(s.busy)} title="Runs the same message from the turn's starting files. Your chat changes only if you choose “Use this version”." onClick={() => send({ type: "tryModel", modelId: tryModel })}>
          Try with this model
        </button>
      </div>
      {o.tryBlocked && <div className="muted small">{o.tryBlocked}</div>}

      {o.escalation.available ? (
        <div className="warn">
          {o.escalation.reason} Retry on {modelLabel(s, o.escalation.to)} ({o.escalation.toTier}): typically {usd(o.escalation.typicalCallUsd)} a call, the first call at most {usd(o.escalation.maxFirstCallUsd)}.
          <div className="row">
            <button className="primary" disabled={!(o.idle || o.escalation.trigger === "refused") || Boolean(s.busy)} onClick={() => send({ type: "escalate" })}>
              Retry on {modelLabel(s, o.escalation.to)}
            </button>
          </div>
        </div>
      ) : (
        failed && <div className="muted small">No stronger retry: {o.escalation.reason}</div>
      )}

      <div className="row">
        <select value={reviewModel} disabled={usable.length === 0} onChange={(e) => setReviewer(e.target.value)} title="Only this model's provider receives the changes, for this one review">
          {usable.map((m) => (
            <option key={m.id} value={m.id}>
              {m.label}
            </option>
          ))}
        </select>
        <button disabled={!o.idle || !o.reviewedRunId || !reviewModel || Boolean(s.busy)} title="Read-only: the model reviews the changes in use; nothing is changed" onClick={() => send({ type: "secondOpinion", reviewer: reviewModel })}>
          Second opinion
        </button>
      </div>
      {opinions.map((r) => (
        <div key={r.id} className="review">
          <strong>{modelLabel(s, r.reviewer)}</strong>:{" "}
          {r.status === "queued" || r.status === "running" ? (
            <span className="muted">reviewing…</span>
          ) : r.status === "failed" ? (
            <span className="err small">{r.error}</span>
          ) : (
            <>
              <span className={`verdict ${r.effective ?? r.verdict}`}>{(r.effective ?? r.verdict ?? "").toUpperCase()}</span>
              <span className="muted small"> · {usd(r.costUsd)}</span>
              {r.explanation && <div className="small">{r.explanation}</div>}
              {r.notes.map((n, i) => (
                <div key={i} className="muted small">
                  {n}
                </div>
              ))}
            </>
          )}
        </div>
      ))}
    </section>
  );
}

function TestedPanel({ s }: { s: ViewState }) {
  const t = s.tested;
  const hasChat = Boolean(s.chat);
  const summary = useMemo(() => {
    if (!t?.tested) return null;
    const whose = t.tested.kind === "agent" ? "the agent's version" : "your saved files";
    const v = t.tested.verdict;
    return v === "verified" ? `Checks passed on ${whose}` : v === "checks_failed" ? `Checks failed on ${whose}` : `Checks could not all run on ${whose}`;
  }, [t]);
  if (!hasChat || !t) return null;
  const running = Boolean(s.live && ACTIVE.includes(s.live.status));
  return (
    <section className="panel">
      <div className="panel-head">
        <strong>Tested</strong>
        <span className="spacer" />
        <button className="small" disabled={running} onClick={() => send({ type: "recheck" })}>
          Re-run checks on my files
        </button>
      </div>
      {!t.tested && <div className="muted">{running ? "Checks run when the reply finishes." : "Not tested: no checks ran for the latest work."}</div>}
      {t.tested && (
        <>
          <div className={t.tested.verdict === "verified" ? "ok" : t.tested.verdict === "checks_failed" ? "err" : "warn"}>{summary}</div>
          <ul className="checks">
            {t.tested.checks.map((c, i) => (
              <li key={i}>
                {c.status.toUpperCase()}: {c.label}
                {c.command ? ` (${c.command})` : ""}
              </li>
            ))}
          </ul>
          {t.comparison && (t.comparison.match ? (
            <div className="ok">Your saved files match what was tested.</div>
          ) : (
            <div className="warn">
              Your saved files differ from what was tested in {t.comparison.differ.length + t.comparison.onlyYours.length + t.comparison.onlyTested.length} file(s):
              {t.comparison.differ.length > 0 && <div>changed: {t.comparison.differ.join(", ")}</div>}
              {t.comparison.onlyTested.length > 0 && <div>tested but not in your folder: {t.comparison.onlyTested.join(", ")}</div>}
              {t.comparison.onlyYours.length > 0 && <div>only in your folder: {t.comparison.onlyYours.join(", ")}</div>}
            </div>
          ))}
        </>
      )}
      {t.unsaved.length > 0 && <div className="muted small">Not compared (unsaved edits; save to include them): {t.unsaved.join(", ")}</div>}
    </section>
  );
}

function ApplyResultPanel({ s }: { s: ViewState }) {
  const r = s.lastApply!;
  const done = [...r.applied, ...r.created, ...r.deleted];
  return (
    <section className="panel small">
      <strong>Last Apply</strong>
      {done.length > 0 && <div className="ok">Applied: {done.join(", ")}</div>}
      {r.already.length > 0 && <div className="muted">Already applied: {r.already.join(", ")}</div>}
      {r.conflicts.map((c) => (
        <div key={c.path} className="warn">
          Left untouched: {c.path} ({c.reason})
        </div>
      ))}
      {r.notApplied.map((c) => (
        <div key={c.path} className="muted">
          Not applied: {c.path} ({c.reason})
        </div>
      ))}
      {r.failed.map((c) => (
        <div key={c.path} className="err">
          Failed: {c.path} ({c.reason})
        </div>
      ))}
    </section>
  );
}
