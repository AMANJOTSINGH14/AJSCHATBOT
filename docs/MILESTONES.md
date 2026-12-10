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

### Milestone 10 — Chat context across turns: model-aware history + portable rolling summary

Requested by the user on 2026-12-05 (after M9). Replace the fixed "last 8 turns / 12,000 characters" follow-up context with history sized for the model that actually answers, plus ONE persistent rolling summary per chat that any model can reuse (e.g. GPT summarizes turns 1–20, Claude answers 21–24, Gemini on turn 25 receives the saved summary + turns 21–24 verbatim + the new message, with zero summary calls when that fits, also after a restart).

Requirements (full text from the user's request):
1. Size the real request for the receiving model and connection: context window, output reserve, any smaller run budget; count instructions, pinned rules, tools, role context, summary, recent history and the new message. The current message and pinned rules stay verbatim. History stays separate from the task so in-run rollover doesn't copy the transcript again.
2. Send everything when the summary + uncovered turns fit (twelve short turns survive). When tight: keep the newest complete turns verbatim, compact the oldest contiguous group, leave room for progress, recheck before each provider call, keep bounded recovery for provider-reported overflow.
3. One portable summary per chat (backward-compatible migration), stored under the stable chat root with the last fully covered turn. Originals untouched. Each update = previous summary + only the newly covered turns. Keep user decisions, reasons, later corrections, open questions, exact identifiers; user decisions distinct from assistant suggestions; pinned rules carried separately from the authoritative rule store; summaries/quoted history are conversation data with their original authority.
4. Budget the summary request itself (instructions + output allowance). Already-full windows: summarize an older portion separately first; several chunks in order; a single oversized turn (code, Unicode) without silent drops or marking a partly processed turn covered. Mandatory input alone too large → clear, actionable error; chat preserved.
5. Summaries use the run's authorized model, pinned connection, disclosure policy and spend controls; count calls/tokens/cost; check cancellation and remaining budget before each call; save summary + coverage atomically after validation; reject empty/truncated summaries; stale workers can't overwrite newer coverage; no provider calls inside SQLite write transactions; reuse completed work on retry; unknown outcome of a crashed paid call follows the existing recovery policy and is surfaced; bounded retries; the last valid summary is always preserved.
6. Same behavior for Just chat, project chats, immediate follow-ups, queued messages, same-model continuations and model switches; queued context built against the actual preceding turn at dispatch; existing chats without a summary, interrupted turns and old records supported; chats and comparison branches isolated; no full-transcript rescans on ordinary follow-ups; timeline metadata explains reuse, compaction, coverage and token usage without message contents.

**Acceptance (deterministic mock providers with small windows, outbound requests and call counts captured):** twelve short turns fit with zero summary calls; smaller destination window and an already-full equal window both fit with output room; a third model reuses the saved summary after restart with every uncovered turn exactly once and in order; a later correction supersedes an earlier decision, a pinned rule and the latest exchange survive verbatim; oversized historical turns, oversized mandatory input, interrupted replies, queued sends and legacy chats have explicit tested outcomes; concurrent updates, cancellation, a failed summary call, provider overflow and insufficient budget preserve valid coverage and history; separate chats never share summaries; summary calls appear in usage totals; a model switch that already fits adds no summary charge. Run focused tests, `npm run typecheck`, `npm test`, `npm run e2e`.

### Milestone 11 — Optional LLM review of file changes + practical file-edit safeguards

Requested by the user on 2026-12-05 (after M10). Keep the normal workflow fast: targeted edits and new files need no extra model call and no approval prompt beyond the user's write policy.

1. Two ways to request a review. (a) A per-message "Review before saving" toggle next to Send for project turns that save files automatically (Empty folder), off by default, carried with a queued message; if the turn changed files the review runs before publishing; Fail / Uncertain / review not completed → nothing is saved, the changes stay in Proposed changes and the user decides (save or keep unsaved). (b) A "Review changes" button next to Proposed changes after the reply: reviews that turn's stored diff and original request, read-only, shows the saved verdict when that exact diff was already reviewed, no duplicate calls on double-click or reload. Skipped for Just chat and turns without file changes. The Team reviewer's result is reused when it reviewed the final diff; a diff changed by the repair round is reviewed again before publishing.
2. The judge: a fresh, tool-less request with the original instruction, the actual diff, the agent's final reply and the recorded check results; Pass / Fail / Uncertain with a short explanation pointing at files in the diff (requested change happened? unrelated content changed? reply matches the evidence?). Shown beside the diff. A Pass never overrides a failed automated check or a save conflict. Run's own model + authorized connection; counted in the turn's calls/tokens/cost and spend limit; no review call unless the user asked for one.
3. write_file creates files; on an existing file it returns a recoverable error (re-read, use edit_file). Deliberate whole-file replacement = replace_file through the approval flow. Empty-folder publishing keeps the turn-start snapshot + conflict check (user's version kept, conflict named, agent's version in Proposed changes), also after an approved review or a delayed save.

**Acceptance (mocks):** unrelated NOTES.md rewrite caught; one-word replacement passes; default Direct run makes zero judge calls; post-reply review never changes files on disk; a valid Team review is reused; a VS Code edit made during the run survives even when the judge passes. Focused tests, `npm test`, `npm run typecheck`; results recorded in PROJECT_STATUS.md.
### Milestone 12 — Portable chat context

Export a bounded, readable Markdown brief through the latest turn, using the saved summary and newer conversation. Import it as background for a new chat, subject to that chat's model budget and permissions. Verify freshness, compactness, isolation and round trips with mocks.

Requirements as implemented (user prompt, 2026-12-05): three visible buttons — **Export context** (download a compact Markdown snapshot through the moment of the click, pasteable into any AI chat), **Import context** (choose an exported file, preview it, attach it as background to the open chat, including a new empty chat, keeping messages and draft), **New chat with import** (one click: an independent new chat with the current snapshot loaded, empty composer, original chat kept). Least work: a current saved summary that fits → zero calls; newer turns → saved summary + only those turns; too long → the existing compactor with the chat's model, connection and spend limit; repeated exports of the same state reuse the result; a reply still running → the request is included, its reply labelled pending, and refreshed once it finishes. Preserve goal, current decisions + reasons, exact constraints/identifiers, verified results, open questions, next agreed step; user decisions vs assistant suggestions; a later correction supersedes only what it changes; a question is not a decision. The receiving model's budget decides how much it gets; the snapshot is loaded once as background, never the source transcript; imported context survives reloads and later compaction; credentials never exported.

### Milestone 13 — Hosted Gmail accounts and private chat workspaces

Use verified personal Gmail accounts for hosted signup and login. Give each account private persistent chats, context and preferences. Use operator-configured models with per-account limits and a service spending cap. Preserve local installations and unassigned history. Verify two-user isolation, logout, restart, budget reservations and context transfer using mocks.

Milestone 13 completion (user request, 2026-12-05): simple email + password sign-up / sign-in / sign-out (Google optional, off unless a client is configured); the admin (first account, or RUNBACK_ADMIN_EMAIL) sets each person's daily spending limit, requests per minute, allowed models and access on /admin, enforced on every message and model call; people use the operator's keys without seeing them; per-account private workspaces as before; `npm run hosted:local` preview at http://localhost:5319; spending reservations sized from the actual request, released on clear provider rejections, estimated when counts are missing; optional free models.

### Milestone 14 — Image and PDF attachments

Attach an image or PDF to a new message or follow-up, including queued messages. Deliver it to the selected compatible model through the existing account, billing and disclosure controls. Verify provider payloads, validation, private storage and the composer without using live credentials.

### Milestone 15 — Cost-aware Auto routing

Score each message locally (light / standard / heavy) and let Auto pick the cheapest eligible model of that tier for the user, with an Economy / Balanced / Best quality preference. Re-route every turn of an Auto chat, moving down a tier only after the prompt cache has likely expired. Add model cards, a per-turn routing badge, an outcome log, cached-token pricing and Claude prompt-cache markers. For Auto runs only: same-tier failover on retryable provider failures (call timeout, circuit breaker), one-click retry on a stronger model with optional capped automatic retry, and a single short small-model call when the rules find no signal at all.

**Acceptance (mocks):** labelled difficulty examples; tier, preference, stickiness and $0-for-you choices; tie-breaker called only when unsure and skipped safely; failover continues from the checkpoint and never for a manual choice or quota pause; breaker and timeout; escalation offer and approval; automatic-retry cap; outcome log; Claude cache markers. Focused tests, `npm test`, `npm run e2e`; results in PROJECT_STATUS.md.

### Milestone 16 — Memory across chats

Remember the user across chats: one short, editable entry per fact in SQLite, in categories (About you, Response style, Coding, Work & goals, Learning, Interests & hobbies, Food & lifestyle, Tools & setup, Other), plus project memory scoped to one project. Response style + About you go with every chat; the categories a chat's first message needs are frozen into its system prompt (refreshed only on an explicit remember/forget or a manual edit, so the provider's prompt cache keeps working); categories a later message needs go with that message only. Category selection is local and deterministic. After the reply, a local filter decides whether one small-model call is worth it; that call answers strictly ADD / UPDATE(id) / DELETE(id) / NOOP against the current entries (UPDATE moves the old entry to History). Explicit "remember / forget" is applied locally before the reply. Past-chat search: SQLite FTS5 (porter stemming, bm25, stopword-free OR query), on a recall question or through the `search_past_chats` tool (offered only when there are earlier chats to search); results go with the message, never the cached prefix. Settings → Memory (edit, delete, add, History, pause, reset, switches), Incognito for a new chat, a note under each reply (used, saved + Undo, searched + links). Hosted: memory private per person; the admin can turn it off.

