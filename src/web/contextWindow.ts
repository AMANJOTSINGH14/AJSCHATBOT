// "Context window" row of Run details: how big the LAST reply-producing request was, how much
// more it could have held, and the budget used. Computed only from the run's stored events
// (model_request / model_response), so opening Run details never calls a provider.

export interface EventLike {
  seq: number;
  type: string;
  payload: Record<string, unknown>;
}

export type InputCountSource =
  /** The provider's own count for this request. */
  | "provider"
  /** A scripted mock's local estimate (mocks never have real counts). */
  | "mock_estimate"
  /** The request is still in flight: Runback's local estimate. */
  | "in_flight_estimate"
  /** The request got no answer (failed or interrupted): Runback's local estimate. */
  | "no_response_estimate"
  /** The provider answered but sent no count: Runback's local estimate. */
  | "provider_missing_estimate"
  /** Nothing recorded (older run). */
  | "unavailable";

export interface ContextWindowView {
  kind: "request";
  modelId: string | null;
  role: string | null;
  requestId: string | null;
  step: number | null;
  attempt: number | null;
  session: number | null;
  status: "in_flight" | "answered" | "no_response";
  /** Input tokens of that single request (null = unavailable). */
  inputUsed: number | null;
  source: InputCountSource;
  /** Runback's local estimate made just before sending (null on very old runs). */
  estimate: number | null;
  /** Effective input limit: window minus the reply reserve, or the run's custom budget. */
  inputLimit: number | null;
  remaining: number | null;
  contextWindow: number | null;
  outputReserve: number | null;
  customBudget: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  cachedTokens: number | null;
  /** Background chat-summary calls in this run (not part of this request). */
  summaryCalls: number;
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** The reply-producing requests are model_request events (summary calls are chat_summary_call events). */
export function contextWindowView(events: EventLike[], opts: { active: boolean; provider: string }): ContextWindowView | { kind: "none" } {
  const requests = events.filter((e) => e.type === "model_request" && (e.payload.purpose === undefined || e.payload.purpose === "reply"));
  if (!requests.length) return { kind: "none" };
  const req = requests.reduce((a, b) => (b.seq > a.seq ? b : a));
  const p = req.payload;
  const role = typeof p.role === "string" ? p.role : null;
  // The answer to THIS request: the next model_response from the same role, matched by request id when recorded.
  const response = events
    .filter((e) => e.type === "model_response" && e.seq > req.seq && (typeof e.payload.role === "string" ? e.payload.role : null) === role)
    .sort((a, b) => a.seq - b.seq)
    .find((e) => (typeof p.requestId === "string" && typeof e.payload.requestId === "string" ? e.payload.requestId === p.requestId : num(e.payload.step) === num(p.step)));
  const estimate = num(p.estimatedTokens);
  const usage = (response?.payload.usage ?? null) as Record<string, unknown> | null;

  let inputUsed: number | null;
  let source: InputCountSource;
  let status: ContextWindowView["status"];
  if (!response) {
    status = opts.active ? "in_flight" : "no_response";
    inputUsed = estimate;
    source = estimate === null ? "unavailable" : opts.active ? "in_flight_estimate" : "no_response_estimate";
  } else {
    status = "answered";
    const reported = num(usage?.inputTokens);
    const declared = usage?.inputSource;
    if (declared === "missing" || reported === null) {
      inputUsed = estimate;
      source = estimate === null ? "unavailable" : "provider_missing_estimate";
    } else if (declared === "estimate" || (declared === undefined && opts.provider === "mock")) {
      inputUsed = reported;
      source = "mock_estimate";
    } else if (declared === "provider" || reported > 0) {
      inputUsed = reported; // a real zero stays zero when the provider said so
      source = "provider";
    } else {
      // Older record with 0 and no source: can't tell a real zero from a missing count.
      inputUsed = estimate;
      source = estimate === null ? "unavailable" : "provider_missing_estimate";
    }
  }
  const inputLimit = num(p.inputLimit);
  return {
    kind: "request",
    modelId: typeof p.modelId === "string" ? p.modelId : null,
    role,
    requestId: typeof p.requestId === "string" ? p.requestId : null,
    step: num(p.step),
    attempt: num(p.attempt),
    session: num(p.session),
    status,
    inputUsed,
    source,
    estimate,
    inputLimit,
    remaining: inputLimit !== null && inputUsed !== null ? Math.max(0, inputLimit - inputUsed) : null,
    contextWindow: num(p.contextWindow),
    outputReserve: num(p.outputReserve),
    customBudget: num(p.customBudget),
    cacheReadTokens: num(usage?.cacheReadTokens),
    cacheWriteTokens: num(usage?.cacheWriteTokens),
    cachedTokens: num(usage?.cachedTokens),
    summaryCalls: events.filter((e) => e.type === "chat_summary_call" && e.payload.phase !== "start").length,
  };
}

export const SOURCE_LABEL: Record<InputCountSource, string> = {
  provider: "reported by the provider",
  mock_estimate: "estimated (scripted mock)",
  in_flight_estimate: "estimated — request in flight",
  no_response_estimate: "estimated — this request got no answer",
  provider_missing_estimate: "estimated — the provider sent no count",
  unavailable: "Unavailable",
};
