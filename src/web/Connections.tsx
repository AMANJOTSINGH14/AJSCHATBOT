import { useEffect, useState } from "react";
import { api, type RunRow } from "./App";

// Settings → Connections & billing (Milestone 9), and the "connect to continue" panel a
// paused run shows. Keys are sent once to the backend and never shown again; nothing here
// ever receives a secret back.

interface Billing {
  basis: "subscription" | "free" | "paid" | "unknown" | "local";
  checkedBy?: "handoff-lab" | "you";
  label: string;
}
interface Connection {
  id: string;
  provider: string;
  method: "api_key" | "chatgpt_plan" | "claude_org_link" | "google_oauth";
  label: string;
  status: string;
  statusDetail?: string;
  account?: string;
  projectId?: string;
  models?: string[];
  source: "settings" | "environment";
  accountTier: { tier: string; checkedBy?: string; detail?: string };
  billing?: Billing;
  billingModel?: string;
}
export interface ProviderView {
  id: string;
  name: string;
  keyEnv: string;
  keyUrl: string;
  keyLabel: string;
  account?: { method: string; label: string; billing: string; status: string; unavailableReason?: string };
  accountNote: string;
  docs: string;
  defaultId?: string;
  explicitDefault: boolean;
  connections: Connection[];
  models: Array<{ id: string; label: string; developer?: string; host?: string; freeTier?: { source: string; checked: string; note?: string }; pricing: { inputPerMTok: number; outputPerMTok: number } }>;
}
interface ConnectionsData {
  billing: { freeOnly: boolean; allowSubscription: boolean };
  providers: ProviderView[];
}

const BASIS_CLASS: Record<Billing["basis"], string> = { subscription: "warn", free: "ok", paid: "bad", unknown: "warn", local: "ok" };
const METHOD_LABEL: Record<Connection["method"], string> = {
  api_key: "API key",
  chatgpt_plan: "ChatGPT plan",
  claude_org_link: "Claude organization link",
  google_oauth: "Google sign-in",
};

/** Sign out of an account / remove a key. The wording says exactly what is (and isn't) undone. */
function disconnectText(p: ProviderView, c: Connection): { button: string; confirm: string } {
  const after = "Any reply using it stops before its next model call; it pauses and you can resume it with another connection.";
  if (c.status === "pending") return { button: "Cancel", confirm: `Cancel this ${p.name} connection that was never completed?` };
  if (c.method === "api_key") {
    return {
      button: "Remove key",
      confirm: `Remove this ${p.name} API key from AJS?

AJS deletes it from its encrypted store and never uses it again. ${after}

The key itself stays valid at ${p.name}: if it may have leaked, also delete it on ${p.keyUrl}.`,
    };
  }
  return {
    button: "Sign out",
    confirm: `Sign out of ${METHOD_LABEL[c.method]} (${c.account ?? c.label})?

AJS deletes its stored sign-in tokens and never uses this account again. ${after}

To also withdraw AJS's access on the ${p.name} side, remove it in your account's connected-apps settings.`,
  };
}

