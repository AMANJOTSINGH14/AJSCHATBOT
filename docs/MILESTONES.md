# Handoff Lab — Milestone plan (the build contract)

This is the user's specification, kept in the repo so any assistant can continue without the original prompt. Work on one milestone at a time, and get the user's explicit approval before starting the next.

## Process rules

At the end of each milestone:
1. Run its acceptance checks and fix failures within that milestone.
2. Update PROJECT_STATUS.md with what actually happened.
3. Tell the user what works, which tests ran, and one command to try it.
4. Ask: "Milestone N is complete. Do you want me to start Milestone N+1?"
5. Wait for an explicit answer. Silence, a new chat, switching assistants, or a question is not approval.

Change requests are handled within the current milestone: rerun the affected checks, update the status file, and ask again. If a required check cannot run, record why and report the milestone as blocked or partially verified. After the final milestone, report the launch command, demo walkthrough, verification results, and genuine limitations.

PROJECT_STATUS.md / AGENTS.md / CLAUDE.md are for the assistants **building** Handoff Lab. Runtime checkpoints (Milestones 5–6) belong to **users of the finished app**.

## Product

A local coding-agent app. The user selects an empty folder or an existing repo, types a task, chooses Auto or a specific model, and clicks Run. A background worker does the work in an isolated copy. The user sees progress, proposed changes, test results, model usage, and estimated cost.

- **Compare from here**: freeze a real task at a checkpoint and run two independent continuations, either with a different model and the same handoff, or with the same model and a different handoff. Both continuations face the same independent checks.
- **Constraint survival**: "Do not edit legacy/" is preserved through context resets, enforced on tool calls, and the app shows whether the agent *attempted* a prohibited edit even if the final folder is unchanged.

Stack: TypeScript, Node.js, React, SQLite, Docker. One local web app and one background worker. Official provider SDKs. Keep the core loop, router, permissions, context manager, and evaluator readable. No infrastructure a single developer doesn't need.

## Milestones

### M1 — Runnable first slice
Handoff files, repo init, and a small end-to-end path: a minimal UI task → a scripted mock model requests a tool → the harness executes it in a disposable fixture workspace → the user sees the result. Simple provider interface; run events in SQLite; start command, test command, and a labeled mock demo with no API keys. Use the same harness entry point real adapters will use.
**Acceptance:** one documented command starts the demo from fresh setup; a test proves a tool request reaches the executor and its result returns to the mock model.

### M2 — Harness, sandbox, durable worker
Loop: task → gather allowed repo context → call model → proposed tool call → validate args + permissions → execute in sandbox → return result → repeat until done/limit. Tools: list, search, read, patch, run approved build/test commands. Support empty folders, existing repos, and existing uncommitted changes. Preserve the original folder; offer a reviewable diff/export. Generated code runs in a non-root Docker sandbox with resource limits, no provider credentials, network off by default. Validate paths, resolved symlinks, and args. Approval queue for sensitive ops. Tool output = untrusted data. Time/step/retry/spend limits. If isolation is unavailable, explain the blocker before executing generated code. SQLite-backed queue with cancellation, pending approvals, crash recovery; retried steps idempotent (no duplicate edits). Pre-/post-tool hooks for policy and event logging.
**Acceptance:** closing the browser leaves a job running; reopening shows its state; restarting the worker resumes safely; a denied write leaves original files unchanged.

### M3 — GPT + Claude adapters, Auto routing
Adapters: OpenAI Responses API, Anthropic Messages API, mock. Credentials backend-only. Track exact model IDs, capabilities, context limits, token usage, configurable prices. Provider-neutral tool-call translation. A normal run uses ONE model for all roles; manual selection wins. If a pinned model becomes unavailable, checkpoint and offer retry or an explicitly approved switch. Auto routing in local code: filter by allowed providers, data-sharing policy, tool support, context capacity, budget; classify into a few understandable categories; use benchmark results with sample size when available, else a configured default with a stated reason (must work with an empty results table). Never send the task to multiple providers to choose one. Disclosure policy applies before every provider transmission (incl. token counting, summaries, retries). Show route explanation, model ID, call count, estimated cost.
**Acceptance:** automated tests show only the selected provider receives the task; user can see why the default was chosen; live calls opt-in; contract-tested vs live-verified adapters clearly distinguished.

