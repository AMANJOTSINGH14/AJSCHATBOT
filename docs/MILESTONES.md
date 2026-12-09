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
