# AJS: architecture and code walkthrough

AJS is one local web app and one background worker. They share a SQLite database and per-run folders under `.data/`.

## Architecture diagram

```mermaid
flowchart LR
  subgraph Browser
    UI["React UI<br/>src/web"]
  end
  subgraph Server["Web server (src/server)"]
    API["HTTP API<br/>createApp()"]
    RS["enqueueRun()<br/>snapshot source · route · pin rules"]
    CS["startComparison()<br/>checkpoint → branches"]
  end
  DB[("SQLite (WAL)<br/>runs · events · run_state · tool_calls<br/>approvals · checkpoints · comparisons<br/>benchmark_results")]
  FS[(".data/runs/&lt;id&gt;/<br/>baseline · workspace · objects")]
  subgraph Worker["Worker (src/worker)"]
    W["startWorker()<br/>claim · heartbeat · recover"]
    O["runTask()<br/>direct or team"]
    H["runAgent()<br/>the harness loop"]
    CM["fitContext()<br/>context manager"]
    CL["constraint ledger<br/>hooks · read-only mounts · revert"]
    G["DisclosureGate<br/>only the pinned provider"]
  end
  SB["Docker sandbox<br/>non-root · network off · no keys"]
  P["Provider adapters<br/>OpenAI · Anthropic · scripted mocks"]
  MCP["optional read-only MCP<br/>docs server"]
  EV["npm run eval<br/>benchmark + hidden graders"]

  UI -- polls --> API
  API --> RS --> DB
  API --> CS --> DB
  RS --> FS
  W -- claims queued runs --> DB
  W --> O --> H
  H --> CM
  H --> CL
  H -- model calls --> G --> P
  H -- commands --> SB
  H -- tools --> FS
  H -. when enabled .-> MCP
  EV --> O
  EV -- results --> DB
```

The browser only reads and writes SQLite through the server. All agent work happens in the worker. If the worker dies, the next worker re-queues the run and resumes it from its journal.

## Code walkthrough: what to read first

| Component | Read first | What it does |
|---|---|---|
| Harness | `runAgent()` in `src/core/harness.ts` | The loop: model → proposed tool calls → pre-tool hooks (validate, path guard, permission, pinned rules, MCP) → execute (files in the workspace copy, commands in Docker) → post-tool hooks → result back to the model. State is saved after every action. |
| Tools | `executeTool()` in `src/core/executor.ts`, `evaluatePermission()` in `src/core/policy.ts` | Idempotent file edits (pre/post hashes in the journal), sandboxed commands, the approval policy. |
| Orchestrator | `runTask()` in `src/core/orchestrator.ts` | Direct path, or team path (planner → coder ∥ test writer → merge → checks → reviewer → at most one repair). The verdict comes only from checks that ran (`src/core/verify.ts`). |
| Router | `routeTask()` in `src/core/router.ts` | Local Auto routing: data policy, keys, tools, context, budget → category → comparable live benchmark results, else (`tiered`) difficulty tier from `scoreDifficulty()` in `src/core/difficulty.ts` + preference + cache-aware stickiness → cheapest eligible model of the tier for you; reason shown. |
| Routing at run time | `resolveTieBreak()`, `attemptFailover()`, `escalationOffer()` in `src/server/routeService.ts`; `HealthGuard` in `src/core/providers/healthGuard.ts` | Small-model tie-break for unsure messages (before the first call), same-tier failover for retryable pauses in Auto runs, retry on a stronger model, call timeouts and the circuit breaker; outcomes in `route_outcomes` (`src/store/routing.ts`). |
| Memory across chats | `prepareTurnMemory()` and `learnFromTurn()` in `src/server/memoryService.ts`; `src/core/memory.ts`; `src/store/memory.ts` | Before a turn: explicit remember/forget, the chat's frozen memory block, this message's extra categories, past-chat search. After the reply: local filter → at most one small-model ADD / UPDATE / DELETE / NOOP call. |
| Provider adapters | `src/core/providers/anthropic.ts`, `openai.ts`, `factory.ts`; `DisclosureGate` in `src/core/disclosure.ts` | Official SDKs behind one `ModelProvider` interface. Every HTTP request passes the run's gate. |
| Worker | `startWorker()` in `src/worker/worker.ts` | Claims queued runs, heartbeats, re-queues orphans, saves checkpoints, connects MCP when a run asks for it. |
| Context manager | `fitContext()` in `src/core/contextManager.ts` | Before every call: estimate the request. If it's too big: references → structured notes → fresh context on the same model. A request the provider rejects as too long gets a bounded fallback. |
| Constraint ledger | `buildLedger()` and `constraintHook()` in `src/core/constraints.ts` | Rules in their exact wording, pinned outside the conversation. Rules that name a path are enforced on every write path; the rest are labelled advisory. |
| Compare from here | `startComparison()` in `src/server/compareService.ts`, `buildBranchState()` in `src/core/handoff.ts` | Restores a checkpoint into independent branches, with an identical start and the same grader. Paid branches need an explicit spend confirmation. |
| Evaluator | `runEval()` in `src/eval/runner.ts`, `gradeWorkspace()` in `src/eval/grade.ts` | Optional benchmark with hidden read-only graders. Harness (deterministic) and model (measured) results are kept apart. |
| MCP (optional) | `connectMcp()` in `src/mcp/toolset.ts` | A read-only docs server over stdio. Only tools that are allow-listed and declared read-only are offered. |
| VS Code extension | `Controller` in `vscode-extension/src/controller.ts`, `applyChanges()` in `vscode-extension/src/apply.ts`, `decide()` in `vscode-extension/src/applyRules.ts`; engine side `takeTurnSnapshot()` in `src/core/editorSnapshot.ts`, `src/server/editorService.ts` | Editor chats: a frozen snapshot of your saved files per turn, Apply only where your text still equals the turn's start (one all-or-nothing edit), and a record of exactly what was tested. See [VSCODE.md](VSCODE.md). |
| UI | `App` in `src/web/App.tsx`, `src/web/Compare.tsx`, `src/web/Benchmarks.tsx` | Start Run, Live Timeline, Rules & context, Verification report, Compare, Benchmarks. |