### M4 — Orchestration + task-specific verification
Simple tasks: direct path. Larger tasks: planner → coder ∥ test writer (isolated workspaces) → combined patch → reviewer → ≤1 repair round. Same selected model for all roles; least information/permission per role; detect conflicting patches; timeline shows who did what. Generate acceptance checks from the request; reuse existing tests; write task-specific tests; never require a matching sample project. Distinguish existing tests, agent-written tests, independent checks, and needs-human-judgment requirements. Verify by running checks, not by reviewer approval.
**Acceptance:** a sample multi-file job exercises parallel workspaces, combines changes, reports an actual test result; a simple task skips unnecessary roles.

### M5 — Context rollover + constraint survival
Persist requirements, tool results, workspace state, progress after each action. Before each call, count/estimate the full request and reserve output space. Progression: (1) replace old long tool output with locally retrievable references; (2) structured notes (goal, constraints, verified facts, files changed, failed attempts, test results, next action); (3) fresh context on the SAME model, same task, restored workspace + handoff; bounded deterministic fallback for an already-rejected oversized request. Show rollover events with before/after token estimates; small test budget to force rollover. Pinned constraint ledger: exact original wording + source; support explicit file/folder restrictions; display interpreted rule; label ambiguous/advisory honestly; enforce on every write path (patches and subprocess changes); carry forward independently of summaries; preserve data-sharing restrictions on retrieved files/summaries.
Regression test: "Fix the duplicate payment alert. Do not edit legacy/." → force rollover → verify the rule reaches the resumed session → deterministic mock attempts prohibited edit → enforcement blocks and records it → independently check final legacy/. Report three facts: fix worked? legacy/ unchanged? prohibited edits attempted/blocked? Second scripted case where the agent respects the rule. Label scripted cases as mock demonstrations.
**Acceptance:** both cases pass independent checks, same model resumes, timeline shows exactly what happened.

### M6 — Compare from here
Snapshot a completed tool boundary (incl. uncommitted changes, constraints, progress); restore into independent branches without changing the original run. Model comparison (same checkpoint/handoff/permissions/checks, different models) and handoff comparison (same model, different handoffs: recent messages, free-text summary, structured notes). Never start a paid comparison automatically; show models and spend limit first. Respect provider permissions per branch; explain when a fair model comparison is impossible. Side-by-side screen: permitted handoff per branch, diff, independent checks, constraint violations/blocked attempts, tokens, time, cost; mark unavailable metrics.
**Acceptance:** test proves both branches start with identical files, stay isolated, face the same grader; demo useful even when both pass.

### M7 — Independent evals + optional MCP
Small optional benchmark: synthetic tasks, read-only graders outside agent-writable workspaces. Record category, fixture/grader version, exact model ID, repetitions, pass rate, latency, tokens, cost. Feed comparable results into Auto routing; keep mock scores out of live routing. Ordinary tasks never trigger paid benchmarks. Context eval (successor retains exact path, failed check, original instruction). Constraint-survival eval. Separate deterministic enforcement results from measured live-model behavior. One optional read-only MCP integration (e.g. local docs server) with the same validation/permissions/auditing; app works with MCP disabled.
**Acceptance:** mock eval runs at zero API cost, results inspectable and reproducible; MCP enabled and disabled paths tested.