**Acceptance (mocks):** deterministic category selection; caps; frozen system block byte-identical across turns and refreshed only by explicit/manual changes; late categories in the message only; filter skips questions and requests; extractor contract and strict parsing; UPDATE → History → Undo; secrets never saved, sensitive only on request; incognito and pause; project scope; recall search vs an unrelated question; tool search; reset; hosted isolation and admin switch. Focused tests, `npm test`, `npm run e2e`; results in PROJECT_STATUS.md.

### Milestone 17 — Runback in VS Code: the safe core loop (COMPLETE 2026-12-08)

**Goal.** Chat with Runback from a VS Code sidebar about the open folder, review the agent's changes in VS Code's own diff view, and apply them without ever overwriting your work, while always showing exactly what was tested.

**Needs.** The Runback server and worker running (`npm run demo`), Node 18.18+ installed, Docker for commands and checks (without it: file edits still work, commands are refused, results say "Not tested").

**A. Connection and security**
- On start, the server writes `<data dir>/engine.json` (port, pid, random 32-byte token, start time) and deletes it on a clean exit.
- Every `/api` request: Host must be localhost / 127.0.0.1 / [::1] (403 otherwise, blocks DNS rebinding); an Origin header, if present, must be a loopback http origin (403 otherwise, blocks other websites).
- New `/api/editor/*` routes require `Authorization: Bearer <token>` (401 otherwise). Existing routes keep working for the web app as today; the extension sends the token on every call.
- The webview never sees the token: all network calls go through the extension host. Strict Content-Security-Policy (no remote code, nonce scripts).
- Panel states: Connected / Not running → **Start Runback** opens a visible VS Code terminal with `npm run demo` (setting `runback.enginePath`; default: the repo the extension lives in). No hidden background process.

**B. Chat panel (one folder: the first workspace folder)**
- Activity-bar view "Runback": this folder's editor chats, open one, new chat, send, Stop, queued messages (existing queue).
- Model picker: Auto + available models from `/api/config`; before sending, the route preview (model, why, estimated first-call cost) from `/api/route/preview`.
- Context chips with an estimated token count (same ~3.5 chars/token estimate as the engine) and × to remove: Selection and Active file (added automatically when present), Problems (errors + warnings in open files, at most 50), Git changes (`git diff HEAD`, capped at ~8k tokens). Chips go with the message as clearly labelled blocks.
- Unsaved files when sending: "Save all and send" or "Send anyway (the agent sees the saved versions)".
- Replies render with the web app's `ChatAnswer` (reused React component).

**C. Each turn starts from a frozen snapshot of your saved files**
- At turn start (in the worker, so edits made while a message was queued count), the folder is copied into the turn's own baseline and workspace. Git repos: only files `git ls-files --cached --others --exclude-standard` lists (so `.env`, `dist/`, etc. are excluded when ignored); other folders: today's rule (skip `.git`, `node_modules`). Each turn's baseline is never changed afterwards.
- Carry forward, per file the previous turn changed and you neither applied nor discarded: your file still equals the previous baseline → the agent's version is carried into the new turn; your file equals the agent's version → already applied; otherwise → dropped, and the reply says which files and why. Never merged.
- Event `editor_snapshot`: files, bytes, milliseconds, carried, dropped. The panel warns before sending when the folder has more than 2,000 files (measured on this PC: a full copy of 1,000 files ≈ 1.5 s, 5,000 files ≈ 26 s; two copies per turn).
- Files the agent creates in ignored paths (e.g. `coverage/`) are not offered for Apply.
- Editor chats take no per-step checkpoints (each re-hashes the whole copy); "Compare from here" is unavailable for them until M19.

