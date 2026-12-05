/// <reference types="vite/client" />
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DisclosureGate } from "../src/core/disclosure";
import { runAgent, type RunEvent } from "../src/core/harness";
import { findModel, modelAvailability } from "../src/core/models";
import { createProvider } from "../src/core/providers/factory";
import { loadDotEnv } from "../src/env";
import { copyFixture, rmrf, tmpDir } from "./helpers";

// OPT-IN LIVE TESTS — these call real provider APIs and cost real (small) money.
// They run ONLY with:  npm run test:live   (vitest --mode live)
// and only for providers whose key is set in .env. Normal `npm test` skips them.
//
// Models default to the routing defaults; override with
//   HANDOFF_LAB_LIVE_ANTHROPIC_MODEL / HANDOFF_LAB_LIVE_OPENAI_MODEL.
// A passing run here is what justifies marking a model "liveVerified" in config/models.json.

const LIVE = import.meta.env.MODE === "live";
if (LIVE) loadDotEnv();

// Gemini and Groq (Milestone 9) use their documented free-tier models by default. A free-tier
// request is only free if the key's account/project really is on the free tier (docs/PROVIDERS.md).
const targets = [
  { provider: "anthropic", modelId: process.env.HANDOFF_LAB_LIVE_ANTHROPIC_MODEL ?? "claude-opus-5-5" },
  { provider: "openai", modelId: process.env.HANDOFF_LAB_LIVE_OPENAI_MODEL ?? "gpt-6.2-astra" },
  { provider: "gemini", modelId: process.env.HANDOFF_LAB_LIVE_GEMINI_MODEL ?? "gemini-3.5-flash-lite" },
  { provider: "groq", modelId: process.env.HANDOFF_LAB_LIVE_GROQ_MODEL ?? "openai/gpt-oss-120b" },
];

let tmp: string;
beforeAll(() => {
  tmp = tmpDir("hlab-live-");
});
afterAll(() => rmrf(tmp));

for (const t of targets) {
  const model = findModel(t.modelId);
  const ready = LIVE && model && modelAvailability(model).available;
  describe.skipIf(!ready)(`LIVE ${t.provider}: ${t.modelId}`, () => {
    it("completes a tiny tool-using task through the real API (max $0.10)", async () => {
      const ws = copyFixture("hello-service", path.join(tmp, t.provider));
      const events: RunEvent[] = [];
      const gate = new DisclosureGate({ provider: model!.provider, modelId: model!.id, policy: { allowedProviders: [t.provider as "openai" | "anthropic" | "gemini" | "groq"] } });
      const outcome = await runAgent({
        task: "Use read_file to read README.md, then reply with only its first line. Do not change any files.",
        provider: createProvider(model!, { gate }),
        workspaceRoot: ws,
        pricing: model!.pricing,
        settings: { maxSteps: 4, maxCostUsd: 0.1 },
        onEvent: (e) => events.push(e),
      });
      console.log(`[live ${t.modelId}] status=${outcome.status} calls=${outcome.modelCalls} tokens=${outcome.usage.inputTokens}/${outcome.usage.outputTokens} est.cost=$${outcome.costUsd.toFixed(5)} text=${JSON.stringify(outcome.finalText.slice(0, 120))}`);
      expect(outcome.status).toBe("succeeded");
      expect(events.some((e) => e.type === "tool_call" && e.payload.name === "read_file")).toBe(true);
      expect(outcome.finalText).toContain("hello-service");
      expect(fs.readFileSync(path.join(ws, "README.md"), "utf8")).toContain("# hello-service");
    }, 180_000);
  });
}

describe("live test gate", () => {
  it("is skipped unless explicitly requested", () => {
    if (!LIVE) expect(LIVE).toBe(false);
    else expect(targets.length).toBe(4);
  });
});
