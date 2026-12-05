import { chatHistory, listChats, sendFollowUp } from "./chat";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import type { AppPaths } from "../config";
import { APPROVED_COMMANDS, DEFAULT_SETTINGS } from "../core/policy";
import { loadRoutingConfig, RoutingError } from "../core/router";
import { buildPatch, diffWorkspace } from "../core/workspace";
import type { Sandbox } from "../sandbox/docker";
import { currentVersions } from "../eval/tasks";
import { benchmarkSummaries, getRun, listCheckpoints, listComparisons, listEvents, listRuns, type Db } from "../store/db";
import { decideApproval, getApproval, listApprovals, listPendingApprovals, requestCancel, workerStatus } from "../store/queue";
import { loadMcpConfig } from "../mcp/toolset";
import { comparisonDetail, previewComparison, startComparison } from "./compareService";
import { enqueueRun, listFixtures, planRoute, resumeRunWithConnection, retryRun, switchRunModel } from "./runService";
import { billingFor } from "../connections/billing";
import { catalogWith, connectionForModel } from "../connections/catalog";
import { OAuthFlows } from "../connections/oauth";
import { LIVE_PROVIDER_IDS, PROVIDERS, type LiveProviderId } from "../connections/providers";
import { ConnectionStore } from "../connections/store";

// The web app's HTTP API. It only reads/writes SQLite and run folders;
// all agent work happens in the worker process.