export function useConnections(): [ConnectionsData | null, () => Promise<void>] {
  const [data, setData] = useState<ConnectionsData | null>(null);
  const reload = async () => setData(await api<ConnectionsData>("/api/connections"));
  useEffect(() => {
    reload().catch(() => {});
    // Sign-ins finish in another tab; pick the result up when the user comes back.
    const onFocus = () => reload().catch(() => {});
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);
  return [data, reload];
}

export function SettingsView() {
  const [data, reload] = useConnections();
  const [error, setError] = useState<string | null>(null);
  if (!data) return <p className="muted">Loading…</p>;
  const setBilling = async (patch: Partial<ConnectionsData["billing"]>) => {
    setError(null);
    try {
      await api("/api/settings/billing", { method: "POST", body: JSON.stringify(patch) });
    } catch (e) {
      setError((e as Error).message);
    }
    await reload();
  };
  return (
    <>
      <div className="card">
        <h2>Billing preferences</h2>
        <label className="setting-toggle">
          <span><b>Free API usage only</b><small>Allow runs with verified free API usage.</small></span>
          <input type="checkbox" checked={data.billing.freeOnly} onChange={(e) => setBilling({ freeOnly: e.target.checked })} />
        </label>
        <label className="setting-toggle">
          <span><b>Include subscription usage</b><small>Allow your ChatGPT plan when free-only mode is on.</small></span>
          <input type="checkbox" checked={data.billing.allowSubscription} onChange={(e) => setBilling({ allowSubscription: e.target.checked })} />
        </label>
        {error && <p className="error">{error}</p>}
      </div>
      <h3>Providers</h3>
      <p className="muted provider-hint">Choose a provider to manage its connections and models.</p>
      {data.providers.map((p) => (
        <ProviderCard key={p.id} provider={p} onChanged={reload} />
      ))}
    </>
  );
}

function ProviderCard({ provider: p, onChanged, runId }: { provider: ProviderView; onChanged: () => Promise<void>; runId?: string }) {
  const [error, setError] = useState<string | null>(null);
  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    }
    await onChanged();
  };
  const ready = p.connections.filter((c) => c.status === "ready");
  return (
    <details className="card provider-card">
      <summary>
        {p.name} {ready.length ? <span className="pill ok">connected · {[...new Set(ready.map((c) => METHOD_LABEL[c.method]))].join(" + ")}</span> : <span className="pill">not connected</span>}
      </summary>
      {p.connections.length > 0 && (
        <table className="facts">
          <tbody>
            {p.connections.map((c) => (
              <tr key={c.id}>
                <th>
                  {c.label} <span className="pill">{METHOD_LABEL[c.method]}</span>
                  {c.id === p.defaultId && ready.length > 0 && <span className="pill ok">default</span>}
                  {c.account && <div className="muted">{c.account}</div>}
                  {c.projectId && <div className="muted">Quota and billing project: {c.projectId}</div>}
                </th>
                <td>
                  <div className={c.status === "ready" ? "good" : c.status === "pending" ? "warn" : "bad"}>
                    {c.status.replace("_", " ")}
                    {c.statusDetail ? `: ${c.statusDetail}` : ""}
                  </div>
                  {c.billing && (
                    <div className={BASIS_CLASS[c.billing.basis]}>
                      {c.billing.label}
                      {c.billingModel ? <span className="muted"> (for {c.billingModel})</span> : null}
                    </div>
                  )}
                  {c.method === "chatgpt_plan" && c.models?.length ? <div className="muted">Plan models: {c.models.join(", ")}</div> : null}
                  <div className="row-actions">
                    {c.status === "ready" && ready.length > 1 && c.id !== p.defaultId && (
                      <button className="link" onClick={() => act(() => api(`/api/connections/${c.id}/default`, { method: "POST" }))}>
                        Make default
                      </button>
                    )}
                    {(p.id === "gemini" || p.id === "groq") && c.method === "api_key" && c.status === "ready" && c.accountTier.checkedBy !== "handoff-lab" && (
                      <>
                        <button className="link" onClick={() => act(() => api(`/api/connections/${c.id}/tier`, { method: "POST", body: JSON.stringify({ tier: "free" }) }))}>
                          This account is on the free {p.id === "groq" ? "plan" : "tier"}
                        </button>
                        <button className="link" onClick={() => act(() => api(`/api/connections/${c.id}/tier`, { method: "POST", body: JSON.stringify({ tier: "paid" }) }))}>
                          It's on a paid {p.id === "groq" ? "plan" : "tier"}
                        </button>
                      </>
                    )}
                    {c.source === "settings" ? (
                      <button
                        className="secondary disconnect"
                        onClick={() => {
                          const t = disconnectText(p, c);
                          if (window.confirm(t.confirm)) act(() => api(`/api/connections/${c.id}`, { method: "DELETE" }));
                        }}
                      >
                        {disconnectText(p, c).button}
                      </button>
                    ) : (
                      <span className="muted">From the <code>.env</code> file: to remove it, delete the <code>{p.keyEnv}</code> line there and restart AJS.</span>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {ready.length > 1 && !p.explicitDefault && <p className="warn">You have more than one connection: choose a default (new runs use it; existing runs keep the one they started with).</p>}
      <ConnectOptions provider={p} runId={runId} onChanged={onChanged} />
      <details>
        <summary className="muted">Models ({p.models.length})</summary>
        <ul>
          {p.models.map((m) => (
            <li key={m.id}>
              <code>{m.id}</code>
              {m.developer && m.host ? ` · made by ${m.developer}, hosted by ${m.host}` : ""}
              {m.freeTier ? <span className="good"> · documented free tier (checked {m.freeTier.checked})</span> : <span className="muted"> · paid only</span>}
              <span className="muted"> · paid: ${m.pricing.inputPerMTok}/${m.pricing.outputPerMTok} per 1M tokens</span>
              {m.freeTier?.note && <div className="muted">{m.freeTier.note}</div>}
            </li>
          ))}
        </ul>
      </details>
      {error && <p className="error">{error}</p>}
    </details>
  );
}

/** The connect choices for one provider, in the order the connection rule gives them. */
export function ConnectOptions({ provider: p, runId, onChanged }: { provider: ProviderView; runId?: string; onChanged: () => Promise<void> }) {
  const [key, setKey] = useState("");
  const [google, setGoogle] = useState({ projectId: "", clientId: "", clientSecret: "" });
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const hasKey = p.connections.some((c) => c.method === "api_key" && c.status === "ready");

  const signIn = async () => {
    setError(null);
    try {
      const r = await api<{ url: string }>(`/api/connections/${p.id}/signin`, { method: "POST", body: JSON.stringify({ runId, ...(p.id === "gemini" ? { google } : {}) }) });
      window.open(r.url, "_blank", "noopener");
      setNote("Finish signing in in the new tab, then come back here. The connection is ready only after the provider confirms access.");
    } catch (e) {
      setError((e as Error).message);
    }
    await onChanged();
  };
  const saveKey = async () => {
    setError(null);
    try {
      await api(`/api/connections/${p.id}/key`, { method: "POST", body: JSON.stringify({ key }) });
      setKey("");
      setNote("Key saved in the backend's encrypted store.");
    } catch (e) {
      setError((e as Error).message);
    }
    await onChanged();
  };
  const openConsole = async () => {
    const r = await api<{ url: string }>(`/api/connections/${p.id}/console`, { method: "POST" });
    window.open(r.url, "_blank", "noopener");
    setNote("Create a key in the console, then paste it below. The connection stays pending until a key is saved.");
    await onChanged();
  };

  return (
    <div className="connect-options">
      {p.account && (
        <div className="connect-account">
          <h3>{p.account.label}</h3>
          <p className="muted">
            {p.account.billing} {p.account.status}
          </p>
          {p.account.unavailableReason ? (
            <p className="warn">Not available here: {p.account.unavailableReason}</p>
          ) : p.id === "gemini" ? (
            <>
              <p className="muted">
                Needs a Google Cloud project with the Generative Language API enabled and a <b>Desktop app</b> OAuth client (consent screen: External, add yourself as a test user). Steps:{" "}
                <a href="https://ai.google.dev/gemini-api/docs/oauth" target="_blank" rel="noreferrer">
                  Gemini API OAuth guide
                </a>
                .
              </p>
              <div className="limits">
                <label>
                  Project ID
                  <input value={google.projectId} onChange={(e) => setGoogle({ ...google, projectId: e.target.value })} placeholder="my-project-123" />
                </label>
                <label>
                  OAuth client ID
                  <input value={google.clientId} onChange={(e) => setGoogle({ ...google, clientId: e.target.value })} placeholder="….apps.googleusercontent.com" />
                </label>
                <label>
                  Client secret
                  <input type="password" value={google.clientSecret} onChange={(e) => setGoogle({ ...google, clientSecret: e.target.value })} />
                </label>
              </div>
              <button onClick={signIn} disabled={!google.projectId || !google.clientId || !google.clientSecret}>
                {p.account.label}
              </button>
            </>
          ) : (
            <button onClick={signIn}>{p.account.label}</button>
          )}
        </div>
      )}
      <p className="muted">{p.accountNote}</p>
      <div className="connect-key">
        <h3>{p.id === "groq" ? "API key" : p.keyLabel}</h3>
        {p.id === "groq" ? (
          <button className="secondary demo-button" onClick={openConsole}>
            {p.keyLabel}
          </button>
        ) : (
          <a href={p.keyUrl} target="_blank" rel="noreferrer">
            Create a key at {new URL(p.keyUrl).host}
          </a>
        )}
        <div className="key-row">
          <input type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder={`${p.keyEnv} value`} />
          <button onClick={saveKey} disabled={key.trim().length < 8}>
            {hasKey ? "Replace key" : "Save key"}
          </button>
        </div>
        <p className="muted">Adding a key never removes an account connection. If you have both, choose a default.</p>
      </div>
      {note && <p className="good">{note}</p>}
      {error && <p className="error">{error}</p>}
    </div>
  );
}

/**
 * A paused run that needs the user: not connected yet, sign-in expired, or quota/allowance
 * used up. Offers exactly the choices that keep the provider, model and billing in the
 * user's hands: reconnect, add a key, wait and retry, or an explicit switch.
 */
export function ConnectionPausedCard({ run, onResume, onRetry, children }: { run: RunRow & { pause_kind?: string | null; connection_id?: string | null }; onResume: (connectionId: string) => void; onRetry: () => void; children?: React.ReactNode }) {
  const [data, reload] = useConnections();
  const provider = data?.providers.find((p) => p.id === run.provider);
  const kind = run.pause_kind ?? "unavailable";
  const ready = provider?.connections.filter((c) => c.status === "ready") ?? [];
  const title: Record<string, string> = {
    needs_connection: `Waiting for you to connect ${provider?.name ?? run.provider}`,
    auth: `The connection needs you: reconnect ${provider?.name ?? run.provider}`,
    quota: "Paused: the quota or plan allowance ran out",
  };
  return (
    <div className="card approval">
      <h2>{title[kind] ?? "Paused: the pinned model can't continue right now"}</h2>
      <p>
        <code>{run.model_id}</code>: {run.paused_reason}
      </p>
      <p className="muted">
        Your task, the selected provider and model, and the run's checkpoint are kept. Nothing was sent to another provider, and nothing was retried on a paid connection. You choose what happens next.
      </p>
      {kind === "quota" && (
        <>
          <h3>Wait, then retry the same connection</h3>
          <button onClick={onRetry}>Retry with the same connection</button>
        </>
      )}
      {ready.length > 0 && (
        <>
          <h3>Continue with a ready connection</h3>
          {ready.map((c) => (
            <div key={c.id} className="resume-row">
              <button onClick={() => onResume(c.id)} disabled={kind === "quota" && c.id === run.connection_id}>
                Resume with {c.label}
              </button>{" "}
              {c.billing && <span className={BASIS_CLASS[c.billing.basis]}>{c.billing.label}</span>}
            </div>
          ))}
        </>
      )}
      {provider && (
        <>
          <h3>{ready.length ? "Or connect another way" : "Connect"}</h3>
          <ConnectOptions provider={provider} runId={run.id} onChanged={reload} />
        </>
      )}
      {children}
    </div>
  );
}