**D. Review and Apply (the contract)**
- Changes list: added / modified / deleted, "from an earlier turn" (carried), binary. Click → `vscode.diff` of your file ↔ the agent's version (read-only virtual document). For a conflict: two diffs, "Agent's change" (baseline ↔ agent) and "Your change" (baseline ↔ yours).
- Apply (all or selected), per file, comparing against the turn's frozen baseline (line endings ignored when comparing):
  - Modified text file: the live editor text (unsaved text included) or the disk file equals the baseline → goes into ONE text-only `WorkspaceEdit` (VS Code applies text-only edits all-or-nothing; Ctrl+Z offers to undo the whole Apply). Equals the agent's version → "already applied". Anything else → **conflict: not touched**.
  - Added file: path doesn't exist → created in its own separate edit; same content exists → already applied; different content → conflict.
  - Deleted file: unchanged since the baseline and not open with unsaved changes → deleted in its own separate edit; otherwise conflict.
  - Binary or non-UTF-8 file: listed, never applied (path to the agent's copy shown).
  - Order: the text batch first (if it fails, nothing changed and Apply stops), then creates and deletes one by one, each reported.
  - Files that were saved before Apply are saved after it; files with unsaved changes stay unsaved.
  - No automatic merge and no conflict markers, ever (Auto Save would write them to disk).
- Discard (file or all): removed from the list and not carried into the next turn.

**E. What was tested vs what you have**
- When the run's final checks execute, the worker records the tested fingerprint (path → sha256 of every file in the workspace at that moment) with the check results.
- Badge: "Not tested (no checks ran)", "Checks passed / failed on the agent's version", and after Apply: "Your saved files match what was tested" or "Your files differ from what was tested in N files: …". Unsaved editors are named and not counted ("save to include them").
- **Re-run checks on my files**: a check-only turn in the same chat (no model, $0): a frozen snapshot of your saved files → the checks Runback detects (today: Node `npm test`) in Docker → Passed / Failed / Not run, with its own fingerprint. No checks found → "Not tested", never "passed".

**F. Progress and status**
- While a reply runs the panel polls a new light endpoint every 700 ms (events after a sequence number, status, model, cost, heartbeat age, start time; no diffing), shows the steps as they happen and an elapsed timer ("Waiting for <model>… 14 s").
- No worker heartbeat for 10 s (the engine's own stale threshold) → "The worker may have stopped" with Stop and Retry.
- Status bar: connection, model + why Auto chose it (tooltip), this turn's cost and the chat total, Docker available or not.

**Engine additions.** Schema v19 (`editor_chats` (root, folder), `editor_discards`, `runs.editor_snapshot`, `runs.check_only`, tested fingerprint in the run's report); routes under `/api/editor/*`: create chat, list chats for a folder, folder info (file count, size), changes, file content (baseline / agent), discard, progress, compare folder with the tested fingerprint (dirty-buffer hashes sent by the extension), re-run checks. Mock model `mock-editor-v1` (scripted, $0): edits the file named in the message, optionally slowly so a test can edit at the same time, then runs `npm test` if present.

**Not in M17:** incremental sync with frozen baselines (M18), live push + word-by-word streaming (M18), Compare from here / retry on a stronger model / second opinion / apply by hunk in the editor (M19), locks in the editor + checkpoint timeline (M20), quick fixes, terminal chip, automatic engine start, packaging (M21), three-way merge, multi-root workspaces, Remote/WSL, hosted mode.

**Acceptance**
1. Connection: right token → Connected; wrong or missing token on `/api/editor/*` → 401; foreign Host → 403; foreign Origin → 403; web app unchanged; Start Runback opens a terminal.
2. Snapshot: a follow-up sees your saved edits made since the previous turn (also while queued); git-ignored files are not copied; timing event recorded; >2,000-file warning shown.
3. Carry forward: unapplied agent change in A + your edit in B → the next turn has both; your edit in A → the agent's A change dropped and reported.
4. Clean Apply: all text files changed in one edit; one undo restores them all; previously saved files saved.
5. **Key test:** while the agent works on `app.js`, edit `app.js` and leave it unsaved; press Apply all → your unsaved text is untouched and the file shows as a conflict with both diffs; the other files are applied; the badge names exactly what was tested and how your files differ.
6. Same as 5 with Auto Save (afterDelay) on: the agent's text never reaches that file on disk.
7. New/deleted files applied separately; existing path or edited file → conflict, untouched.
8. Binary file listed, not applied.
9. Full Apply → "match what was tested"; partial Apply → "differ in N files" → Re-run checks → result with its own fingerprint; a project without detectable checks → "Not tested".
10. Progress within 0.7 s; elapsed timer; worker killed (`rs`) → warning within ~10 s; Stop works.
11. Status bar shows model, reason, turn and chat cost, Docker state.
12. No regressions: `npm run typecheck`, `npm test` (with Docker), `npm run e2e`.

**Tests to run:** engine tests (vitest; real Docker for checks); pure extension logic (apply decisions, line endings, chips); VS Code integration tests with `@vscode/test-electron` (downloads a VS Code test build into the git-ignored `.vscode-test/`) for 4–8 including the unsaved buffer and Auto Save; a manual run in the Extension Development Host with `mock-editor-v1`, with screenshots. Anything that can't run is reported as not verified.

**Result (2026-12-08).** All 12 acceptance checks verified (details and the exact commands in [VSCODE.md](VSCODE.md#tests) and PROJECT_STATUS.md). Acceptance 4 holds as written: in VS Code 1.149.1 one Ctrl+Z undid the whole two-file Apply, with no dialog. Not covered by an automated VS Code test: deleting a file (the rule is unit-tested), the >2,000-file warning in the panel, and the Auto reason in the status-bar tooltip.

**Known limits to document:** practical up to ~2,000 files until M18; checks are Node-only; one folder; UTF-8 text only; needs a running Runback on this computer; other programs running as you can read `engine.json` (as they can read `.env`); no streaming yet.

### Milestone 18 — VS Code: bigger folders and live replies (COMPLETE 2026-12-09)

**Goal.** A turn in a 5,000-file folder starts in a few seconds instead of ~9 s, the Changes list and the "what was tested" record stop re-reading every file, and the reply appears in VS Code while the model is still writing it.

**A. Incremental snapshots with frozen baselines**
1. Every turn still gets a complete, frozen baseline. Files you haven't changed since the previous snapshot of the same folder are hard links to that snapshot's baseline file (no copy). "Unchanged" means the same size, modification time, change time and file id as when that snapshot copied it, and not modified within 2 s of that snapshot (racy timestamps are always copied). Anything else, or a link that fails (another drive, link limit), is copied. Links only ever join Runback's own baselines, never your folder.
2. The workspace (what the agent edits) is always a real, independent copy, made from the baseline in parallel, so baseline and workspace are identical at the start even if you save during the snapshot.
3. A manifest next to each baseline (path → content key + your file's stat) and workspace (path → content key + its own stat). Baseline keys come from the manifest (nothing writes to a baseline after its snapshot); workspace files are re-hashed only when their stat changed. Used by Changes, carry-forward and the "tested" fingerprint. Turns made before M18 have no manifest and are hashed as before.
4. Nothing writes to a baseline anymore: "does it fail on the original code too?" runs on a scratch copy of the baseline.
5. Before/after times measured at 1,000 and 5,000 files on this PC; the panel's large-folder threshold is set from the measurement.

**B. Live replies**
1. `CallOptions.onText`: adapters that stream pass text pieces as they arrive. OpenAI (ChatGPT plan, already streamed; API key: streamed when someone listens) and Anthropic (SDK stream) stream; Gemini and OpenAI-compatible (Groq) still return the whole reply at once, unchanged. The scripted mocks stream so it is testable at $0.
2. The worker keeps the in-progress text of the current model call (throttled, at most ~4 writes/s) and clears it when the call ends.
3. `GET /api/editor/runs/:id/stream` (Server-Sent Events, same bearer token): new events in order (with ids, so a reconnect with `Last-Event-ID` resumes without duplicates), the in-progress text, and status; a heartbeat every 15 s; ends when the run is finished.
4. The extension uses the stream and falls back to polling when it fails (proxy, older engine). The panel shows the reply text growing.

**Acceptance (mocks, $0):**
1. Second turn in an unchanged folder: baseline files are hard links (same file id) to the previous baseline; a file you edited between turns is a separate copy with your new content.
2. Editing a workspace file never changes any baseline.
3. Racy files (saved within 2 s before the snapshot) are copied, not linked; a failing link falls back to a copy.
4. Changes, carry-forward and tested fingerprints match the M17 results on the same folders, with and without manifests; a same-size edit in the workspace is still detected.
5. The pre-existing-failure check never writes to the baseline.
6. Measured times recorded in PROJECT_STATUS.md and docs/VSCODE.md.
7. Stream: a mock reply arrives in more than one piece and the events in order; reconnect with `Last-Event-ID` gives no duplicates; wrong token → 401; the stream ends when the run finishes. OpenAI and Anthropic deltas are tested against fake HTTP streams.
8. Extension: shows live text from the stream; with the stream endpoint failing, polling still finishes the run (VS Code integration test).
9. `npm run typecheck`, `npm test`, `npm run ext:test`, `npm run e2e`. Live providers unverified unless the user approves paid calls.

**Result (2026-12-09).** All acceptance checks pass with scripted models and fake provider streams ($0): `npm run typecheck`; `npm test` 423 passed / 4 skipped (the opt-in live tests), with new `tests/snapshotSync.test.ts` (6), `tests/editorStream.test.ts` (2) and 4 streaming tests in `tests/adapters.test.ts`; `npm run ext:test` 16/16, including the two new stream tests (the panel showed 11 growing text updates: "Listing ", "Listing the ", …); `npm run e2e` 10/10. Measured times are in [VSCODE.md](VSCODE.md#faster-turns-for-bigger-folders-milestone-18). Only VS Code chats ask providers to stream; web-app runs send the same requests as before. Not verified: streaming against the live OpenAI and Anthropic APIs (needs paid calls).

### Milestone 19 — VS Code: try another model, retry stronger, second opinion, apply part of a file (COMPLETE 2026-12-09)

**Goal.** From a finished turn in the VS Code panel: see what another model would have done with the same message from the same files and keep the better result; retry a failed turn on a stronger model in one click; ask a different model to review the changes; apply only some of a file's changes.

**A. Try another model (compare in the editor)**
1. "Try with…" on the latest finished agent turn runs the same message, with the same chat history, on another model as an *alternative* of that turn (not a new chat turn). It starts from exactly that turn's starting files: the turn's frozen baseline (hard-linked) plus the same carried-forward changes, even if your folder changed since. The original turn is never touched.
2. The panel lists the turn and its alternatives: model, status, checks verdict, files changed, cost. Each alternative's changes open in VS Code's diff view like the turn's own.
3. "Use this version" makes an alternative the turn's result. Changes, Apply, carry-forward into the next turn, "what was tested" and the next message's chat history then follow it. You can switch back. Not allowed while a reply runs, and only for the chat's latest turn.

**B. Retry on a stronger model.** After failed checks or a failed turn, the panel shows the engine's existing offer (M15): which stronger connected model, the typical cost, and the most the first call could cost. One explicit click starts the retry as the next turn. No offer is shown for scripted models; the reason is given.

**C. Second opinion.** "Second opinion" asks a model you pick (default: a connected model other than the turn's own) to review the turn's changes. It is read-only and uses the M11 review. Only that model's provider receives the diff; picking it is your consent for this one review. The panel shows the verdict, explanation, notes and cost. The same model on the same diff returns the saved result; a different model is a new review. Scripted models use the mock judge.

**D. Apply part of a file.** "Apply part…" lists the file's change blocks (hunks). Applying some of them writes exactly the turn's starting version plus those blocks, keeping the file's line endings. It follows the same safety rule as Apply: only when the file on disk is still the turn's starting version and has no unsaved edits. One Ctrl+Z undoes it.

**Acceptance (mocks and fake provider HTTP, $0):**
1. An alternative starts from the original turn's starting files (also after you changed the folder), runs the same message on the chosen model, and leaves the original turn unchanged.
2. Alternatives are listed with status, verdict, files and cost; their diffs open.
3. "Use this version": Changes, carry-forward, tested and the next turn's history follow the alternative; switching back works; refused while a reply runs.
4. Retry on a stronger model on an editor chat with fake provider HTTP: offer shown with costs; one click starts the next turn on the stronger model; scripted models say why there's no offer.
5. Second opinion: reviewer chosen; only its provider receives the diff; result shown; same reviewer reuses the result, another makes a new one; nothing is written to any file.
6. Apply part: exact result for a subset of hunks (LF and CRLF); refused for a file you changed or have unsaved; one undo restores it.
7. `npm run typecheck`, `npm test`, `npm run ext:test`, `npm run e2e`. Live providers unverified unless the user approves paid calls.

**Result (2026-12-09).** All acceptance checks pass with scripted models and fake provider HTTP ($0): `npm run typecheck`; `npm test` 432 passed / 4 skipped (the opt-in live tests), with new `tests/editorOptions.test.ts` (5) and 4 hunk tests in `tests/vscodeRules.test.ts`; `npm run ext:test` 18/18, including Apply part and Try with / Use this version / Switch back / second opinion; `npm run e2e` 10/10. Added while building: a try belongs to its turn's chat for memory (incognito, no second "remember", no extra memory call), a try's approval requests show on its row, Stop ends a try, and a stopped try can't be used. A new scripted model, `mock-editor-alt-v1`, gives a second, different version at $0. Not verified: retry and second opinion against the live providers (needs paid calls).

### Milestone 20 — VS Code: locks you can see, a checkpoint timeline and rewind (COMPLETE 2026-12-09)

**Goal.** Protect files from the agent with a lock you can see in VS Code, and go back in time safely: see where every message started, compare that with your files now, put files back the way they were, or start a new chat from that point.

**A. Locks**
1. "Lock for the agent" on a file or folder: Explorer right-click, the editor tab's menu, the command palette, or the panel. A lock belongs to the folder: every VS Code chat in it, every later turn and every try of a turn. Locks are stored in Runback's database, never in your folder.
2. Each turn gets the folder's current locks as enforced rules in its constraint ledger (source "lock"), enforced like M5 rules: file tools are denied, Docker mounts are read-only, a change made by a command is reverted, and the independent "unchanged" check runs. Locks are not copied from turn to turn like the rules in your messages, so removing a lock takes effect at the next turn. A lock added while a reply runs applies from the next turn (the panel says so). Locks don't make Auto choose a stronger model and don't force checks on a turn that changed nothing.
3. Visible in VS Code: a lock badge and a greyed name in the Explorer (files inside a locked folder too), and a banner at the top of a locked file's editor with Unlock. Paths protected by the open chat's own enforced rules ("Do not edit legacy/.") get the same badge, with the rule as the tooltip.
4. The panel lists the folder's locks (Unlock each, "Lock a file or folder…") and the open chat's rules (enforced or advisory).
5. Protected files never receive agent changes. The next turn doesn't carry an earlier unapplied change into a locked or rule-protected file, and says why. Apply and Apply part skip a locked file and explain how to apply it (unlock it first). The Changes list tags it.

**B. Checkpoint timeline and rewind**
1. Each turn froze your saved files when it started (its baseline). The panel's Timeline lists these checkpoints, newest first: "Before message N", time, the message, model, result, cost and the number of tries. A turn whose files are gone or not yet copied is listed as unavailable.
2. "Compare with now" shows the files that differ between that checkpoint and your folder now: changed, new since, deleted since. Each opens in VS Code's diff view (the checkpoint next to your file).
3. "Rewind files…" lets you pick files (all by default) and puts them back exactly as they were at that checkpoint, after a confirmation that lists them. Files new since are deleted; files deleted since are recreated. Text files change in ONE edit, so one Ctrl+Z undoes it. A file you have unsaved edits in is skipped, never overwritten. The chat itself doesn't change.
4. "Branch from here" starts a new VS Code chat whose background is the conversation before message N (Milestone 12's context export, cut at that message, secrets redacted). Message N is put in the input box to edit, and you can also rewind the files to that checkpoint. The original chat is kept unchanged.

**Acceptance (scripted models, $0):**
1. Locks: add, list and remove per folder; invalid paths (absolute, `..`, empty) are refused; matching ignores case; a folder lock covers everything under it.
2. A turn in a folder with a lock: the ledger has the lock as an enforced rule; the agent's edit to the locked file is denied and recorded; Changes don't include it.
3. After Unlock the next turn has no lock rule, while the rules in your messages still carry.
4. An earlier unapplied change to a file locked since isn't carried into the next turn (dropped with the reason). Changes of a finished turn tag a file locked since; Apply and Apply part skip it.
5. Timeline: one checkpoint per turn (tries of a turn are not checkpoints). Compare with now lists changed, new and deleted files correctly. Rewind restores exact content (LF and CRLF), deletes new files and recreates deleted ones, and skips unsaved files; one Ctrl+Z undoes the text part.
6. Branch: the new chat's imported context covers exactly the messages before N (none for message 1); the original chat is unchanged.
7. VS Code: the Explorer badge and the editor banner appear and disappear with lock and unlock; the panel's Locks and Timeline work (integration test).
8. `npm run typecheck`, `npm test`, `npm run ext:test`, `npm run e2e`. Live providers unverified unless the user approves paid calls.

**Result (2026-12-09).** All acceptance checks pass with scripted models ($0): `npm run typecheck`; `npm test` 437 passed / 4 skipped (the opt-in live tests), with new `tests/editorTimeline.test.ts` (5); `npm run ext:test` 20/20, including the two new tests for locks and the timeline; `npm run e2e` 10/10. Also fixed while building: a chat export now uses the reply of the version in use for a turn whose other version you chose (Milestone 19). Not verified: the live providers, and a branch from a long chat whose earlier conversation a real model must condense first (the existing Milestone 12 worker path, tested there with the scripted summarizer).

### Milestone 21 — VS Code: quick fixes, the terminal chip, automatic start, packaging (COMPLETE 2026-12-10)

**Goal.** Fix a reported problem in two clicks on the cheapest model that fits, attach what your terminal printed, have Runback start by itself, and install the extension like any other (a .vsix) instead of running it from the repository.

**A. Quick fixes ("Fix with Runback")**
1. On an error or warning in a file of the folder, VS Code's Quick Fix menu (the lightbulb, or Ctrl+.) offers "Fix with Runback". It starts a new chat with a message naming the problem (file, line, message, source and code) and the numbered lines around it. The usual chips aren't attached: the message carries its own context.
2. On Auto, a quick fix counts as light work: the cheapest eligible light model, with the reason in the routing explanation and no tie-breaker call. A model you picked is used as is.
3. Nothing changes until you press Apply. The usual Changes, Apply rules, checks and "Retry on a stronger model" apply.

**B. Terminal chip**
1. With VS Code's shell integration, the last command run in a VS Code terminal (in this folder, or with no known folder) is offered as a chip: the command, its exit code and the end of its output, with escape codes removed, cut to about 4,000 characters, and with its token estimate. It's attached by default when the command failed in the last 10 minutes. Otherwise it's one click away. You can remove it like any other chip.
2. Without shell integration (some shells), there's no terminal chip. Nothing else changes.

**C. Automatic start**
1. When the panel finds no running Runback and knows Runback's folder, it starts the server and the worker in the background (no terminal window) with Node.js from PATH, and connects. Their output goes to the "Runback" output channel. Setting `runback.autoStart` (on by default).
2. If the port is taken, it retries once on a free port. Runback started this way stops when this VS Code window closes; a reply that was running continues at the next start, as after a worker restart. A Runback you started yourself is never stopped.
3. If Node.js is missing or too old, or the server can't start, the panel says why and still offers Start Runback (terminal) and Where is Runback?.

**D. Packaging**
1. `npm run ext:package` builds `vscode-extension/runback-<version>.vsix` with only the built extension, the panel and its icon: no sources, tests or data, and no new dependencies.
2. Installed into another VS Code with `code --install-extension`, it works from its install folder. It finds Runback through `runback.enginePath` (asked once with Where is Runback?) and starts it automatically.

**Acceptance ($0):**
1. Quick fix: the action appears for a diagnostic in the folder, not for files outside it. Its message names the file, line and problem. On Auto it routes to the light tier with the quick-fix reason and no tie-breaker (engine test with fake connected models). In VS Code a scripted model fixes the file, and Apply works as usual.
2. Terminal chip: escape codes stripped, output cut to the limit, on by default only for a recent failure (unit tests). In a real VS Code terminal with shell integration, the chip shows the command, exit code and output (integration test). If shell integration doesn't start in the test VS Code, that is recorded as not verified.
3. Automatic start: with no Runback running, the installed .vsix starts the server and the worker, connects, renders the panel and runs a scripted turn. Both processes are gone after VS Code closes.
4. Packaging: the .vsix contains exactly the expected files, installs with `code --install-extension` into an empty extensions folder, and is listed as local.runback@0.1.0.
5. `npm run typecheck`, `npm test`, `npm run ext:test`, `npm run e2e`. Live providers unverified unless the user approves paid calls.

**Result (2026-12-10).** All five acceptance items pass. `npm run typecheck` passes. `npm test`: 44 files, 448 passed, 4 skipped (opt-in live). The new `tests/quickFix.test.ts` (11) covers the message, the terminal text, the Node.js check and the zip writer. It also shows that on Auto a quick fix goes to claude-haiku-5-5 (light) with no tie-breaker call, while the same vague message as an ordinary chat makes one. `npm run ext:test`: 22/22 in VS Code 1.150.0, including Fix with Runback (offered in the folder, not outside it; message; scripted fix applied) and the terminal chip from a real PowerShell terminal with shell integration. VS Code's PowerShell integration reports any failure as exit 1, so the test checks "non-zero". `npm run ext:test:packaged` (new) passes every check: the .vsix holds exactly 8 entries (95 KB) and installs into an empty extensions folder as local.runback@0.1.0. With port 51429 taken and no Runback running, the installed extension started the server and worker itself on port 51438, connected, rendered the panel and ran a scripted turn that Apply wrote. Both processes were gone after VS Code closed. `npm run e2e` 10/10. An earlier `ext:test` run failed 5 tests only because Docker Desktop wasn't running after a reboot; with Docker started, 22/22. Live providers are unverified.

### Milestone 22 — Web app: Chat and Code, the Agent picker, VS Code chats in Code (COMPLETE 2026-12-10)

**Goal.** Two separate spaces in the web app, like Claude's Chat and Code: plain chat without project clutter, and a Code space for everything that works on files, your VS Code chats included. Team mode becomes a visible choice where coding happens.

**A. Chat | Code switch**
1. Two icon buttons at the top of the sidebar: Chat and Code. Each space has its own list of chats and its own new-chat screen. Code has its own address (`/code`), so it can stay open in its own tab or window. A chat link opens in the space it belongs to.
2. Chat holds "Just chat" chats only. Its new-chat screen has the model, attachments, Incognito and Import context, but no project chooser and no Agent picker.
3. Code holds every chat that works on files: local folder or repository, sample project, new project, and VS Code chats. Its new-chat screen has the project chooser and the Agent picker. Benchmarks moves to Code.
4. Hosted people (not the admin) get both spaces. Code shows their sample and new projects, and says that linking their own computer arrives with Milestone 23.

**B. The Agent picker (Team mode)**
1. In Code (web) and in the VS Code panel: "Agent: Auto / One agent / Team". Auto lets Runback decide, as today. One agent always uses the direct path. Team always uses planner → coder ∥ test writer → reviewer → at most one repair.
2. It runs wherever the chat runs (this computer's worker for VS Code chats). Each choice says what it costs: Team makes more model calls, and with commands on this computer you may be asked about commands from two agents.
3. In VS Code it applies to new chats and to the next message of an open chat. The turn's routing details say which path ran and why.

**C. VS Code chats in Code**
1. Code lists this computer's VS Code chats grouped by folder, marked "VS Code".
2. Opening one shows its messages, live progress, approvals (Approve / Deny), and the changed files with their diffs.
3. A follow-up sent from the browser runs like one sent in VS Code: a fresh snapshot of the folder's saved files, the chat's model and settings.
4. Apply and Discard stay in VS Code: only VS Code can see unsaved edits, and Apply never overwrites them. The web says so ("Apply in VS Code").

**D. Connection sign**
1. Code shows "This computer's Runback: online / offline". It is online when a worker that runs VS Code chats has sent a heartbeat in the last few seconds. The hosted service's own worker doesn't count, because it never runs VS Code chats.
2. For each folder it shows "VS Code: open / not open": the extension reports the open folder every few seconds while it's connected.
3. If the Runback is offline, sending is off and the reason is shown.

**Acceptance ($0):**
1. Engine tests:
   - the chat list says which space each chat belongs to;
   - presence and the editor-capable worker status, with the hosted worker not counting;
   - a browser follow-up on a VS Code chat takes a new snapshot of the folder;
   - Agent choice "team" is stored on new chats and follow-ups and reaches the strategy decision (reason recorded), and "direct" is honoured;
   - the hosted service serves `/code`, and the admin's code status reads the shared data.
2. Web UI in headless Edge, on a throwaway data folder:
   - `/` shows Chat with only chat chats; `/code` shows Code with code chats, VS Code chats grouped by folder, the connection sign and the Agent picker;
   - opening a VS Code chat shows its changes and "Apply in VS Code";
   - no console errors.
3. VS Code: the Agent picker sends the choice (the run records team); the extension's presence shows the folder as open; `npm run ext:test` passes.
4. `npm run typecheck`, `npm test`, `npm run e2e`.

**Result (2026-12-10).** All four acceptance items pass.
- `npm run typecheck` passes.
- `npm test`: 45 files, 452 passed, 4 skipped (opt-in live).
  - The new `tests/code.test.ts` (4) covers:
    - `/code` vs `/`, and the Code list's grouping;
    - Runback online only with a worker that runs VS Code chats, never the hosted one (`editor_runs`);
    - VS Code open for 30 s after a report, with at most one write per 10 s;
    - the chat list's `space`;
    - a VS Code chat's changes with unified diffs (binary named only; ready / applied / changed);
    - presence and the Agent route need the token;
    - Team set on an open chat and inherited by a follow-up sent from the web (no token), which took a fresh snapshot of the saved files.
  - The strategy reasons recorded:
    - "direct" gives "You chose the direct path";
    - Team gets past the shell rule (this scripted mock then plays one agent and says so);
    - Auto on a VS Code chat gives "Commands run in your shell … one agent".
  - A command waiting for approval in a VS Code chat was approved from the web.
  - `tests/hosted.test.ts`: the hosted service serves `/code`; the admin's `/api/code/status` reads the operator data (offline, because the hosted worker never runs VS Code chats); people get 404.
- Headless Edge, on a throwaway data folder with the built web app: 19/19 DOM checks.
  - Chat lists only the plain chat, with no Agent picker.
  - Code has the Code button pressed, "This computer's Runback: online", the folder group with "VS Code: open", the VS Code chat and the Agent picker.
  - A VS Code chat shows its panel, "Changes · 2 files · Apply in VS Code" and the agent's diff line. Its `/#id` link moves to Code.
  - With the worker stopped: "offline", and the reply box explains why.
  - No console errors from the page (DOM dumps only, no screen capture).
- `npm run ext:test`: 23/23 in VS Code 1.150.0, including the new Agent picker test. Team was saved as the default, sent with a new chat, kept by it, and switched on an open chat. The folder showed as open in `/api/code/status`.
- `npm run e2e` 10/10.
- Not verified:
  - a real team run inside a VS Code chat (the scripted models play one agent; a real one needs paid calls);
  - live providers;
  - hosted people's Code page in a browser (code-reviewed; the route and the 404 are tested).
- The README screenshots predate the Chat | Code sidebar.

### Milestone 23 — Link your computer: every account sees and continues its own Code (COMPLETE 2026-12-10)

**Goal.** Every account, not just the admin, sees the code chats of its own computer on the website. While that computer is on, they can continue them from the browser. The computer's Runback and VS Code do the work with the computer owner's models and keys; the website only shows and relays.

**A. Linking**
1. In Code, choose "Link a computer". The website shows a one-time code, valid for 10 minutes, and its address.
2. In VS Code, run "Runback: Link to Runback web", enter the address and the code, and confirm. The confirmation says what is copied to the website and what the website can do. Choose "View and continue from the browser" or "View only".
3. The computer's Runback keeps the link token in a file only its owner can read, never in SQLite, logs or Git. The website stores only a hash of it.
4. Unlink from the website or from VS Code. An account can link several computers. A computer links to one account.
5. The admin's own Runback (the one the website runs on) is already in Code, so linking it again is refused.

**B. Copying**
1. While linked, the computer's Runback copies its VS Code chats to the account within a few seconds of each change: titles, messages, replies, status, model, cost, progress lines, pending approvals, and changed files with diffs up to a size limit.
2. Secrets are scrubbed with the context-export scrubber.
3. The copy stays readable on the website while the computer is off.

**C. Online sign**
1. The computer's Runback keeps an outgoing connection to the website (long polling over HTTPS). No port is opened on the computer, so it works behind home routers.
2. Code shows each computer as "online", or "offline since …".

**D. Continue from the browser** (online and "View and continue" only)
1. You can send a follow-up, approve or deny, stop, or start a new chat in a folder that computer already has VS Code chats for, with the model and Agent choice.
2. Apply stays in VS Code on that computer.
3. Offline, these buttons are off, with the reason.

**E. Isolation.** Each account sees only its own computers and chats, and the server checks this on every request. People's linked chats never use the admin's model connections.

**Acceptance ($0):**
1. Tests with a hosted service and a separate "laptop" Runback (two data folders):
   - link with a code (expired, reused and wrong codes refused);
   - chats copied, with secrets scrubbed;
   - readable while offline;
   - online/offline sign;
   - follow-up, approval and stop relayed and run on the laptop;
   - View only refuses actions;
   - unlink from either side;
   - another account can't see or act;
   - token hashed on the server, and the token file owner-only;
   - linking the admin's own Runback refused.
2. VS Code: the link command flow against a test hosted service.
3. Headless Edge: Code shows the linked computer, online then offline.
4. `npm run typecheck`, `npm test`, `npm run ext:test`, `npm run e2e`.

**Result (2026-12-10).** All four acceptance items pass with scripted models ($0).
- `npm run typecheck` passes (root and extension).
- `npm test`: 46 files, 455 passed, 4 skipped (opt-in live). The new `tests/link.test.ts` (3) runs a hosted service and a separate "laptop" Runback (two data folders, a real worker):
  - codes: wrong, expired and reused codes are refused; the right one works typed in lower case with a space; a second link is refused while linked;
  - the token: not in the status or in `accounts.sqlite` (or its WAL); `link.json` is owner-only (on Windows its permissions list one entry, the user, full control);
  - copies: a key in a message arrives as `[redacted]` with the diff and progress lines;
  - isolation: another account and the admin get 404 for this computer and its chats; that computer can't be claimed by another account (409);
  - relayed and run on the laptop: a follow-up with Team, an approval (a wrong approval id fails), Stop (cancelled), a new chat (an unknown folder refused; the folder in other letter case accepted on Windows);
  - offline: the copy stays readable and a command gets 409;
  - a restarted laptop resumes the link; an unlink on the website makes the laptop forget it and delete the file; View only → 403 (and the laptop refuses too); an unlink on the laptop removes the website's copies;
  - linking the website's own Runback is refused.
- `npm run ext:test`: 24/24 in VS Code 1.150.0. The new test links through "Runback: Link to Runback web" against a test hosted service started by the runner. A wrong code links nothing. The website's code links, and the token file appears. The website lists the computer online with this folder's chats and a readable copy. Running the command again changes nothing. Unlink removes the file and the website's copy.
- Headless Edge, a hosted service serving the built web app and a separate laptop Runback: 16/16 DOM checks (DOM dumps only, no screen capture):
  - before linking: Your computers with "Link a computer";
  - linked: the computer "online" with its folder and chat; the chat with its diff and the key shown as `[redacted]` (the key is nowhere in the page);
  - after the laptop stops: "offline since 12 s ago"; the chat still readable; sending off with "… is offline (last seen …)";
  - no console errors from the page.
- `npm run e2e` 10/10.
- Fixed while testing: the server crashed at start under `node --import tsx` because it imported the panel's event lines from `vscode-extension/src` (that folder is CommonJS). Vitest hid the crash; ext:test caught it. The event lines now live in `src/core/eventText.ts`, shared by both.
- Not verified:
  - a real deployment over HTTPS through ngrok (tests use loopback http);
  - the consent dialog clicked by hand (the test passes the choice as an argument);
  - live providers;
  - a real team run on a linked computer.
- Known limit: behind a tunnel every visitor has the tunnel's address, so the per-address limits on wrong codes (and on sign-ins) count everyone together (docs/HOSTED.md).

### Milestone 24 — Code runs on your own computer, from VS Code or any browser (COMPLETE 2026-12-10)

**Goal.** Every Code task runs on the person's own linked computer, whether it starts in VS Code or in Web Code, including from a phone. That computer takes the snapshot, reads and edits the files, runs the commands and tests, and calls the models, all with its own Runback settings and connections. The website only relays requests and shows progress, approvals, results and diffs. Builds on Milestone 23.

**A. Where it runs, shown before Send**
1. Web Code's new-chat screen shows **Runs on: <computer>** and the project folder next to Send. With several linked computers, the person chooses one; each shows online or offline. The admin can also choose **This computer** (the one the website runs on), which works as before.
2. The folder is one the computer offers: folders with VS Code chats, folders opened in VS Code with Runback, and the folders in its projects folder. Or it's **New project** with a name, created in that computer's projects folder (VS Code setting `runback.projectsFolder`, default `~/Runback Projects`). The computer checks every folder again, so the website can't name any other path. A folder picked in a browser, on a phone or another device, never becomes a folder on the computer.
3. Agent (Auto / One agent / Team) and the model, from that computer's models. The Agent choice changes the workflow; the work always runs on the selected computer.

**B. Safe file changes**
1. An existing folder works like a chat started in VS Code. The agent works on a snapshot, and you review and apply its changes in VS Code on that computer. Apply keeps edits made meanwhile.
2. A new project: after each reply, its files are saved into the new folder on that computer. A file changed there since the reply started is never overwritten (the Empty folder rule). Afterwards it is an ordinary VS Code chat of that folder.

**C. Unavailable computers**
1. No linked computer (the extension isn't installed, or the computer isn't linked): setup steps instead of a message box.
2. The selected computer is offline, linked View only, or its worker isn't running: Send is off, with the reason.

**D. People's Code is their computer.** The website no longer runs Code tasks for people (the sample and Empty-folder projects that ran on its server with the admin's connections). For them, `/api/runs` takes only Just chat, and a follow-up on an older server-side project chat is refused with the reason. Those chats stay readable. Chat is unchanged. The admin's Code on This computer is unchanged, and the admin can link other computers too.

**E. Isolation.** Each account sees and uses only its own computers, folders and chats. The website and the computer both check.

**Acceptance ($0, scripted models):**
1. Tests with a hosted service and two accounts, each with its own linked "PC": separate data folders, workers, projects folders and command recorders. From each account's browser API:
   - a task in an existing folder with tests, and a new project;
   - commands, checks and file writes happen only on the selected PC (not on the other PC, not on the website);
   - a command approved from the browser runs on that PC;
   - Team reaches the PC's run;
   - the other account can't see or use the PC or its folders;
   - the PC refuses a path it doesn't offer, and a project name that is a path;
   - offline is refused;
   - people can't start server-side Code tasks.
2. Headless Edge at phone size (390×844, touch):
   - sign in; Code shows "Runs on: <PC>" and the folder; type a task and press Send, and it runs on that PC;
   - with the PC offline, Send is off with the reason;
   - with no computer linked, the setup steps show.
3. VS Code: a task started from the website on this computer appears in the panel, and Apply writes it.
4. `npm run typecheck`, `npm test`, `npm run ext:test`, `npm run e2e`.

**Result (2026-12-10).** All four acceptance items pass with scripted models ($0).
- `npm run typecheck` passes (root and extension).
- `npm test`: 47 files, 456 passed, 4 skipped (opt-in live). The new `tests/runOnPc.test.ts` runs a hosted service with a recording sandbox, and two accounts (Ana and Ben), each linking its own "PC". Each PC has its own data folder, worker, projects folder and recording sandbox. In each projects folder: an old site, and a folder with `package.json` (`node --test`), a test file, `app.js` (writes `ran-here.txt`) and `util.js`.
  - Offered folders and isolation: each account gets 404 for the other's computer. A folder the PC doesn't offer is refused by the website and by the PC. Project names that are paths are refused. A person's server-side project run gets 400.
  - Each account's task in an existing folder (Team, commands on the computer, `node app.js` approved from the browser): `ran-here.txt` appears only in that PC's copy of the folder. The checks ran only in that PC's sandbox; the website's sandbox ran nothing. The folder itself is unchanged until Apply, and the copy shows `util.js` ready to apply.
  - New project "Shop Site" from Ana's browser: created in Ana's projects folder, with `index.html` and `notes.txt` saved there (`saved_to_folder`). Ben's PC and the website have nothing. The same name again is refused ("already exists").
  - A follow-up in that project while Ana edits `notes.txt` on the PC during the run: her `notes.txt` is kept (a conflict), `index.html` is saved, the follow-up keeps `saveToFolder`, and the copy's progress says "Saved to the folder: 1 file written; kept your version of notes.txt".
  - Offline: Ana's PC stops, and a command gets 409 while the copy stays readable. Ben's PC stays online.
- `tests/hosted.test.ts`: the old Empty-folder test is replaced. People's project runs and route previews are refused, and so is a follow-up on an older project chat. Their Just chat still runs, and the admin's Code is unchanged.
- `npm run ext:test`: 24/24 in VS Code 1.150.0 (Docker 29.6.2). The Milestone 23 test now also starts a task from the test website on this computer (`mock-editor-v1`, "edit lib.js"). The chat appears in the panel, `lib.js` is ready, and Apply writes it.
- Headless Edge at phone size (390×844, touch emulation, a phone user agent, taps over the DevTools protocol; DOM reads only, no screen capture): 19/19.
  - No computer linked: the setup steps, and no message box.
  - Linked: "Runs on" names the laptop as online, the folder is the laptop's, and "Runs on <laptop> · <folder on the laptop>" sits next to Send. Nothing is wider than 390 px. The page says a folder chosen on this device isn't a folder on the laptop.
  - A tap on Send runs the task on the laptop (its database, worker and copy), and the website runs nothing. The reply and the change show, and the laptop's folder is unchanged until Apply.
  - A new project from the phone is created and saved in the laptop's projects folder.
  - Offline: Send is off, with the reason and "offline" in Runs on.
  - No uncaught exceptions or console errors.
- Regression: the Milestone 23 Edge check is still 16/16. `npm run e2e` 10/10.
- Not verified:
  - a real phone, or a real deployment over HTTPS through ngrok with a second real computer;
  - live providers;
  - a real (non-scripted) team run;
  - a person installing the .vsix and linking by hand;
  - the "its worker isn't running" reason in the browser: it's shown from the computer's info, but no test turns the worker off.

### Milestone 25 — Finished turns keep one copy of unchanged files (COMPLETE 2026-12-10)

**Goal.** A VS Code chat's disk use stops growing by a full copy of the project every turn. Each turn keeps its starting version (unchanged files are already shared since Milestone 18) and a working copy for the agent, a full copy that stays until the chat is deleted. Once a turn is finished and no longer in use, every file in its working copy that the agent didn't change becomes a hard link to the same file in that turn's starting version, so it's stored once. The turn's files, its changes and everything that reads them stay exactly the same. The user chose only this change from an audit of snapshot disk use. Out of scope: the web app's own project runs (not VS Code chats), copy-on-write copies, and raising the 20,000-file limit.

**A. Which copies**
1. Finished turns of VS Code chats: succeeded, failed, cancelled, a limit reached or checks failed. This includes chats started from the website on a linked computer, Re-run checks turns, and other models' tries of a turn. Running and paused turns are never touched.
2. Never a copy that may still be used: the chat's latest turn in which the agent worked and whose snapshot is taken, its tries, the turn its carried changes came from (tries of the latest turn read it), and every newer turn.
3. The same turn's Team role copies and check scratch copies (`roles/*`, `verify/*`), file by file against its starting version.

**B. Safety**
1. A file is linked only if its bytes are identical to the starting version's file. The check compares the bytes, not the content keys, because keys treat CRLF and LF as equal. Its permissions must also be the same, and it must not already be the same file.
2. Each file is replaced in one step: a link under a temporary name outside the copy, then a rename over the file. A file that is open or locked, or a link that fails, is skipped. If it's interrupted, every file is either the old copy or the identical link, and leftovers are removed next time.
3. Links stay well under the file system's limit per file (NTFS: 1,023), so later snapshots can still link.
4. A compacted working copy's file list is marked final, so its keys are read from it, like a starting version's. A new link changes the file's change time, which would otherwise make Runback re-read every such file.
5. It runs in the background in the worker that runs VS Code chats: one turn at a time, after each VS Code run ends, and once for older chats when the worker starts. It starts only after the worker has been idle for 3 seconds and pauses between files when a run starts, so it never competes with a turn for the disk. Stopping the worker waits for it, and it stops between files. The hosted service's worker never does it.

**C. Measured.** Disk use and snapshot time, with and without it, for a folder over several turns. The real numbers go in docs/VSCODE.md.

**Acceptance ($0, scripted models):**
1. Unit tests:
   - unchanged files share the starting version's file; changed, added and deleted files keep the agent's version;
   - a change of line endings only is not linked;
   - a file that can't be replaced is skipped; leftovers from an interruption are removed and change nothing;
   - the link limit is kept;
   - the final file list gives the same keys as before.
2. Through the worker, with several turns, a try and Use this version:
   - older turns are compacted; the latest agent turn, its tries and the turn it carried from are not;
   - Changes, carry-forward, tries, Use this version / Switch back, Compare with now, the checkpoints and the website's copies give the same results as before.
3. Disk: N turns of a folder use about one copy plus the changes, not N copies (measured).
4. `npm run typecheck`, `npm test`, `npm run ext:test`, `npm run e2e`.

**Result (2026-12-10).** All four acceptance items pass with scripted models ($0).
- `npm run typecheck` passes (root and extension).
- `npm test`: 48 files, 460 passed, 4 skipped (opt-in live). The new `tests/compaction.test.ts` (4 tests) passed 3 runs in a row:
  - Unit: unchanged files and a Team role copy's unchanged files become links (6 linked, 4 already the same file); a changed, an added and a line-endings-only file keep their own copies. The link limit (1) skips 2 files; a rename that fails (EBUSY) skips that file and leaves no leftovers; it pauses while busy and finishes after; a stop leaves the file list unchanged. Without file lists nothing is touched. The final file list gives the same keys as before.
  - Through the worker, with three turns, another model's try and Use this version: only the first turn is compacted (the latest agent turn, its try and the turn it carried from are not). Changes, the options of a turn, checkpoints, Compare with now, run details, a turn's own changes, the website's copy and every file's hash are the same before and after. Then Switch back, a new worker with the default settings, and two more turns: the older turns are marked compacted, the try and the latest are not, and a later turn links more than 30 files.
- Measured (docs/VSCODE.md): at 10 turns, 1,000 files use 15.2 MB instead of 46.3 MB (3.9× the project instead of 11.9×), and 5,000 files 76.0 MB instead of 231.5 MB. Snapshot times are unchanged within the noise, because compaction runs only after 3 seconds idle.
- `npm run ext:test`: 24/24 in VS Code 1.150.0 (Docker 29.6.2). `npm run e2e`: 10/10.
- Not verified: macOS and Linux file systems; large real repositories with real models.

### Milestone 26 — Code from anywhere: one device picker, one Folder, upload (COMPLETE 2026-12-10)

**Goal.** The same Code chats and the same work, from VS Code or from any browser, on a phone or a laptop. The work always happens on the person's own PC. The browser shows the chat and sends instructions. The user decided the points below on 2026-12-10.

**A. Where it runs, in the message box**
1. A device dropdown in the message box: "Runs on: <PC> · ready". It lists the account's linked computers; the local app (and the website's admin) also has This computer. The sidebar's "This computer's Runback" sign goes away.
2. Send is off, with the reason, when the PC is off, isn't linked to the account, or isn't running Runback (VS Code closed: no worker).
3. In the top right of a Code chat, instead of "Sandbox ready": the chat's computer and its state, e.g. "LAPTOP · ready" or "LAPTOP · offline since 12:40". On the local app: "This computer · ready" (the worker runs and Docker is available).

**B. One Folder choice**
1. Sample project, Local folder and Empty folder become one **Folder** dropdown: the folders the chosen PC offers, plus **New folder…** (a name, created in the PC's projects folder) and **Upload folder…**. The sample project stays only behind "Try the demo".
2. **Upload folder** (desktop browsers; a phone can send files or a .zip):
   - the files go through the website to the PC, which creates the folder in its projects folder and runs the task there;
   - each reply is saved into that folder (the Empty folder rule: never over your own edits);
   - the website deletes its temporary copy once the PC has it;
   - `node_modules` and `.git` are skipped. Above a size limit the upload is refused: "Open it in VS Code on your PC, then pick it here."
3. **The same folder again:** if the PC already has a folder with that name, nothing is uploaded, no new folder is made and nothing is overwritten. The task runs in the existing folder on the PC. The browser checks the PC's folder list first, and the PC checks again.

**C. Both ways, from anywhere**
1. A chat started in VS Code appears in the browser, and a chat started in the browser appears in VS Code. Both can be continued from either side, on a phone or a laptop. The website keeps its copies, so they're readable while the PC is off.
2. The browser never shows or transfers a repository's files, only the chat: messages, progress and the changed files' diffs. Instructions sent from a phone ("create a file", "run it") run on the PC.

**D. Layout**
1. The message box's controls wrap onto a second line instead of overlapping.
2. A chat's top bar keeps its buttons on one line; the title is shortened instead.

**Acceptance ($0, scripted models):**
1. Tests:
   - the device list and Send's reasons (offline, not linked, no worker);
   - the folder dropdown and New folder;
   - an upload creates the folder on the PC and runs there;
   - the same name again uses the existing folder: nothing uploaded, no new folder, nothing overwritten;
   - a folder that is too big is refused;
   - each account reaches only its own computers.
2. Headless Edge at desktop and phone sizes:
   - no overlapping controls in the message box (measured boxes);
   - the top bar's buttons on one line;
   - the Runs on dropdown and the computer's state in the top right.
3. VS Code: a chat from the browser appears in the panel, and a VS Code chat appears in the browser.
4. `npm run typecheck`, `npm test`, `npm run ext:test`, `npm run e2e`.

**Result (2026-12-10).** All four acceptance items pass with scripted models ($0).
- `npm run typecheck` passes (root and extension).
- `npm test`: 49 files, 463 passed, 4 skipped (opt-in live). Two older tests were made reliable on the way: the background-server test (commandRunners) now asks the OS for a free port, because a random port in 40000–60000 could fall in a range Windows reserves for Hyper-V / Docker (about 760 ports on this PC) and fail at once; the M25 worker test has a 60 s timeout (about 10 s alone, over the suite's 20 s default when all files run at once). Each failed once in a full run before the fix; then the full suite passed. The new `tests/codeAnywhere.test.ts` (3 tests):
  - Unit: upload paths (`..`, absolute paths, drive letters, reserved names refused), skipped files (`node_modules`, `.git`, `.env`), the 50 MB / 5,000-file limits (the upload is removed and refused with "Open it in VS Code on your PC"), an upload kept only for its owner, the folder written in one step (a name that's there is refused, nothing overwritten), and how a name finds a folder (the projects folder first, else one offered folder; two with the same name → 409).
  - This computer (the local app): `/api/code/folders`, an upload in parts, the task runs in the new folder and each reply is saved there; the same name again reuses the folder (nothing uploaded, no new folder, the user's file unchanged); New folder; a folder that's too big is refused.
  - The website: two accounts, two linked PCs. An upload goes through the website onto the right PC and the website deletes its copy; an account can't use another account's upload or computer (404); the same name again reuses the PC's folder; a folder that's too big is refused; a browser task is a VS Code chat on that PC and a VS Code chat appears in that account's browser only; after unlinking, nothing can be uploaded to that computer. (Offline is checked by `tests/runOnPc.test.ts` and the Edge check.)
- Headless Edge, desktop (1280, 1000 and 820 px) and phone (390 px): 42/42. Runs on and the computer's state at the top right, the Folder dropdown with New folder… and Upload folder…, a .zip upload that lands on the laptop, the same name reused, Try the demo and back, measured boxes (no overlap, nothing wider than the screen), the top bar on one line, Send off with the reason (offline, not linked, Runback not running), no console errors.
- `npm run ext:test`: 25/25 in VS Code (Docker 29.6.2). The new test sends a task from the browser's Code (This computer → the test folder), sees it in the panel and applies it; a chat started in the panel is listed in the browser's Code.
- `npm run e2e`: 10/10.
- Not verified: a real phone (its browser's folder picker); a real HTTPS/ngrok deployment with a second real computer; live providers; macOS and Linux.

### Milestone 27 — The VS Code extension for everyone (IN PROGRESS, started 2026-12-10)

**Goal.** Anyone downloads the extension, signs in and uses it, with no repository to install. Found while the user tested it live on 2026-12-10 (the hosted site through ngrok, the .vsix installed, a second account linked).

**Done so far**
- The computer the website runs on can be linked to an account like any other computer (the Milestone 23 refusal is removed, at the user's request). Linking still needs a one-time code from the account and the Link command run on that computer.

**To do (details to be agreed with the user before building)**
1. Sign in from VS Code: the panel shows "Link to your account" and stays locked until linked; later, a browser sign-in instead of typing a code.
2. **Use this version** also applies that version (same safety as Apply), and the panel says what was applied.
3. Chat rules come only from what the person types, never from attached files (comments in an attached file were shown as rules).
4. Web Code list: VS Code chats first, grouped by folder; old projects below, collapsed; chat titles without the attached editor context.
5. Apply from the browser when VS Code has no unsaved edits in those files.
6. A self-contained .vsix (the engine bundled; per-platform SQLite builds, Windows first) that can use the website's models within the admin's per-person limits; a fixed website address.
