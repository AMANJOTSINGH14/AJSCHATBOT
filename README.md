# AJS

A local coding-agent lab.

1. You pick a project (an empty folder, a sample, or your own repository), type a task, and choose **Auto** or a specific model.
2. A background worker does the work in an isolated copy. Generated code runs only in a locked-down Docker container.
3. You watch every step, approve risky actions, and get a diff that was checked by tests that actually ran.

Two features make it a lab:
- **Constraint survival:** a rule like *“Do not edit legacy/.”* is pinned in its exact wording, survives context resets, and is enforced on every write path. The app shows whether the agent *attempted* a prohibited edit, even when the final folder is unchanged.
- **Compare from here:** freeze a real run at any completed step and run two or three independent continuations, with different models or different handoffs, judged by the same checks.

The demo uses scripted mock models: $0, no keys.

## Quick start (no API keys, no credits)

Requires Node.js 18.18+ and Docker Desktop (for running tests and commands in the sandbox).

```bash
npm install
npm run demo
```

Open http://localhost:5317, click **Try the demo**, then **Send message**. The full walkthrough, including the forced context reset and *Compare from here*, is in [docs/DEMO.md](docs/DEMO.md).

The launcher runs the web server and the worker as two processes. Type `rs` + Enter to kill -9 the worker and start a new one, which is how you try crash recovery. Type `q` + Enter to quit. Without Docker the app still starts, but every command is refused (never run on your machine) and the UI says why.

## Commands

| Command | What it does |
|---|---|
| `npm run demo` | Build the UI, start server + worker (port 5317, override with `PORT`) |
| `npm run e2e` | End-to-end check of the real launcher with an empty data folder and no keys: empty folder, existing repo, pinning, approvals, worker restart, rollover + rules, both comparison modes |
| `npm test` | Test suite (vitest; real Docker where it matters; live API tests skipped) |
| `npm run typecheck` / `npm run check` | Type check / type check + tests |
| `npm run eval` | Optional benchmark: the $0 scripted-mock suite. Results under **Benchmarks** in the UI |
| `npm run test:live` | **Opt-in, costs money:** one tiny real call per provider whose key is in `.env` |
| `npm run server` / `npm run worker` / `npm run sandbox:pull` | Start either process alone / pull the sandbox image |

## What's inside

- **Harness** (`runAgent()`): model → tool calls → validation, path and symlink guard, permissions, pinned rules → execution in the workspace copy or the sandbox → results back. State is saved after every action, so a killed worker resumes without duplicate edits.
- **Orchestration** (`runTask()`):
  - Simple tasks use one agent.
  - Larger coding tasks use a team: planner → coder ∥ test writer in separate copies → merge → checks → reviewer → at most one repair.
  - The verdict comes from executed checks, never from the reviewer.
- **One model per run, routed locally** (`routeTask()`):
  - Auto filters by data sharing, keys, tool support, context size and budget, then uses comparable benchmark results or a configured default, and explains why.
  - If the pinned model fails, the run pauses: retry it, or approve a switch.
- **Context manager** (`fitContext()`): before every call it estimates the request. If it's too big, old outputs become references, then structured notes, then a fresh context on the same model.
- **Pinned rules** (`buildLedger()`): rules naming a path are enforced by the harness through denied file tools, read-only mounts and reverts. Other rules are labelled advisory.
- **Compare from here:**
  - Content-addressed checkpoints at every tool boundary.
  - Branches from a checkpoint start from identical files, stay isolated, and face the same grader.
  - Comparing paid models needs an explicit spend confirmation.
- **Benchmarks** (optional): hidden, read-only graders. Results record fixture and grader versions, the model, repetitions, pass rate, latency, tokens and cost. Deterministic harness results are kept apart from measured model behaviour, and only comparable live results feed Auto.
- **MCP** (optional, off by default): a read-only local docs server, audited like built-in tools.

Architecture diagram, code walkthrough (which function to read first for each component), data model, safety model, and *development resume vs runtime resume*: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Connecting providers (optional)

Open **Settings → Connections & billing**, or put keys in `.env` (`cp .env.example .env`). Full setup steps and what each option bills: [docs/PROVIDERS.md](docs/PROVIDERS.md).

