import { cancelQueued, chatHistory, deleteChat, listChats, listQueue, postMessage } from "./chat";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import type { AppPaths } from "../config";
import { APPROVED_COMMANDS, DEFAULT_SETTINGS } from "../core/policy";
import { loadRoutingConfig, RoutingError } from "../core/router";
import { buildPatch, diffWorkspace, sha256 } from "../core/workspace";
import { keepChangesUnsaved, NotFound, requestReview, reviewsForView, saveHeldChanges } from "./reviewService";
import { saveStateOf } from "../store/reviews";
import { turnFiles, zipFolder } from "./turnFiles";
import { getSnapshot, importIntoChat, importView, NotFound as ContextNotFound, prepareImport, removeImport, requestSnapshot } from "./contextService";
import type { Sandbox } from "../sandbox/docker";
import { currentVersions } from "../eval/tasks";
import { benchmarkSummaries, getRun, listCheckpoints, listComparisons, listEvents, listRuns, type Db } from "../store/db";
import { decideApproval, getApproval, listApprovals, listPendingApprovals, requestCancel, workerStatus } from "../store/queue";
import { loadMcpConfig } from "../mcp/toolset";
import { comparisonDetail, previewComparison, startComparison } from "./compareService";
import { enqueueRun, listFixtures, planRoute, resumeRunWithConnection, retryRun, switchRunModel } from "./runService";
import { effectiveRoutingConfig, escalateRun, escalationOffer } from "./routeService";
import { getRoutingPrefs, listHealth, routeLog, setRoutingPrefs } from "../store/routing";
import { ALWAYS_CATEGORIES, CATEGORY_LABELS, MEMORY_CATEGORIES, isCategory, loadMemoryConfig, looksSecret, looksSensitive } from "../core/memory";
import { allEntries, bumpMemoryVersion, deleteEntry, editEntry, effectiveMemoryPrefs, getMemoryPrefs, insertEntry, logChange, resetMemory, setMemoryPrefs } from "../store/memory";
import { undoMemoryChange } from "./memoryService";
import { knownSecrets } from "./contextService";
import { loopbackGuard, type GuardOptions } from "./security";
import { streamEditorRun } from "./editorStream";
import { adoptAlternative, alternativeChanges, editorOptions, escalateEditor, requestSecondOpinion, startAlternative } from "./editorOptions";
import { branchFrom, checkpointSince, editorCheckpoints, editorContextStatus, editorLocks, lockEditorPath, unlockEditorPath } from "./editorTimeline";
import { compareTested, decideEditorApproval, discardChanges, editorChanges, editorChatView, EditorError, editorFile, editorProgress, folderInfo, listEditorChats, previewEditorRoute, requestRecheck, setEditorAgent, setEditorCommands, setEditorAutoApprove, startEditorChat } from "./editorService";
import { codeChatChanges, codeStatus, recordPresence } from "./codeService";
import type { LinkClient } from "../link/client";
import { startCodeTask } from "../link/commands";
import { defaultProjectsDir, offeredFolders } from "../link/folders";
import { UPLOAD_LIMITS, UploadStore } from "../link/uploads";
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
  /** Milestone 16: set (with the reason) when the operator turned memory off (hosted). */
  memoryDisabled?: string;
  /**
   * Milestone 17: browser checks on every /api request (loopback Host and Origin) and the token for
   * the VS Code extension's /api/editor/* routes. Without it those routes don't exist (hosted, tests).
   */
  guard?: GuardOptions;
  /** Milestone 18: timings of the editor's live stream (tests shorten them). */
  editorStream?: { pollMs?: number; heartbeatMs?: number };
  /** Milestone 23: this computer's link to a Runback website (the local server only). */
  link?: LinkClient;
  /** Milestone 26: where Code's New folder and Upload folder put folders on this computer (default: RUNBACK_PROJECTS_DIR or ~/Runback Projects). */
  projectsDir?: string;
}

