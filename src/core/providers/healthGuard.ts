import { ProviderError, type CallOptions, type ModelProvider, type ModelRequest, type ModelResponse } from "../types";

// Milestone 15: wraps a run's provider to
//   1. stop a call that takes longer than `timeoutMs` (a "retryable" error, so the harness retries
//      it and, after its retries, pauses the run — where Auto failover may take over), and
//   2. report each call's health (success, or a retryable failure: 429 / 5xx / 529 / network /
//      timeout) for the circuit breaker. Auth, quota, refusal and bad-request errors are not
//      health failures and are passed through untouched.
// The timeout covers the WHOLE call: most adapters don't stream, so the first token can't be timed.

export interface HealthGuardOptions {
  timeoutMs: number;
  onSuccess?: () => void;
  onFailure?: (err: ProviderError) => void;
}

const TIMEOUT = Symbol("call-timeout");

export class HealthGuard implements ModelProvider {
  readonly provider: string;
  readonly modelId: string;
  countTokens?: ModelProvider["countTokens"];

  constructor(
    private readonly inner: ModelProvider,
    private readonly opts: HealthGuardOptions,
  ) {
    this.provider = inner.provider;
    this.modelId = inner.modelId;
    if (inner.countTokens) this.countTokens = (request, options) => inner.countTokens!(request, options);
  }

  async complete(request: ModelRequest, options?: CallOptions): Promise<ModelResponse> {
    const controller = new AbortController();
    const outer = options?.signal;
    const onAbort = () => controller.abort(outer?.reason);
    if (outer?.aborted) controller.abort(outer.reason);
    else outer?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => controller.abort(TIMEOUT), this.opts.timeoutMs);
    try {
      const response = await this.inner.complete(request, { ...options, signal: controller.signal });
      this.opts.onSuccess?.();
      return response;
    } catch (err) {
      if (controller.signal.reason === TIMEOUT && !outer?.aborted) {
        const e = new ProviderError(`${this.modelId} did not answer within ${Math.round(this.opts.timeoutMs / 1000)} s (call timeout).`, "retryable");
        this.opts.onFailure?.(e);
        throw e;
      }
      if (err instanceof ProviderError && err.kind === "retryable") this.opts.onFailure?.(err);
      throw err;
    } finally {
      clearTimeout(timer);
      outer?.removeEventListener("abort", onAbort);
    }
  }
}