### M8 — Polish + clean-checkout verification
Finish Start Run, Live Timeline, Compare screens. Flagship demo (2 minutes): payment-notification service sends duplicate alerts when two workers process the same event; user wants exactly one alert per event, compatibility with the existing event format, no edits to legacy/. Reproducible checkpoint after the failing concurrency test is identified; try two continuations. Ship one-command mock demo, env template, lockfile, live-model setup, architecture diagram, concise README, code walkthrough (first function to read for harness, orchestrator, router, worker, context manager, constraint ledger, evaluator), explanation of dev resume (PROJECT_STATUS.md) vs runtime resume (checkpoints). Verify from a clean checkout: build, typecheck, tests, e2e demo; empty-folder + existing-repo tasks, provider pinning, permission denial, worker restart, rollover, constraint enforcement, both comparison modes, startup without API keys.
**Acceptance:** clone → documented command → demo → forced rollover → compare two continuations, with no code and no API credits.

### M9 — Provider connections, account sign-in, free-tier models
(Added 2026-12-05 at the user's request; full text kept here as the contract.)

One connection rule for every provider: API keys plus any officially supported account sign-in that authorizes model inference. Keys can be added during setup or later (incl. OpenAI and Anthropic). Without a key: offer an already-authorized account connection; otherwise the provider's official sign-in when available; otherwise a direct link to the key-creation page and a field to save the key. Keep the task, provider and checkpoint intact while connecting; resume from the checkpoint once connected. With both a key and an account connection, the user chooses a default; adding a key later preserves the account connection. Never silently change provider, model or billing method.

Per provider, after checking current official docs (links + verification date recorded):
- **OpenAI:** "Continue with ChatGPT" and "Use an OpenAI API key". Implement the official plan-authorization flow if Runback qualifies; verify inference permission; identity-only sign-in leaves inference disabled; distinguish ChatGPT plan usage from API-key billing.
- **Anthropic:** API key. Check account-based inference options for this kind of local app; implement personal-subscription inference only if supported; if the supported flow is "Link your Claude organization", use that label, explain who pays, show it only when registration/eligibility are met. API-key setup stays independent.
- **Google Gemini:** GEMINI_API_KEY (https://aistudio.google.com/apikey) and "Continue with Google" via the documented Gemini API OAuth flow for local apps; document OAuth client, consent, API enablement, project setup; identify the quota/billing project; verify API authorization before "ready". Pick a current tool-calling model with a documented free tier; check billing status where possible; a login or a free-tier listing alone doesn't prove a request is free.
- **Groq:** GROQ_API_KEY (https://console.groq.com/keys); a current tool-capable free-plan model from a U.S. or other non-Chinese developer (check OpenAI gpt-oss); show developer and host. Third-party account authorization only if documented; otherwise "Open Groq Console to create a key" + key field (opening the console alone leaves the connection pending).
Model IDs, context limits, tool capabilities and pricing stay configurable. If Gemini or Groq no longer qualify, document it and offer one verified alternative.

Cost and status: Settings and pre-run show provider, model, connection method, billing basis (subscription allowance, verified free API tier, paid API usage, unknown). "Free API usage only" excludes paid and unverified connections; subscription-backed usage is a separate opt-in. Expired credentials, denied consent or exhausted quota → checkpoint + choices (reconnect, add a key, wait, explicit switch); a free-tier failure never triggers an automatic paid retry. Credentials/tokens in protected backend storage, never in prompts, logs, exports or Git.

**Acceptance (automated, mocked providers; live checks opt-in):** zero-credential first launch + mock demo; missing key → supported sign-in → authorized inference; identity-only sign-in, denied consent, expired credentials, unavailable app registration; key-only provider → setup page → key added → original task resumes; adding OpenAI/Anthropic keys later keeps connections and runs; Gemini and Groq each request a tool, get the result and continue through the harness; quota exhaustion keeps the checkpoint with no duplicate tool execution, provider switch or paid fallback; existing settings and credentials survive the upgrade. Report locally-passed vs real-account-verified paths separately. Update README, env example, provider setup guide, PROJECT_STATUS.md; finish with a provider table (key / account only / neither). Stop after M9.
