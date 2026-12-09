import { Component, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChatAnswer } from "../../src/web/ChatAnswer";
import type { ViewAction, ViewState } from "../src/viewState";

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
          This folder has {s.folderInfo.files} project files (more than {s.folderInfo.largeAbove}). Each turn copies them all, so turns start slowly until faster sync arrives (Milestone 18).
        </div>
      )}

      <main className="transcript">
        {!s.chat && <p className="muted">Ask about {s.folder ? s.folder.split(/[\\/]/).pop() : "this folder"}. Runback works on a copy of your saved files; nothing changes in your folder until you press Apply.</p>}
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
      <TestedPanel s={s} />
      {s.lastApply && <ApplyResultPanel s={s} />}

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
        {s.connection.state !== "not_found" && <button className="primary" onClick={() => send({ type: "startEngine" })}>Start Runback</button>}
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