| Provider | You have a key | You have only an account | You have neither |
|---|---|---|---|
| **OpenAI** | Runs use the key: **paid API usage** | **Continue with ChatGPT** (preview): runs use your **ChatGPT plan allowance**, but only if you approve plan usage on OpenAI's consent screen; sign-in alone (identity) keeps model use disabled | The run waits, paused, with its task kept; Settings offers *Continue with ChatGPT* and the key page |
| **Anthropic** | Runs use the key: **paid API usage** | A personal Claude subscription can't be used: Anthropic doesn't allow third-party apps to use Claude.ai login. **Link your Claude organization** (beta, org pays at its own rates) appears only on installs whose operator registered a Claude OAuth app | The run waits; Settings links to the key page |
| **Google Gemini** | Runs use the key; billing is the key's project: **free tier** if you confirm it is, otherwise **unknown/paid** | **Continue with Google**: needs your own Cloud project + Desktop OAuth client; AJS verifies API access and reads the project's billing (**verified free** when billing is off) | The run waits; Settings offers Google sign-in and the key page |
| **Groq** | Runs use the key: **free plan** if you confirm it, otherwise unknown/paid | Groq has no account sign-in for apps: "Open Groq Console to create a key" (stays *pending* until a key is pasted) | The run waits; Settings opens the console + key field |

- **One connection per run, never switched silently:** a run is pinned to the connection it started with. If a sign-in expires, consent is missing, or a quota runs out, the run is checkpointed and paused with the choices: reconnect, add a key, wait and retry, or an explicit switch. A free-tier failure never triggers a paid retry.
- **Free API usage only** (Settings) excludes paid and unverified connections; using your ChatGPT plan is a separate opt-in.
- **Keys and tokens** are read only by the server and worker, kept encrypted in `.data/secrets/` (git-ignored) or `.env`, never shown again in the UI, never passed to the sandbox, never stored in the database or put in prompts, logs or exports, and never sent to a provider the run's data-sharing choice doesn't allow.

```bash
npm run test:live           # optional: one tiny real call per configured provider (keys in .env)
```
- **Model IDs and prices:** in `config/models.json`, each with its source and date. Costs shown in the app are estimates from these prices.
- **No accidental spending:** nothing paid starts by itself. Comparisons and benchmarks that use paid models show the worst-case spend and require you to confirm it.

| Adapter | API |
|---|---|
| `src/core/providers/anthropic.ts` | Messages API (`@anthropic-ai/sdk` 1.17.0) |
| `src/core/providers/openai.ts` | Responses API (`openai` 6.49.0, stateless, encrypted reasoning replay); ChatGPT-plan mode (streamed, `store:false`) |
| `src/core/providers/gemini.ts` | Gemini API `generateContent` (REST through the disclosure gate; API key or OAuth + `x-goog-user-project`) |
| `src/core/providers/openaiCompat.ts` | Groq OpenAI-compatible chat completions (`openai` SDK, Groq base URL) |
| `src/connections/oauth.ts` | Continue with ChatGPT · Continue with Google · Link your Claude organization |
| `src/core/providers/mock.ts` | none (scripted) |

## Safety in one paragraph

Your folder is never written: each run works on a copy, and you apply the `.patch` yourself. Generated code runs only in Docker:
- non-root, network off by default, memory/CPU/process limits;
- a read-only root filesystem, all capabilities dropped;
- no host environment, so no API keys.

Secret-looking files, CI and VCS config, and unapproved commands need your approval. Tool output is treated as untrusted data. Details are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#safety-model).

## Known limitations

- **Auto routing** uses the configured default until live benchmark results exist.
- **ChatGPT plan sign-in** is a preview: OpenAI says plan access is offered to "a select group of commercial partners", so it may not be available for this app.
- **Free-tier status:** AJS can check it only for Gemini via Google sign-in (project billing). For Gemini keys and Groq it relies on your confirmation, and says so.
- **Credential storage** is AES-256-GCM in the data folder with a local key file: protection against accidental disclosure, not an OS keychain.
- **Node only:** tests can only run for Node projects (the sandbox image is `node:20-alpine`). Other languages are reported as "not run".
- **Token counts before a call** are local estimates, not provider counts.
- **Checkpoints** exist only for direct-path runs, not team runs. Symlinks are not restored in branches.
- **Small benchmark:** four synthetic tasks. The free-text summary handoff is the agent's own words, not a summary written by a model.
- **Minimal MCP client:** it covers only what the bundled read-only docs server needs and has not been tested with other servers.
