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
| Router | `routeTask()` in `src/core/router.ts` | Local Auto routing: data policy, keys, tools, context, budget → category → comparable live benchmark results or the configured default, with the reason shown. |
| Provider adapters | `src/core/providers/anthropic.ts`, `openai.ts`, `factory.ts`; `DisclosureGate` in `src/core/disclosure.ts` | Official SDKs behind one `ModelProvider` interface. Every HTTP request passes the run's gate. |
| Worker | `startWorker()` in `src/worker/worker.ts` | Claims queued runs, heartbeats, re-queues orphans, saves checkpoints, connects MCP when a run asks for it. |
| Context manager | `fitContext()` in `src/core/contextManager.ts` | Before every call: estimate the request. If it's too big: references → structured notes → fresh context on the same model. A request the provider rejects as too long gets a bounded fallback. |
| Constraint ledger | `buildLedger()` and `constraintHook()` in `src/core/constraints.ts` | Rules in their exact wording, pinned outside the conversation. Rules that name a path are enforced on every write path; the rest are labelled advisory. |
| Compare from here | `startComparison()` in `src/server/compareService.ts`, `buildBranchState()` in `src/core/handoff.ts` | Restores a checkpoint into independent branches, with an identical start and the same grader. Paid branches need an explicit spend confirmation. |
| Evaluator | `runEval()` in `src/eval/runner.ts`, `gradeWorkspace()` in `src/eval/grade.ts` | Optional benchmark with hidden read-only graders. Harness (deterministic) and model (measured) results are kept apart. |
| MCP (optional) | `connectMcp()` in `src/mcp/toolset.ts` | A read-only docs server over stdio. Only tools that are allow-listed and declared read-only are offered. |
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
| `benchmark_results`, `eval_batches` | Benchmark rows: kind, what is measured (harness or model), fixture and grader versions, detail |

The schema is versioned (`user_version`, currently 7). Older databases are migrated in place and keep their runs.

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
src/server/     HTTP API, run + comparison services
src/worker/     background worker
src/eval/       optional benchmark (runner, hidden-grader runner, task versions)
src/mcp/        optional read-only MCP client + docs server
src/web/        React UI
src/cli/        demo launcher, eval CLI, end-to-end check
config/         models.json (prices, limits), routing.json, mcp.json
fixtures/       sample projects (read-only sources)
evals/          benchmark tasks + hidden graders
docs/           this file, the demo walkthrough, the milestone plan, MCP reference docs
tests/          vitest suites (real Docker where it matters)
```
