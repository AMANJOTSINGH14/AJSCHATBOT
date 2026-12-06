import type { Db } from "../store/db";
import type { ModelInfo } from "../core/models";
import { estimateRequestTokens } from "../core/contextManager";
import { estimateTextTokens } from "../core/chatContext";
import { estimateCostUsd, ProviderError, type ModelProvider, type ModelRequest } from "../core/types";

export interface Limits { userDailyUsd: number; serviceUsd: number; callsPerMinute: number; parallel: number }

/** Local token estimates can be low for some providers: reserve this much more input than estimated. */
const INPUT_SAFETY = 1.25;

/**
 * The most a call can cost, sized from the ACTUAL request (estimated input × safety margin, capped
 * at the model's window) plus the model's maximum output. Micro-USD.
 */
export function worstCaseMicros(model: ModelInfo, request: ModelRequest): number {
  const input = Math.min(model.contextWindow, Math.ceil(estimateRequestTokens(request.messages, request.tools) * INPUT_SAFETY) + 64);
  return Math.ceil(input * model.pricing.inputPerMTok + model.maxOutputTokens * model.pricing.outputPerMTok);
}

/**
 * A failure the provider definitely did NOT bill: it rejected the request (HTTP 4xx: bad request,
 * auth, rate limit, too long…) or it was refused before anything was sent (sign-in / unavailable).
 * Network errors, timeouts, 5xx and cancellations mid-flight are unknown outcomes: kept reserved.
 */
export function clearlyNotBilled(err: unknown): boolean {
  if (!(err instanceof ProviderError)) return false;
  if (err.status !== undefined) return err.status >= 400 && err.status < 500;
  return err.kind === "auth" || err.kind === "unavailable";
}

/** One person's effective limits (the admin's settings for them, else the service defaults). */
export interface PersonLimits {
  dailyUsd: number;
  callsPerMinute: number;
  models: ReadonlySet<string>;
  /** The admin (operator): usage is recorded, but no per-person or service limit applies. */
  exempt?: boolean;
}

export function usageMeter(db: Db, limits: Limits, allowed: { has(id: string): boolean }, free: ReadonlySet<string> = new Set(), limitsFor?: (owner: string) => PersonLimits) {
  // Hosted mode has one worker supervisor. Monetary reservations are durable across restarts.
  const active = new Map<string, number>();
  const reserve = db.transaction((owner: string, model: ModelInfo, worst: number) => {
    const person: PersonLimits = limitsFor?.(owner) ?? { dailyUsd: limits.userDailyUsd, callsPerMinute: limits.callsPerMinute, models: allowed as ReadonlySet<string> };
    if (!allowed.has(model.id) || !person.models.has(model.id)) throw new ProviderError("This model is not enabled for your account.", "unavailable");
    const now = Date.now();
    const day = Math.floor(now / 86400000) * 86400000;
    const user = db.prepare("SELECT COALESCE(SUM(micros),0) AS spent FROM usage WHERE user_id=? AND started>=?")
      .get(owner, day) as { spent: number };
    const recent = db.prepare("SELECT COUNT(*) AS n FROM usage WHERE user_id=? AND started>?").get(owner, now - 60000) as { n: number };
    if (!person.exempt && (recent.n >= person.callsPerMinute || (active.get(owner) ?? 0) >= limits.parallel))
      throw new ProviderError("Your request limit has been reached. Please retry later.", "quota");
    const service = db.prepare("SELECT COALESCE(SUM(micros),0) AS spent FROM usage").get() as { spent: number };
    if (!person.exempt && worst > 0 && (user.spent + worst > person.dailyUsd * 1e6 || service.spent + worst > limits.serviceUsd * 1e6))
      throw new ProviderError("The hosted spending allowance cannot cover another call to this model.", "quota");
    return db.prepare("INSERT INTO usage(user_id,started,model,micros) VALUES(?,?,?,?)")
      .run(owner, now, model.id, worst).lastInsertRowid;
  });
  const settle = (reservation: number | bigint, micros: number) => db.prepare("UPDATE usage SET micros=? WHERE id=?").run(Math.max(0, Math.ceil(micros)), reservation);
  return (owner: string, model: ModelInfo, provider: ModelProvider): ModelProvider => ({
    provider: provider.provider, modelId: provider.modelId,
    async complete(request, options) {
      // Free models (operator's statement) still count toward the per-minute and parallel limits, at $0.
      const worst = free.has(model.id) ? 0 : worstCaseMicros(model, request);
      const reservation = reserve.immediate(owner, model, worst);
      active.set(owner, (active.get(owner) ?? 0) + 1);
      try {
        const result = await provider.complete(request, options);
        if (worst === 0) settle(reservation, 0);
        else if (result.usage.inputSource === "provider" || model.provider === "mock") settle(reservation, estimateCostUsd(result.usage, model.pricing) * 1e6);
        else {
          // Answered but without a token count: charge an estimate of what was really sent and received.
          const input = estimateRequestTokens(request.messages, request.tools);
          const output = result.usage.outputTokens || estimateTextTokens(result.text);
          settle(reservation, estimateCostUsd({ inputTokens: input, outputTokens: output }, model.pricing) * 1e6);
        }
        return result;
      } catch (err) {
        // Clearly rejected → nothing was billed: release. Unknown outcome → the reservation stays.
        if (clearlyNotBilled(err)) settle(reservation, 0);
        throw err;
      } finally {
        const remaining = active.get(owner)! - 1;
        if (remaining) active.set(owner, remaining);
        else active.delete(owner);
      }
    },
  });
}