export interface AppOptions {
  /** Transport for OAuth / verification calls (tests inject fakes). */
  authFetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export function createApp(db: Db, paths: AppPaths, sandbox: Sandbox, webDir?: string, options: AppOptions = {}): express.Express {
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  const connections = new ConnectionStore(db, paths.dataDir, options.env);
  const oauth = new OAuthFlows({ store: connections, fetch: options.authFetch, env: options.env });
  const origin = (req: express.Request) => `http://127.0.0.1:${req.socket.localPort}`;

  // ---- Provider connections (Milestone 9). Secrets never leave the backend. ----
  app.get("/api/connections", (_req, res) => {
    res.json({
      billing: connections.billingSettings(),
      providers: LIVE_PROVIDER_IDS.map((id) => {
        const p = PROVIDERS[id];
        const list = connections.list(id);
        const def = connections.defaultFor(id);
        const model = catalogWith(connections).find((m) => m.provider === id && m.freeTier) ?? catalogWith(connections).find((m) => m.provider === id);
        return {
          ...p,
          account: p.account ? { ...p.account, unavailableReason: oauth.unavailableReason(id) } : undefined,
          defaultId: def?.id,
          explicitDefault: connections.hasExplicitDefault(id),
          connections: list.map((c) => ({ ...c, meta: undefined, billing: model ? billingFor(model, c) : undefined, billingModel: model?.id })),
          models: catalogWith(connections)
            .filter((m) => m.provider === id)
            .map((m) => ({ id: m.id, label: m.label, developer: m.developer, host: m.host, freeTier: m.freeTier, pricing: m.pricing })),
        };
      }),
    });
  });

  app.post("/api/settings/billing", (req, res) => {
    res.json(connections.setBillingSettings({ freeOnly: req.body?.freeOnly === undefined ? undefined : req.body.freeOnly === true, allowSubscription: req.body?.allowSubscription === undefined ? undefined : req.body.allowSubscription === true }));
  });

  const providerParam = (req: express.Request): LiveProviderId => {
    const p = req.params.provider as LiveProviderId;
    if (!LIVE_PROVIDER_IDS.includes(p)) throw new Error(`Unknown provider "${req.params.provider}".`);
    return p;
  };

  app.post("/api/connections/:provider/key", (req, res) => {
    try {
      const c = connections.saveKey(providerParam(req), String(req.body?.key ?? ""));
      res.status(201).json({ ...c, meta: undefined });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  /** "Open Groq Console to create a key": records a pending connection; only a saved key makes it ready. */
  app.post("/api/connections/:provider/console", (req, res) => {
    try {
      const p = providerParam(req);
      res.json({ url: PROVIDERS[p].keyUrl, connection: { ...connections.markKeyPending(p), meta: undefined } });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post("/api/connections/:provider/signin", async (req, res) => {
    try {
      const g = req.body?.google;
      const r = await oauth.start(providerParam(req), origin(req), {
        runId: typeof req.body?.runId === "string" ? req.body.runId : undefined,
        google: g ? { clientId: String(g.clientId ?? "").trim(), clientSecret: String(g.clientSecret ?? "").trim(), projectId: String(g.projectId ?? "").trim() } : undefined,
      });
      res.json({ url: r.url, connection: { ...r.connection, meta: undefined } });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get("/oauth/:provider/callback", async (req, res) => {
    let body: string;
    try {
      const r = await oauth.callback(providerParam(req), req.query as Record<string, string>);
      const c = r.connection;
      const back = r.runId ? `/#${r.runId}` : "/#settings";
      body = `<h1>${c.status === "ready" ? "Connected" : "Not connected"}</h1><p>${escapeHtml(c.label)}: <b>${escapeHtml(c.status)}</b></p><p>${escapeHtml(c.statusDetail ?? "")}</p><p><a href="${back}">Back to AJS</a>${r.runId ? " (your run is waiting: resume it there)" : ""}</p>`;
    } catch (err) {
      body = `<h1>Sign-in not completed</h1><p>${escapeHtml((err as Error).message)}</p><p><a href="/#settings">Back to AJS</a></p>`;
    }
    res.type("html").send(`<!doctype html><meta charset="utf-8"><title>AJS connection</title><body style="font-family:system-ui;max-width:640px;margin:40px auto">${body}</body>`);
  });

  app.post("/api/connections/:id/default", (req, res) => {
    try {
      const c = connections.get(req.params.id);
      if (!c) throw new Error("Connection not found.");
      connections.setDefault(c.provider, c.id);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  /** The user's statement of which plan/tier an API-key account is on (no provider API exists to check it). */
  app.post("/api/connections/:id/tier", (req, res) => {
    try {
      const tier = req.body?.tier;
      if (tier !== "free" && tier !== "paid") throw new Error("tier must be free or paid");
      connections.confirmTier(req.params.id, tier);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.delete("/api/connections/:id", (req, res) => {
    try {
      connections.remove(req.params.id);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  /** Resume a paused run with a connection you chose (same provider and model, from its checkpoint). */
  app.post("/api/runs/:id/connection", (req, res) => {
    try {
      res.json(resumeRunWithConnection(db, paths, req.params.id, String(req.body?.connectionId ?? "")));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get("/api/config", async (_req, res) => {
    const routing = loadRoutingConfig();
    res.json({
      fixtures: listFixtures(paths),
      // Availability says WHETHER a key is configured, never the key itself.
      models: catalogWith(connections).map(({ createMock: _c, ...m }) => {
        const mc = connectionForModel(connections, m);
        return { ...m, available: mc.available, reason: mc.reason, billing: mc.billing, billingBlocked: mc.billingBlocked, connectionLabel: mc.connection?.label };
      }),
      billingSettings: connections.billingSettings(),
      routing: { defaultModel: routing.defaultModel, defaultAllowedProviders: routing.defaultAllowedProviders },
      defaults: DEFAULT_SETTINGS,
      approvedCommands: APPROVED_COMMANDS.map((c) => c.join(" ")),
      mcp: loadMcpConfig().map((s) => ({ name: s.name, description: s.description, allowedTools: s.allowedTools })),
      sandbox: await sandbox.status(),
      worker: workerStatus(db),
    });
  });

  app.get("/api/status", async (_req, res) => {
    res.json({ sandbox: await sandbox.status(), worker: workerStatus(db), pendingApprovals: listPendingApprovals(db).length });
  });

  app.get("/api/chats", (_req, res) => res.json(listChats(db)));
  app.post("/api/runs/:id/messages", (req, res) => {
    try {
      res.status(201).json(sendFollowUp(db, paths, req.params.id, req.body?.message, req.body?.modelId));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get("/api/runs", (_req, res) => {
    res.json(listRuns(db));
  });

  app.post("/api/runs", (req, res) => {
    try {
      const { task, source, modelId, settings, dataPolicy, rules } = req.body ?? {};
      const started = enqueueRun(db, paths, { task, source: source ?? { kind: "empty" }, modelId: String(modelId || "auto"), settings, dataPolicy, rules });
      res.status(201).json({ runId: started.runId, route: started.route });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  /** Show which model Auto (or a manual choice) would use and why. Local only: nothing is sent to any provider. */
  app.post("/api/route/preview", (req, res) => {
    try {
      const { task, source, modelId, settings, dataPolicy, rules } = req.body ?? {};
      const { decision, policy, constraints, connection } = planRoute(db, paths, { task, source: source ?? { kind: "empty" }, modelId: String(modelId || "auto"), settings, dataPolicy, rules });
      res.json({ route: decision, policy, constraints, connection });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message, candidates: err instanceof RoutingError ? err.candidates : undefined });
    }
  });

  app.post("/api/runs/:id/retry", (req, res) => {
    try {
      retryRun(db, req.params.id, paths);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.post("/api/runs/:id/switch-model", (req, res) => {
    try {
      const route = switchRunModel(db, req.params.id, String(req.body?.modelId ?? ""), req.body?.approved === true, paths);
      res.json({ ok: true, route });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get("/api/runs/:id", (req, res) => {
    const run = getRun(db, req.params.id);
    if (!run) return res.status(404).json({ error: "Run not found" });
    const afterSeq = Number(req.query.afterSeq ?? 0) || 0;
    res.json({
      run,
      turns: chatHistory(db, run.id),
      events: listEvents(db, run.id, afterSeq),
      approvals: listApprovals(db, run.id),
      changes: diffWorkspace(run.baseline, run.workspace).map(({ before: _b, after: _a, ...c }) => c),
    });
  });

  /** The agent's changes as one unified diff, applicable with `git apply`. */
  app.get("/api/runs/:id/patch", (req, res) => {
    const run = getRun(db, req.params.id);
    if (!run) return res.status(404).json({ error: "Run not found" });
    res.setHeader("Content-Type", "text/x-diff; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${run.id}.patch"`);
    res.send(buildPatch(diffWorkspace(run.baseline, run.workspace)));
  });

  app.post("/api/runs/:id/cancel", (req, res) => {
    if (!getRun(db, req.params.id)) return res.status(404).json({ error: "Run not found" });
    res.json({ result: requestCancel(db, req.params.id) });
  });

  // ---- Compare from here (Milestone 6) ----
  app.get("/api/runs/:id/checkpoints", (req, res) => {
    if (!getRun(db, req.params.id)) return res.status(404).json({ error: "Run not found" });
    res.json(listCheckpoints(db, req.params.id));
  });

  /** Plan only: models, handoffs, blockers, fairness caveats, worst-case spend. Nothing is created or sent. */
  app.post("/api/compare/preview", (req, res) => {
    try {
      res.json(previewComparison(db, paths, req.body ?? {}));
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  /** Starts the branches. A paid comparison needs confirmPaid + the exact spend limit shown in the preview. */
  app.post("/api/compare", (req, res) => {
    try {
      const { comparisonId, runIds } = startComparison(db, paths, req.body ?? {});
      res.status(201).json({ comparisonId, runIds });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get("/api/comparisons", (_req, res) => {
    res.json(listComparisons(db).map((c) => ({ ...c, plan: JSON.parse(c.plan) })));
  });

  app.get("/api/comparisons/:id", (req, res) => {
    const detail = comparisonDetail(db, req.params.id);
    if (!detail) return res.status(404).json({ error: "Comparison not found" });
    res.json(detail);
  });

  // ---- Benchmarks (Milestone 7): read-only here. A benchmark only starts from `npm run eval`. ----
  app.get("/api/evals", (_req, res) => {
    const batches = db.prepare(`SELECT * FROM eval_batches ORDER BY created_at DESC LIMIT 50`).all() as Array<Record<string, unknown> & { spec: string }>;
    const versions = (() => {
      try {
        return currentVersions();
      } catch {
        return new Map();
      }
    })();
    res.json({
      batches: batches.map((b) => ({ ...b, spec: JSON.parse(b.spec) })),
      // Exactly what Auto routing may use: live (non-mock) task results from the current fixture/grader versions.
      routing: benchmarkSummaries(db, versions).filter((r) => !r.isMock),
      currentVersions: Object.fromEntries(versions),
    });
  });

  app.get("/api/evals/:batchId", (req, res) => {
    const rows = db.prepare(`SELECT * FROM benchmark_results WHERE batch_id = ? ORDER BY id`).all(req.params.batchId) as Array<Record<string, unknown> & { detail: string | null }>;
    if (!rows.length) return res.status(404).json({ error: "Batch not found" });
    res.json(rows.map((r) => ({ ...r, detail: r.detail ? JSON.parse(r.detail) : null })));
  });

  app.get("/api/approvals/pending", (_req, res) => {
    res.json(listPendingApprovals(db));
  });

  app.post("/api/approvals/:id", (req, res) => {
    const decision = req.body?.decision;
    if (decision !== "approved" && decision !== "denied") return res.status(400).json({ error: "decision must be approved or denied" });
    const approval = getApproval(db, Number(req.params.id));
    if (!approval) return res.status(404).json({ error: "Approval not found" });
    const changed = decideApproval(db, approval.id, decision);
    res.status(changed ? 200 : 409).json(changed ? { ok: true } : { error: `Already ${approval.status}` });
  });

  if (webDir && fs.existsSync(path.join(webDir, "index.html"))) {
    app.use(express.static(webDir));
    app.get(/^(?!\/api\/).*/, (_req, res) => res.sendFile(path.join(webDir, "index.html")));
  }
  return app;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}