## One run, step by step

1. **Submit** (`enqueueRun`):
   - Copies the source folder twice, into `baseline/` (frozen) and `workspace/` (the agent's copy). Uncommitted changes are included; `.git` and `node_modules` are left out.
   - Decides the model locally and pins the rules.
   - Queues the run.
2. **Claim** (`startWorker`): the worker creates the provider behind a per-run disclosure gate and calls `runTask`.
3. **Strategy** (`chooseStrategy`): the run takes the direct path or the team path. Each role uses the same model, with its own instructions, tools and journal.
4. **Loop** (`runAgent`):
   - At every completed tool boundary, the worker saves a checkpoint (direct path).
   - Before every model call, `fitContext()` keeps the request within budget.
   - Pinned rules are re-inserted into every session's system prompt from the ledger.
5. **Verify** (`runVerification` + `checkProtectedPaths`): runs the existing tests, agent-written tests and independent checks in Docker, and compares each protected path file by file with the original.
6. **Report:** the verdict, the requirements, the three rule facts, and a diff and `.patch` against the baseline. The user's own folder is never written.

## Data model (SQLite, `src/store/db.ts`)

| Table | Holds |
|---|---|
| `runs` | Task, source, model, settings, route, data policy, pinned rules, status, totals, orchestration state, and branch fields (parent run, checkpoint, comparison, handoff, grader id, start manifest) |
| `events` | The timeline: every model request, tool call, permission decision, context stage, rule block, check and report |
| `run_state`, `agent_state` | Durable agent state per run or role: messages, counters, action log, stored references, context session |
| `tool_calls` | The journal that makes retried steps idempotent: intent hashes and results |
| `approvals` | Pending and decided human approvals; they survive restarts |
| `checkpoints` | Immutable snapshots at tool boundaries: a manifest of path → hash (contents in `<run>/objects/`) plus the state |
| `comparisons` | Comparison plans, including whether paid spending was confirmed |
| `connections`, `app_settings` | Provider connections (secrets live encrypted in `.data/secrets`, never here) and billing settings (M9) |
| `chat_turns`, `chat_queue` | Which run follows which in a chat, and messages sent while a reply was still running |
| `chat_summaries` | ONE rolling summary per chat (keyed by its first turn): text, last fully covered turn, version (M10) |
| `context_snapshots`, `chat_imports` | Portable chat context (M12): snapshots cached per chat state (latest turn, pending or not, handoff budget, summary version) with coverage, tokens and compaction usage; context imported into a chat (one per chat root; a condensed copy per receiving model when it is too large) |
| `change_reviews` | Optional LLM reviews of a turn's file changes, one per (turn, exact diff hash): trigger, source (judge or Team reviewer), verdict, outcome after the facts, explanation, evidence, usage (M11). `runs.review_before_save` / `runs.save_state` and `chat_queue.review_before_save` hold the per-message toggle and a save decision that is waiting |
| `benchmark_results`, `eval_batches` | Benchmark rows: kind, what is measured (harness or model), fixture and grader versions, detail |
| `memory_entries`, `memory_changes`, `chat_memory`, `chat_index` | Memory (M16): one row per remembered fact (scope `user` or `project:…`, category, active or history); every change with what it replaced, for Undo; per chat: incognito, frozen categories and the rendered system block with the memory version it was built from; an FTS5 index of finished, non-incognito turns. `runs.memory` holds what memory did for that turn |

The schema is versioned (`user_version`, currently 19; v19 adds editor chats: `runs.editor_folder`, `editor_snapshot`, `check_only`, `tested` and the `editor_discards` table). Older databases are migrated in place and keep their runs. The attachments table stores the file bytes in the account workspace database with one owning run or queued message. Journals and checkpoints carry only file metadata. The worker supplies the original bytes to the selected provider for the attached turn.

## VS Code: editor chats (Milestone 17)

```
VS Code ── extension host (token from <data dir>/engine.json) ──HTTP /api/editor/* + Bearer──▶ server ──▶ SQLite ◀── worker
   │  panel (webview: renders state, no network, strict CSP)                                           │
   │  Apply = WorkspaceEdit in YOUR editor                                                             ├─ turn start: snapshot of your SAVED files
   └─ diffs: runback-file:/base|agent/<run>/<path>                                                       │  (Git-filtered) → baseline + workspace
                                                                                                         └─ checks → tested fingerprint
```

An editor chat is an ordinary chat whose runs have `editor_folder` set. The server never copies at send time. The worker takes the snapshot when the turn starts, so a queued message sees edits saved while it waited. Carry-forward, drop and discard happen in `takeTurnSnapshot()`. Apply runs in the extension, because only VS Code knows your unsaved text. The engine supplies content keys (sha256, CRLF-insensitive, from `src/core/contentKey.ts`, shared by both sides), and the extension decides with `decide()`. The tested fingerprint is written right after the final checks run, and only if a check command actually executed. A check-only turn (`check_only = 1`) skips the model entirely.

**Old turns keep one copy (Milestone 25).** Each turn's `workspace/` is a full copy (its `baseline/` already shares unchanged files with earlier baselines). Once a turn is finished and no longer in use, the worker (`src/worker/compaction.ts`, `compactableTurns()`) replaces each workspace file that is byte for byte the baseline's with a hard link to it (`src/core/compactTurn.ts`). It does the same for the turn's `roles/*` and `verify/*` copies. "In use" means the chat's latest agent turn with a snapshot, its tries, the turn it carried changes from, and every newer turn. Each replacement is a link under a temporary name, then a rename. The workspace manifest is then marked `final`, and `keysOf()` reads it like a baseline's. This runs in the background, only after the worker has been idle for 3 s (it pauses between files when a run starts), and once at start for older chats. The hosted worker never does it.

## Chat context across turns

A follow-up turn stores only the new message as its task. When the worker picks it up, `prepareRunHistory()` (src/worker/chatHistory.ts) builds the earlier conversation for the model that will answer (`prepareChatHistory()` in src/core/chatContext.ts):

1. Load the chat's saved summary (`chat_summaries`) and only the turns after its last covered turn.
2. If summary + those turns fit the receiving model's budget (window − output reserve, or the run's smaller context budget, after the system prompt, pinned rules, the new message and tool specs), send them as they are: no summary call, also right after a model switch.
3. Otherwise keep the newest complete turns verbatim and merge the oldest ones into the summary with the run's own model and connection (same disclosure gate and spend limit), in ordered requests that fit; save after every fully covered turn (optimistic version check). A single huge turn is summarized in parts and only then marked covered.
4. The result goes to the agent as a separate `[Chat history]` message before the new message, and is stored on the run so a resume (or a comparison branch) reuses it without new calls.

