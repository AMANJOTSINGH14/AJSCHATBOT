// Disclosure policy: decides what may be SENT to which provider, and records
// every transmission. It is enforced at the HTTP transport (the `fetch` handed
// to each provider SDK), so it also covers token counting, summaries and
// retries — anything the SDK sends goes through check() first.

export type LiveProvider = "openai" | "anthropic" | "gemini" | "groq";
export const LIVE_PROVIDERS: LiveProvider[] = ["openai", "anthropic", "gemini", "groq"];

/** Per-run data-sharing policy chosen by the user. Mock models are local and always allowed. */
export interface DataPolicy {
  allowedProviders: LiveProvider[];
}

export class DisclosureError extends Error {}

export interface Transmission {
  provider: string;
  modelId: string;
  method: string;
  url: string;
  bytes: number;
  /** "completion" | "token_count" | "other" — derived from the URL path. */
  kind: string;
}

export interface GateOptions {
  /** The run's selected provider + model. Nothing else may receive data. */
  provider: string;
  modelId: string;
  policy: DataPolicy;
  /** Secret values that must never appear in an outgoing body (e.g. API keys). */
  secrets?: string[];
  onTransmit?: (t: Transmission) => void;
  onBlocked?: (reason: string, t: Omit<Transmission, "kind"> & { kind?: string }) => void;
}

export class DisclosureGate {
  constructor(private readonly opts: GateOptions) {}

  get provider(): string {
    return this.opts.provider;
  }

  /** Throws DisclosureError if this provider may not receive anything for this run. */
  assertProviderAllowed(provider: string): void {
    if (provider !== this.opts.provider) {
      throw new DisclosureError(`Blocked: this run is pinned to ${this.opts.provider}; ${provider} may not receive its data.`);
    }
    if (provider !== "mock" && !this.opts.policy.allowedProviders.includes(provider as LiveProvider)) {
      throw new DisclosureError(`Blocked: the run's data-sharing policy does not allow sending data to ${provider}.`);
    }
  }

  /** Check one outgoing request body. */
  check(provider: string, url: string, method: string, body: string): Transmission {
    const t = { provider, modelId: this.opts.modelId, method, url: redactUrl(url), bytes: Buffer.byteLength(body), kind: kindOf(url) };
    try {
      this.assertProviderAllowed(provider);
      for (const secret of this.opts.secrets ?? []) {
        if (secret && body.includes(secret)) throw new DisclosureError("Blocked: the request body contains a credential value.");
      }
    } catch (err) {
      this.opts.onBlocked?.((err as Error).message, t);
      throw err;
    }
    this.opts.onTransmit?.(t);
    return t;
  }

  /** Wrap a fetch implementation so every request is checked before it leaves the process. */
  wrapFetch(provider: string, inner: typeof fetch): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = typeof init?.body === "string" ? init.body : init?.body == null ? "" : String(init.body);
      this.check(provider, url, init?.method ?? "GET", body);
      return inner(input, init);
    }) as typeof fetch;
  }
}

function kindOf(url: string): string {
  if (/count_tokens|input_tokens/.test(url)) return "token_count";
  if (/\/messages|\/responses/.test(url)) return "completion";
  return "other";
}

function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return "(unparseable url)";
  }
}

/** Find a DisclosureError anywhere in an SDK error's cause chain (SDKs wrap fetch errors). */
export function findDisclosureError(err: unknown): DisclosureError | undefined {
  let cur: unknown = err;
  for (let i = 0; i < 5 && cur; i++) {
    if (cur instanceof DisclosureError) return cur;
    cur = (cur as { cause?: unknown }).cause;
  }
  return undefined;
}