export function createApp(db: Db, paths: AppPaths, sandbox: Sandbox, webDir?: string, options: AppOptions = {}): express.Express {
  const app = express();
  if (options.guard) app.use(loopbackGuard(options.guard));
  app.post(["/api/runs", "/api/runs/:id/messages"], express.json({ limit: "7mb" }));
  // Milestone 26: an uploaded folder arrives in parts of up to 6 MB (base64 in JSON).
  app.post("/api/code/uploads/:id/files", express.json({ limit: "10mb" }));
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

  /**
   * Sign out (account) / remove a key: the stored credential is deleted at once. Replies pinned to it
   * stop using it before their next model call (they pause and can resume with another connection).
   */
  app.delete("/api/connections/:id", (req, res) => {
    try {
      const affected = (db.prepare(`SELECT COUNT(*) AS n FROM runs WHERE connection_id = ? AND status IN ('queued','running','awaiting_approval','paused')`).get(req.params.id) as { n: number }).n;
      connections.remove(req.params.id);
      res.json({ ok: true, affectedRuns: affected });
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
      attachmentsEnabled: true,
      billingSettings: connections.billingSettings(),
      routing: { defaultModel: routing.defaultModel, defaultAllowedProviders: routing.defaultAllowedProviders, tiered: routing.tiered, preference: effectiveRoutingConfig(db).preference },
      memory: { available: !options.memoryDisabled, ...effectiveMemoryPrefs(db, loadMemoryConfig()) },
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
  // Milestone 22: the web app's Code space. This computer's Runback (the worker that runs VS Code chats),
  // the folders VS Code has open, and a VS Code chat's changes with their diffs (Apply stays in VS Code).
  app.get("/api/code/status", (_req, res) => res.json(codeStatus(db)));
  app.get("/api/code/chats/:id/changes", (req, res) => {
    try {
      res.json(codeChatChanges(db, paths, req.params.id));
    } catch (err) {
      res.status(err instanceof EditorError ? err.status : 400).json({ error: (err as Error).message });
    }
  });
  // Milestone 26: a Code task on THIS computer from the browser, like one on a linked computer: a folder
  // it offers, a new folder, or an uploaded one (in its projects folder; a name that's already there is
  // that folder, and nothing is uploaded, made or overwritten). It's a VS Code chat, so VS Code shows it too.
  const projectsDir = options.projectsDir ?? defaultProjectsDir();
  const localUploads = new UploadStore(path.join(paths.dataDir, "uploads"));
  const codeRoute = (handler: (req: express.Request) => unknown, status = 200) => async (req: express.Request, res: express.Response) => {
    try {
      res.status(status).json(await handler(req));
    } catch (err) {
      res.status(err instanceof EditorError ? err.status : 400).json({ error: (err as Error).message });
    }
  };
  app.get("/api/code/folders", codeRoute(() => ({ folders: offeredFolders(db, projectsDir), projectsDir: path.resolve(projectsDir), limits: UPLOAD_LIMITS })));
  app.post("/api/code/uploads", codeRoute((req) => ({ id: localUploads.create("local", String(req.body?.name ?? "").trim()).id, limits: UPLOAD_LIMITS }), 201));
  app.post("/api/code/uploads/:id/files", codeRoute((req) => {
    const meta = localUploads.add(req.params.id, "local", req.body?.files);
    return { files: meta.files, bytes: meta.bytes };
  }));
  app.delete("/api/code/uploads/:id", codeRoute((req) => (localUploads.remove(req.params.id), { ok: true })));
  app.post("/api/code/tasks", codeRoute(async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    try {
      return await startCodeTask(db, paths, projectsDir, body, async (id) => {
        const meta = localUploads.get(id, "local");
        if (!meta) throw new EditorError("That upload isn't here (it expired or was used). Choose the folder again.", 404);
        return { parts: meta.parts, read: (n) => localUploads.part(id, n) };
      });
    } finally {
      localUploads.remove(body.uploadId); // written into the folder, or not needed: either way it goes
    }
  }, 201));
  app.post("/api/runs/:id/messages", (req, res) => {
    try {
      // Sent now if the latest reply is finished; otherwise queued until it is.
      const r = postMessage(db, paths, req.params.id, req.body?.message, req.body?.modelId, req.body?.reviewBeforeSave === true, req.body?.attachment);
      res.status(r.queued ? 202 : 201).json(r);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  app.get("/api/runs", (_req, res) => {
    res.json(listRuns(db));
  });

  app.post("/api/runs", (req, res) => {
    try {
      const { task, source, modelId, settings, dataPolicy, rules, reviewBeforeSave, importedContext, incognito } = req.body ?? {};
      const started = enqueueRun(db, paths, { task, source: source ?? { kind: "empty" }, modelId: String(modelId || "auto"), settings, dataPolicy, rules, reviewBeforeSave: reviewBeforeSave === true, attachment: req.body?.attachment, importedContext: importedContext ?? undefined, incognito: incognito === true });
      res.status(201).json({ runId: started.runId, route: started.route });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  /** Show which model Auto (or a manual choice) would use and why. Local only: nothing is sent to any provider. */
  app.post("/api/route/preview", (req, res) => {
    try {
      const { task, source, modelId, settings, dataPolicy, rules } = req.body ?? {};
      const { decision, policy, constraints, connection } = planRoute(db, paths, { task, source: source ?? { kind: "empty" }, modelId: String(modelId || "auto"), settings, dataPolicy, rules }, undefined, req.body?.attachmentInfo);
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

  // ---- Milestone 16: memory across chats (Settings → Memory, Undo under a reply) ----
  const memoryCfg = () => loadMemoryConfig();
  const memoryOff = (res: express.Response) => {
    if (!options.memoryDisabled) return false;
    res.status(403).json({ error: options.memoryDisabled });
    return true;
  };
  app.get("/api/memory", (_req, res) => {
    const cfg = memoryCfg();
    const entries = allEntries(db);
    const projects = [...new Set([...entries.map((e) => e.scope).filter((s) => s.startsWith("project:")), ...(db.prepare(`SELECT DISTINCT 'project:' || source_kind || ':' || source_label AS s FROM runs WHERE source_kind != 'chat' AND comparison_id IS NULL`).all() as { s: string }[]).map((r) => r.s)])];
    res.json({
      available: !options.memoryDisabled,
      disabledReason: options.memoryDisabled ?? null,
      prefs: effectiveMemoryPrefs(db, cfg),
      stored: getMemoryPrefs(db),
      categories: MEMORY_CATEGORIES.map((id) => ({ id, label: CATEGORY_LABELS[id], always: ALWAYS_CATEGORIES.includes(id) })),
      caps: cfg.caps,
      extractorModels: cfg.extractor.models,
      entries,
      projects,
    });
  });
  app.post("/api/settings/memory", (req, res) => {
    if (memoryOff(res)) return;
    try {
      res.json({ prefs: setMemoryPrefs(db, req.body ?? {}), effective: effectiveMemoryPrefs(db, memoryCfg()) });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });
  app.post("/api/memory/entries", (req, res) => {
    if (memoryOff(res)) return;
    try {
      const text = String(req.body?.text ?? "").trim().replace(/\s+/g, " ");
      const scope = typeof req.body?.scope === "string" && req.body.scope.startsWith("project:") ? req.body.scope : "user";
      const category = scope === "user" ? req.body?.category : "project";
      if (!text) throw new Error("Write what AJS should remember.");
      if (text.length > memoryCfg().caps.entryChars) throw new Error(`Keep it under ${memoryCfg().caps.entryChars} characters.`);
      if (!isCategory(category) || (scope === "user" && category === "project")) throw new Error("Choose one of the memory categories.");
      if (looksSecret(text, knownSecrets(db, paths))) throw new Error("That looks like a password, key or other secret. AJS never stores those in memory.");
      const id = db.transaction(() => {
        const id = insertEntry(db, { scope, category, text, origin: "manual", sensitive: looksSensitive(text) });
        logChange(db, { op: "ADD", origin: "manual", entryId: id, category, text });
        bumpMemoryVersion(db);
        return id;
      }).immediate();
      res.status(201).json({ id });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });
  app.post("/api/memory/entries/:id", (req, res) => {
    if (memoryOff(res)) return;
    try {
      if (req.body?.text !== undefined && looksSecret(String(req.body.text), knownSecrets(db, paths))) throw new Error("That looks like a password, key or other secret. AJS never stores those in memory.");
      res.json({ entry: editEntry(db, Number(req.params.id), req.body ?? {}, memoryCfg().caps.entryChars) });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });
  app.delete("/api/memory/entries/:id", (req, res) => {
    if (memoryOff(res)) return;
    const gone = db.transaction(() => {
      const e = deleteEntry(db, Number(req.params.id), { origin: "manual" });
      if (e) bumpMemoryVersion(db);
      return e;
    }).immediate();
    if (!gone) return res.status(404).json({ error: "Memory entry not found." });
    res.json({ ok: true });
  });
  app.post("/api/memory/changes/:id/undo", (req, res) => {
    if (memoryOff(res)) return;
    try {
      res.json(db.transaction(() => undoMemoryChange(db, Number(req.params.id))).immediate());
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });
  app.post("/api/memory/reset", (req, res) => {
    if (memoryOff(res)) return;
    if (req.body?.confirm !== true) return res.status(400).json({ error: "Confirm to delete every memory entry (your chats are kept)." });
    res.json(db.transaction(() => resetMemory(db)).immediate());
  });

  // ---- Milestone 15: Auto routing settings, outcome log, "Retry with a stronger model" ----
  app.get("/api/settings/routing", (_req, res) => {
    const cfg = effectiveRoutingConfig(db);
    res.json({
      prefs: getRoutingPrefs(db),
      effective: {
        preference: cfg.preference,
        tieBreaker: cfg.tieBreaker.enabled,
        failover: cfg.failover.enabled,
        autoRetryOnce: cfg.escalation.autoRetryOnce,
        maxExtraUsd: cfg.escalation.maxExtraUsd,
      },
      details: {
        tieBreakerModels: cfg.tieBreaker.models,
        stepDownAfterIdleMs: cfg.stickiness.stepDownAfterIdleMs,
        callTimeoutMs: cfg.failover.callTimeoutMs,
        reasoningCallTimeoutMs: cfg.failover.reasoningCallTimeoutMs,
        breaker: cfg.failover.breaker,
        maxFailoversPerRun: cfg.failover.maxPerRun,
        thresholds: cfg.difficulty.thresholds,
      },
    });
  });
  app.post("/api/settings/routing", (req, res) => {
    try {
      res.json({ prefs: setRoutingPrefs(db, req.body ?? {}) });
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });
  app.get("/api/routing/log", (_req, res) => {
    res.json({ ...routeLog(db), health: listHealth(db) });
  });
  app.get("/api/runs/:id/escalation", (req, res) => {
    res.json(escalationOffer(db, paths, req.params.id));
  });
  app.post("/api/runs/:id/escalate", (req, res) => {
    try {
      if (req.body?.approved !== true) throw new Error("Retrying on a stronger model needs your explicit approval (approved: true).");
      res.json(escalateRun(db, paths, req.params.id, { auto: false }));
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
    const changes = diffWorkspace(run.baseline, run.workspace);
    res.json({
      run,
      turns: chatHistory(db, run.id),
      queue: listQueue(db, run.id),
      events: listEvents(db, run.id, afterSeq),
      approvals: listApprovals(db, run.id),
      changes: changes.map(({ before: _b, after: _a, ...c }) => c),
      // Milestone 11: reviews of this turn's changes; a review applies to the diff whose hash it carries.
      diffHash: changes.length ? sha256(buildPatch(changes)) : null,
      reviews: reviewsForView(db, run.id),
      saveState: saveStateOf(run),
      // Milestone 12: context imported into this chat (loaded as background), if any.
      importedContext: importView(db, run.id),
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

  /** "Review changes": read-only LLM review of this turn's diff (made by the worker; reused when this exact diff was reviewed). */
  app.post("/api/runs/:id/review", (req, res) => {
    try {
      const r = requestReview(db, req.params.id);
      res.status(r.started ? 202 : 200).json(r);
    } catch (err) {
      res.status(err instanceof NotFound ? 404 : 400).json({ error: (err as Error).message });
    }
  });

  /** Held changes (review not passed / not completed): save them now (conflict-checked), or keep them unsaved. */
  app.post("/api/runs/:id/save-changes", (req, res) => {
    try {
      res.json(saveHeldChanges(db, req.params.id));
    } catch (err) {
      res.status(err instanceof NotFound ? 404 : 409).json({ error: (err as Error).message });
    }
  });
  app.post("/api/runs/:id/keep-unsaved", (req, res) => {
    try {
      keepChangesUnsaved(db, req.params.id);
      res.json({ ok: true });
    } catch (err) {
      res.status(err instanceof NotFound ? 404 : 409).json({ error: (err as Error).message });
    }
  });

  // ---- Portable chat context (Milestone 12) ----
  const contextError = (res: express.Response, err: unknown) => res.status(err instanceof ContextNotFound ? 404 : 400).json({ error: (err as Error).message });
  const snapshotView = (s: NonNullable<ReturnType<typeof getSnapshot>>) => ({ ...s, state_key: undefined });

  /** Export context / New chat with import: the chat's snapshot as of now (reused when unchanged; 202 while the worker compacts it). */
  app.post("/api/chats/:id/context-snapshot", async (req, res) => {
    try {
      const r = await requestSnapshot(db, paths, req.params.id);
      res.status(r.snapshot.status === "ready" ? 200 : 202).json({ snapshot: snapshotView(r.snapshot), reused: r.reused });
    } catch (err) {
      contextError(res, err);
    }
  });
  app.get("/api/context-snapshots/:sid", (req, res) => {
    const s = getSnapshot(db, Number(req.params.sid));
    if (!s) return res.status(404).json({ error: "Snapshot not found." });
    res.json({ snapshot: snapshotView(s) });
  });
  app.get("/api/context-snapshots/:sid/download", (req, res) => {
    const s = getSnapshot(db, Number(req.params.sid));
    if (!s || s.status !== "ready" || !s.markdown) return res.status(404).json({ error: "Snapshot not ready." });
    const name = (s.title ?? "chat").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40).toLowerCase() || "chat";
    res.setHeader("Content-Type", "text/markdown; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="ajs-context-${name}-${s.created_at.slice(0, 10)}.md"`);
    res.send(s.markdown);
  });
  /** Import context: preview a chosen file (nothing is stored). */
  app.post("/api/context/preview", (req, res) => {
    try {
      const p = prepareImport(db, paths, { markdown: req.body?.markdown, snapshotId: req.body?.snapshotId });
      res.json({ title: p.title, covers: p.covers, tokens: p.tokens, redactions: p.redactions, source: p.source, markdown: p.markdown });
    } catch (err) {
      contextError(res, err);
    }
  });
  /** Import context into an existing chat (its messages and your draft are untouched). */
  app.post("/api/chats/:id/context", (req, res) => {
    try {
      const imp = importIntoChat(db, paths, req.params.id, { markdown: req.body?.markdown, snapshotId: req.body?.snapshotId });
      res.status(201).json({ title: imp.title, covers: imp.covers, tokens: imp.tokens, redactions: imp.redactions });
    } catch (err) {
      contextError(res, err);
    }
  });
  app.delete("/api/chats/:id/context", (req, res) => {
    try {
      res.json({ removed: removeImport(db, req.params.id) });
    } catch (err) {
      contextError(res, err);
    }
  });

  /** A finished turn's changed files (with the hashes needed to save them safely into a folder on the person's own computer). */
  app.get("/api/runs/:id/turn-files", (req, res) => {
    const run = getRun(db, req.params.id);
    if (!run) return res.status(404).json({ error: "Run not found" });
    res.json(turnFiles(run.baseline, run.workspace));
  });

  /** The whole project as it is after this turn, as a .zip (for browsers that can't write into a folder). */
  app.get("/api/runs/:id/project.zip", (req, res) => {
    const run = getRun(db, req.params.id);
    if (!run) return res.status(404).json({ error: "Run not found" });
    const name = (path.basename(run.output_dir ?? "") || "project").replace(/[^A-Za-z0-9._-]+/g, "-");
    res.setHeader("Content-Type", "application/zip");
    res.setHeader("Content-Disposition", `attachment; filename="${name}.zip"`);
    res.send(zipFolder(run.workspace, name));
  });

  /** Delete a whole chat permanently (any of its turn ids). Refused while a reply is running. */
  app.delete("/api/chats/:id", (req, res) => {
    try {
      res.json(deleteChat(db, paths, req.params.id));
    } catch (err) {
      const message = (err as Error).message;
      res.status(/not found/i.test(message) ? 404 : 409).json({ error: message });
    }
  });

  app.delete("/api/queue/:queueId", (req, res) => {
    res.json({ cancelled: cancelQueued(db, Number(req.params.queueId)) });
  });

  app.post("/api/runs/:id/cancel", (req, res) => {
    if (!getRun(db, req.params.id)) return res.status(404).json({ error: "Run not found" });
    res.json({ result: requestCancel(db, req.params.id) });
  });

  // ---- VS Code extension (Milestone 17); token-protected by the guard ----
  if (options.guard) {
    const editorRoute = (handler: (req: express.Request, res: express.Response) => unknown) => (req: express.Request, res: express.Response) => {
      const fail = (err: unknown) => {
        if (res.headersSent) return;
        const status = err instanceof EditorError ? err.status : 400;
        res.status(status).json({ error: (err as Error).message });
      };
      try {
        const out = handler(req, res);
        if (out instanceof Promise) {
          out.then((v) => {
            if (v !== undefined && !res.headersSent) res.json(v);
          }, fail);
          return;
        }
        if (out !== undefined && !res.headersSent) res.json(out);
      } catch (err) {
        fail(err);
      }
    };
    app.get("/api/editor/ping", editorRoute(() => ({ ok: true, dataDir: paths.dataDir })));
    app.get("/api/editor/folder-info", editorRoute((req) => folderInfo(paths, req.query.folder)));
    app.get("/api/editor/chats", editorRoute((req) => listEditorChats(db, req.query.folder)));
    app.post("/api/editor/route-preview", editorRoute((req) => previewEditorRoute(db, paths, req.body ?? {})));
    app.post("/api/editor/chats", editorRoute((req, res) => {
      const r = startEditorChat(db, paths, req.body ?? {});
      res.status(201).json(r);
    }));
    app.get("/api/editor/chats/:id", editorRoute((req) => editorChatView(db, req.params.id)));
    app.post("/api/editor/chats/:id/messages", editorRoute((req, res) => {
      const view = editorChatView(db, req.params.id);
      const r = postMessage(db, paths, view.latestId, req.body?.message, req.body?.modelId);
      res.status(r.queued ? 202 : 201).json(r);
    }));
    app.get("/api/editor/runs/:id/progress", editorRoute((req) => editorProgress(db, req.params.id, Number(req.query.afterSeq ?? 0) || 0)));
    app.get("/api/editor/runs/:id/stream", editorRoute((req, res) => streamEditorRun(db, req, res, options.editorStream)));
    app.post("/api/editor/runs/:id/approvals/:approvalId", editorRoute((req) => decideEditorApproval(db, req.params.id, Number(req.params.approvalId), req.body?.decision)));
    app.post("/api/editor/runs/:id/cancel", editorRoute((req) => {
      if (!getRun(db, req.params.id)) throw new EditorError("Run not found.", 404);
      return { result: requestCancel(db, req.params.id) };
    }));
    app.post("/api/editor/runs/:id/retry", editorRoute((req) => {
      retryRun(db, req.params.id, paths);
      return { ok: true };
    }));
    app.get("/api/editor/chats/:id/changes", editorRoute((req) => editorChanges(db, paths, req.params.id)));
    app.get("/api/editor/runs/:id/file", editorRoute((req, res) => {
      res.setHeader("Content-Type", "application/octet-stream");
      res.send(editorFile(db, req.params.id, req.query.path, req.query.side));
    }));
    app.post("/api/editor/chats/:id/discard", editorRoute((req) => discardChanges(db, req.params.id, req.body?.paths)));
    app.post("/api/editor/chats/:id/compare-tested", editorRoute((req) => compareTested(db, paths, req.params.id, req.body?.overrides)));
    app.post("/api/editor/chats/:id/commands", editorRoute((req) => setEditorCommands(db, req.params.id, req.body?.commands)));
    app.post("/api/editor/chats/:id/auto-approve", editorRoute((req) => setEditorAutoApprove(db, req.params.id, req.body?.autoApprove)));
    // Milestone 22: the Agent picker, and "VS Code is open on this folder" (from the extension's heartbeat).
    app.post("/api/editor/chats/:id/agent", editorRoute((req) => setEditorAgent(db, req.params.id, req.body?.orchestration)));
    app.post("/api/editor/presence", editorRoute((req) => recordPresence(db, req.body?.folder)));
    // Milestone 23: Runback: Link to Runback web / Unlink (the token stays in this process and link.json).
    app.get("/api/editor/link", editorRoute(() => options.link?.status() ?? { linked: false, available: false }));
    app.post("/api/editor/link", editorRoute(async (req) => {
      if (!options.link) throw new EditorError("Linking is only available in Runback's own server.", 400);
      return options.link.connect(req.body ?? {});
    }));
    app.delete("/api/editor/link", editorRoute(async () => options.link ? options.link.disconnect() : { linked: false }));
    app.post("/api/editor/chats/:id/recheck", editorRoute((req, res) => {
      res.status(202).json(requestRecheck(db, paths, req.params.id));
    }));
    // Milestone 19: other models' tries of a turn, retry on a stronger model, second opinion.
    app.get("/api/editor/chats/:id/options", editorRoute((req) => editorOptions(db, paths, req.params.id)));
    app.post("/api/editor/chats/:id/alternatives", editorRoute((req, res) => {
      res.status(202).json(startAlternative(db, paths, req.params.id, req.body ?? {}));
    }));
    app.get("/api/editor/chats/:id/alternatives/:runId/changes", editorRoute((req) => alternativeChanges(db, paths, req.params.id, req.params.runId)));
    app.post("/api/editor/chats/:id/adopt", editorRoute((req) => adoptAlternative(db, req.params.id, req.body?.runId ?? null)));
    app.post("/api/editor/chats/:id/escalate", editorRoute((req, res) => {
      res.status(202).json(escalateEditor(db, paths, req.params.id, req.body?.approved));
    }));
    app.post("/api/editor/chats/:id/second-opinion", editorRoute((req, res) => {
      res.status(202).json(requestSecondOpinion(db, paths, req.params.id, req.body ?? {}));
    }));
    // Milestone 20: locks you can see, the checkpoint timeline, rewind (done by the extension) and branching.
    app.get("/api/editor/locks", editorRoute((req) => editorLocks(db, req.query.folder)));
    app.post("/api/editor/locks", editorRoute((req) => lockEditorPath(db, req.body ?? {})));
    app.post("/api/editor/locks/remove", editorRoute((req) => unlockEditorPath(db, req.body ?? {})));
    app.get("/api/editor/chats/:id/checkpoints", editorRoute((req) => editorCheckpoints(db, req.params.id)));
    app.get("/api/editor/runs/:id/since", editorRoute((req) => checkpointSince(db, paths, req.params.id)));
    app.post("/api/editor/chats/:id/branch", editorRoute((req) => branchFrom(db, paths, req.params.id, req.body?.turnId)));
    app.get("/api/editor/context/:id", editorRoute((req) => editorContextStatus(db, req.params.id)));
  }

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