Every step is recorded on the timeline (token counts, coverage, calls, cost — never message contents).

## Reviewing file changes, and write safeguards

- **Writes:** `write_file` only creates files. On a file that had content when the turn started it returns a recoverable error ("read it, use `edit_file`"); a file the agent created itself in this turn, or an empty one, may be rewritten. `edit_file` (one exact, unique match) follows the run's write policy as before, so ordinary edits never ask. A deliberate whole-file replacement is `replace_file` with a reason, and always goes through the approval flow. Read `existingContentError()` in `src/core/executor.ts`.
- **The judge** (`src/core/changeReview.ts`, read `runJudge()`): ONE fresh request without tools holding the user's instruction for the turn, the actual diff (shortened only to fit the model, and then labelled), the agent's final reply and the recorded check results. Answer: Pass / Fail / Uncertain + explanation + evidence pointing at files. `effectiveVerdict()` applies the facts: a failed check makes it Fail; a shortened diff can't Pass. It uses the run's own model, pinned connection, disclosure gate and spend limit (worst case checked before sending); scripted models use the rule-based `MockJudge`.
- **When it runs:** only when asked. (a) "Review before saving" (per message, Empty-folder projects, also carried by a queued message): the worker reviews before publishing (`reviewBeforeSave()` in `src/worker/changeReview.ts`); anything but Pass → nothing is written and `runs.save_state` = held; the user picks "Save to folder" (same conflict-checked copy) or "Keep unsaved"; queued messages wait for that decision. (b) "Review changes" after a reply: `POST /api/runs/:id/review` stores a request; the worker tick makes the call; read-only. A review belongs to one exact diff (`UNIQUE(run_id, diff_hash)`), so double clicks, reloads and the pre-save review all reuse it; the Team reviewer's verdict is reused when it reviewed that same diff (`reviewedDiffHash`), a diff changed by the repair round is judged again.
- **Publishing** never changes: a file the user edited in the save folder after the turn started is kept (conflict, named), also after a Pass or a delayed save; AJS's version stays in Proposed changes and the patch. Review calls count in the turn's calls, tokens and cost.

