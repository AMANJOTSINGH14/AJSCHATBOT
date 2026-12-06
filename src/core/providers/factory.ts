import { accessTokenFor } from "../../connections/oauth";
import type { ConnectionRecord, ConnectionStore } from "../../connections/store";
import type { DisclosureGate, LiveProvider } from "../disclosure";
import { API_KEY_ENV, type ModelInfo } from "../models";
import { ProviderError, type CallOptions, type ModelProvider, type ModelRequest, type ModelResponse } from "../types";
import { AnthropicProvider } from "./anthropic";
import { GeminiProvider } from "./gemini";
import { OpenAIProvider } from "./openai";
import { OpenAICompatProvider } from "./openaiCompat";

// Builds the ONE provider a run uses, from the ONE connection the run is pinned to.
// Live adapters only ever get a fetch wrapped by the run's disclosure gate. There is
// no fallback: if the pinned connection can't be used, the run pauses.

export interface ProviderDeps {
  gate: DisclosureGate;
  /** Underlying transport per provider (tests inject fakes); defaults to global fetch. */
  fetchFor?: (provider: LiveProvider) => typeof fetch;
  /** Transport for token refresh (auth servers, not model providers). */
  authFetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  /** The run's pinned connection (Milestone 9). Absent: legacy runs use the environment key. */
  connection?: { record: ConnectionRecord; store: ConnectionStore };
}

export const GROQ_BASE_URL = "https://api.groq.com/openai/v1";

export function createProvider(model: ModelInfo, deps: ProviderDeps): ModelProvider {
  const provider = buildProvider(model, deps);
  // Signing out / removing a key takes effect at once, also for a reply that is already running.
  return deps.connection ? new ConnectionGuard(provider, deps.connection) : provider;
}

/**
 * Before every model call, checks that the run's connection still exists and is ready (the record
 * lives in SQLite, so a sign-out in the web app is seen by the worker immediately). If it was
 * removed, the call is refused with an "auth" error: the run pauses and can be resumed with another
 * connection. The removed credential is never sent again.
 */
class ConnectionGuard implements ModelProvider {
  readonly provider: string;
  readonly modelId: string;
  constructor(
    private readonly inner: ModelProvider,
    private readonly conn: { record: ConnectionRecord; store: ConnectionStore },
  ) {
    this.provider = inner.provider;
    this.modelId = inner.modelId;
    if (inner.countTokens) this.countTokens = (request, options) => (this.check(), inner.countTokens!(request, options));
  }
  countTokens?: ModelProvider["countTokens"];
  private check(): void {
    const now = this.conn.store.get(this.conn.record.id);
    if (!now) throw new ProviderError(`${this.conn.record.label} was removed (signed out / key removed), so it is no longer used. Connect again or choose another connection, then resume.`, "auth");
    if (now.status !== "ready") throw new ProviderError(`${now.label} is ${now.status}${now.statusDetail ? `: ${now.statusDetail}` : ""}. Reconnect it, then resume.`, "auth");
  }
  async complete(request: ModelRequest, options?: CallOptions): Promise<ModelResponse> {
    this.check();
    return this.inner.complete(request, options);
  }
}

function buildProvider(model: ModelInfo, deps: ProviderDeps): ModelProvider {
  deps.gate.assertProviderAllowed(model.provider);
  const env = deps.env ?? process.env;
  if (model.provider === "mock") {
    if (!model.createMock) throw new Error(`Mock model ${model.id} has no script.`);
    return model.createMock();
  }
  const inner = deps.fetchFor?.(model.provider) ?? globalThis.fetch;
  const fetchImpl = deps.gate.wrapFetch(model.provider, inner);
  const conn = deps.connection;
  if (conn && conn.record.provider !== model.provider) throw new ProviderError(`The run's connection is for ${conn.record.provider}, not ${model.provider}.`, "unavailable");
  if (conn && conn.record.status !== "ready") {
    throw new ProviderError(`${conn.record.label} is not ready (${conn.record.status}${conn.record.statusDetail ? `: ${conn.record.statusDetail}` : ""}). Reconnect it, then resume the run.`, "auth");
  }
  const method = conn?.record.method ?? "api_key";
  const apiKey = conn ? String(conn.store.secret(conn.record.id)?.apiKey ?? "") || undefined : env[API_KEY_ENV[model.provider]] || undefined;
  const token = () => accessTokenFor(conn!.store, conn!.store.get(conn!.record.id) ?? conn!.record, { fetch: deps.authFetch, env });

  switch (model.provider) {
    case "openai":
      return new OpenAIProvider({
        modelId: model.id,
        apiKey,
        fetch: fetchImpl,
        maxOutputTokens: model.maxOutputTokens,
        reasoning: model.capabilities.reasoning,
        ...(method === "chatgpt_plan" ? { plan: { getToken: token } } : {}),
      });
    case "anthropic":
      if (method === "claude_org_link") {
        // A fresh customer access token per call (they last at most an hour).
        return new PerCallProvider("anthropic", model.id, async () => new AnthropicProvider({ modelId: model.id, authToken: await token(), fetch: fetchImpl, maxOutputTokens: model.maxOutputTokens, effort: model.options.effort }));
      }
      return new AnthropicProvider({ modelId: model.id, apiKey, fetch: fetchImpl, maxOutputTokens: model.maxOutputTokens, effort: model.options.effort });
    case "gemini":
      return new GeminiProvider({
        modelId: model.id,
        fetch: fetchImpl,
        maxOutputTokens: model.maxOutputTokens,
        auth: method === "google_oauth" ? { kind: "oauth", getToken: token, projectId: conn!.record.projectId ?? "" } : { kind: "api_key", apiKey: apiKey ?? "" },
      });
    case "groq":
      return new OpenAICompatProvider({ provider: "groq", modelId: model.id, apiKey: apiKey ?? "", fetch: fetchImpl, maxOutputTokens: model.maxOutputTokens, baseURL: GROQ_BASE_URL });
  }
}

/** Builds the real adapter per call (for credentials that must be refreshed). */
class PerCallProvider implements ModelProvider {
  constructor(
    readonly provider: string,
    readonly modelId: string,
    private readonly make: () => Promise<ModelProvider>,
  ) {}
  async complete(request: ModelRequest, options?: CallOptions): Promise<ModelResponse> {
    return (await this.make()).complete(request, options);
  }
}