## Portable chat context

- **One format** (`src/core/contextSnapshot.ts`, read `renderSnapshot()`): a Markdown brief — title, a one-paragraph note (background, not instructions; user decisions vs AJS suggestions; later corrections replace only what they change), the chat's saved summary (if any), the turns after it verbatim, a pending request labelled as such, and a footer `<!-- ajs-context v1 | chat | through | pending | tokens -->`. Credentials (stored values and known key shapes) are replaced with `[redacted]`.
- **Least work** (`src/server/contextService.ts`, read `requestSnapshot()`): reuse the stored snapshot of the same chat state (0 calls) → otherwise saved summary + only newer turns, used as is when it fits the handoff budget (≤ 30% of the model's input limit, ≤ 6,000 tokens; 0 calls) → otherwise a queued job: the worker runs the existing compactor (`prepareChatHistory` with a `historyLimit`) with the chat's own model, connection and spend limit, which also advances the chat's rolling summary. The server never calls a model. A snapshot taken while a reply is running is refreshed by the worker once that reply finishes (also context imported from it).
- **Using it** (`src/worker/chatHistory.ts`): imported context (`chat_imports`, per chat root) is loaded ONCE per request as a `[Chat history] Imported context` block before the chat's own history; it counts against the receiving model's budget, and when it exceeds 40% of that model's input limit it is condensed once with that model and the condensed copy is reused. The source chat's transcript is never sent. The destination chat's own rules, permissions and project apply.
- **UI**: Export context / Import context / New chat with import in the chat's top bar; Import context on the new-chat screen; the attached context shows as a chip with its coverage and token estimate. A context waiting for a new chat is kept in the browser (survives a reload); once the chat starts it lives in the database.

## Memory across chats

- **Where it goes in a request:** `[system prompt … <user_memory>]` `[chat history]` `[<user_memory_for_this_message> / <past_chats>]` `[the new message]`. The system block (Response style + About you, the first message's categories, project memory) is stored per chat in `chat_memory` and reused byte for byte; it is re-rendered only when the memory version changed, which only explicit remember/forget, manual edits, Undo and reset do. Automatic saves apply to the next chats.
- **Choosing categories** (`selectCategories()`): keywords, code or stack traces, an open project, and words shared with saved entries; no model call.
- **Learning** (`shouldExtract()`, `buildExtractRequest()`, `parseExtractorReply()`): first-person statements and preference words pass the local filter; questions, requests and short commands don't. The call gets only the user's message (code removed) and the current entries, uses the first small model (`config/memory.json`) the chat's data policy, billing and, hosted, the person's allowed models permit, through the same disclosure gate; its cost is added to the turn. Scripted chats use the rule-based `MockMemoryExtractor`.
- **Safety:** secrets (stored keys, key shapes, password phrases) are never saved; sensitive topics only on an explicit request; incognito chats are never used, saved or indexed.
- **Search** (`searchChats()`): FTS5 `MATCH` with an OR of the question's content words, bm25 order, weak matches dropped, at most 2 hits per chat and 5 in all; same scope as the chat (no project ↔ no project, a project ↔ that project), never the current chat.

## Hosted mode: accounts, admin and private workspaces

`src/hosted/service.ts` wraps the same app for several people on one installation.

- **Accounts** (`src/hosted/accounts.ts`): email + password (scrypt hashes), hashed session tokens in `__Host-` cookies over HTTPS, sign-in throttling, optional Google web sign-in. The admin is `RUNBACK_ADMIN_EMAIL` or the first account.
- **Private workspaces:** every person gets their own SQLite database and run folders under `hosted/workspaces/<id>/`. Nobody can open another person's chats; every API request is checked against the signed-in account.
- **Shared connections, hidden keys:** people use the admin's connections (`ConnectionStore.useOperatorStore`). The keys never leave the server, and people see connections read-only (no sign-out, no keys, no billing settings).
- **Limits** (`src/hosted/usage.ts`): per person a daily USD limit, requests per minute and allowed models. Each model call reserves its worst-case cost before it is sent and settles to the real usage afterwards. A failed call releases the reservation, and free models are never charged. The admin page shows every person's requests per model, today and for the last 7 days.
- **People's Code runs on their own computer (Milestone 24):** the server runs only Just chat for people. `/api/runs` takes no project source from them, and a follow-up on one of their older project chats is refused (`CODE_ON_YOUR_COMPUTER`). Their Code tasks go to a linked computer (next section). Before Milestone 24, a person's *Empty folder* project ran here and their browser wrote each reply into a folder they picked (File System Access API, `src/web/localFolders.ts`). Those chats stay readable.

### Linked computers (Milestone 23)

```
laptop: VS Code ── server (LinkClient, token in <data dir>/link.json) ──HTTPS──▶ website /link/api/*  (claim, poll, sync, result, unlink)
                                    ▲                                                    │ accounts.sqlite: computers, computer_chats,
                     runLinkCommand │ ◀────── long poll (≤ 25 s) carries the commands ───┘ computer_commands, link_codes (hashes)
browser (any account) ── /api/link/* ── session check ── only this account's computers ──┘
```

- **Linking** (`src/link/client.ts`, `src/hosted/link.ts`): the website makes a one-time code (10 min, stored hashed). VS Code's "Runback: Link to Runback web" posts it to the computer's server, which claims it with its install id (`<data dir>/install-id`) and gets a token. The token is saved owner-only and the website keeps only its SHA-256. The website refuses a computer linked to another account. Its own Runback can be linked like any computer.
- **Copies** (`src/link/copy.ts`): every 2 s the computer sends the VS Code chats that changed since the last send (a cheap stamp per chat: turns, last event, approvals, discards). Every 30 s it rebuilds every copy and sends any that differ. Each copy holds the turns, the last 80 progress lines (`src/core/eventText.ts`, shared with the panel), pending approvals and the diffs (100k characters per file, 600k per chat), scrubbed with `redactSecrets` and the computer's known secrets. The website stores the copy as is (≤ 2 MB per chat). Chats deleted on the computer are sent as removed, and the first send after a start lists every chat, so the website also drops chats deleted while Runback was off.
- **Code tasks from the browser (Milestone 24):** the computer offers its folders (`src/link/folders.ts`: folders with VS Code chats, folders VS Code reported open, the folders in its projects folder) and its projects folder in its info. `newChat` takes only an offered folder. `newProject` takes only a plain name, creates `<projects folder>/<name>`, and starts the chat with `settings.saveToFolder`. The worker then saves each finished turn into that folder with `saveTurnToOutputDir` (the Empty folder rule: never over a file changed since the turn started; `saved_to_folder` event). Follow-ups keep the setting. Another model's try of a turn is never saved by itself. The web app's Code home shows **Runs on** (`RunsOn`, `LinkedStart`, `CodeSetup` in `src/web/Linked.tsx`).
- **Code from anywhere (Milestone 26):** one start function, `startCodeTask` (`src/link/commands.ts`), for the local app's **This computer** (`POST /api/code/tasks`) and for a linked computer (`newChat`, `newProject`, `upload`). A folder must be offered; a name means `<projects>/<name>` or the one offered folder with that name (`folderNamed`), and if it exists the task runs there (`reused`), so nothing is uploaded, made or overwritten. Folders directly in the projects folder get `saveToFolder` (each reply saved, never over your edits); other folders keep Apply in VS Code. Uploads (`src/link/uploads.ts`): the browser reads a folder, files or a .zip, leaves out `node_modules`, `.git` and `.env` files, checks 50 MB / 5,000 files, and sends parts of up to 6 MB (base64 JSON). An `UploadStore` keeps them per owner (`local`, or `<account>:<computer>` on the website) for at most an hour. A linked computer fetches its parts with its token (`GET /link/api/uploads/:id[/parts/:n]`); the website deletes the upload when the computer answers. `writeUploadedFolder` writes into a hidden temporary folder and renames it when complete.
- **Online and commands:** the computer keeps one long poll open. The website counts it online while it was seen within 40 s. A browser request becomes a `computer_commands` row (only when online, and only on a "continue" link). The waiting poll returns it at once, and the computer runs it with `runLinkCommand` (`src/link/commands.ts`: follow-up, approve/deny, stop, new chat in a known folder) through the same services as VS Code. The computer then posts the result. A 401 on the poll means the website unlinked it, so the computer forgets the link.

## Safety model

- **Isolation:**
  - The agent edits a copy of the project.
  - Generated code runs only in Docker: non-root, `--network none` by default, 512 MB of memory, 1 CPU, 256 processes, a read-only root filesystem, all capabilities dropped, `no-new-privileges`, and no host environment (so no API keys).
  - Commands are argument lists, with no shell.
  - If Docker isn't available, commands are refused, never run on the host.
- **Validation and approvals:**
  - Tool arguments are validated against their schema.
  - Paths are resolved, including symlinks, and must stay inside the workspace.
  - Secret-looking files, CI and VCS config, and unapproved commands go to the approval queue.
- **Credentials:**
  - Keys live only in the server and worker processes.
  - Every provider request goes through the run's disclosure gate: only the pinned provider, only if the data policy allows it, and never a request containing a key.
- **Pinned rules:**
  - File tools are denied on protected paths.
  - Commands see protected paths read-only.
  - Any change that still appears is reverted, and every attempt is recorded.
- **Honesty:**
  - Verdicts come from checks that actually ran.
  - "Not run" is never counted as a pass.
  - Scripted mocks are always labelled as mocks.
  - Adapters are marked contract-tested, not live-verified, until a live call actually succeeds.

## Development resume vs runtime resume

The project has two different kinds of "resume".

| | Development resume | Runtime resume |
|---|---|---|
| For | Assistants **building** AJS (Claude Code, Codex) | **Users** of the finished app |
| Lives in | `PROJECT_STATUS.md` (+ `AGENTS.md` / `CLAUDE.md`) | SQLite (`run_state`, `tool_calls`, `checkpoints`) and `.data/runs/` |
| Records | The current milestone and whether it is approved, what works, which tests ran, design decisions, the next authorized step | Agent messages, the action log, stored references, the context session, the tool journal, workspace snapshots |
| Used when | A new chat or a different assistant picks up the work. It reads the file first and reconciles it with `git status`. | A worker crashes or restarts (the run continues from its journal), the context fills up (a fresh session from the notes), or a user clicks *Compare from here* (branches from a checkpoint) |
| Written by | Hand, at the end of every session or milestone | The harness, after every action and at every completed tool boundary |

## Repository layout

```
src/core/       harness, tools, policy, orchestrator, router, context manager, constraints, handoffs, checkpoints, providers
src/server/     HTTP API, run, comparison, review and context services
src/hosted/     accounts, sessions, admin page, per-person workspaces, usage metering, linked computers (website side)
src/link/       linking this computer to a website: the client, chat copies, commands from the browser
src/connections/ provider connections (API keys, ChatGPT / Google / Claude sign-in), encrypted secrets
src/store/      SQLite schema, queue, reviews, snapshots, attachments
src/sandbox/    Docker sandbox for commands and tests
src/worker/     background worker
src/eval/       optional benchmark (runner, hidden-grader runner, task versions)
src/mcp/        optional read-only MCP client + docs server
src/web/        React UI
vscode-extension/ the VS Code extension (host code, the chat panel, integration tests)
src/cli/        demo launcher, eval CLI, end-to-end check
config/         models.json (prices, limits), routing.json, mcp.json
fixtures/       sample projects (read-only sources)
evals/          benchmark tasks + hidden graders
docs/           this file, the demo walkthrough, provider and hosted guides, screenshots, MCP reference docs
tests/          vitest suites (real Docker where it matters)
```
