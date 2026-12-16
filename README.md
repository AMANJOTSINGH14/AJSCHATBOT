# AJS (Runback): a coding agent that shows its work

**AJS** is a coding-agent app. You chat with it, or give it a project, and it reads, edits and tests the code. It works on a copy of your project first, then puts the finished changes in your folder. Commands run in a Docker sandbox, it asks before risky steps, and it proves the result with checks it did not write itself.

It is not tied to one AI company. Use **ChatGPT (sign in with your plan)**, **OpenAI, Anthropic Claude, Google Gemini or Groq API keys**, or the free built-in demo models. You can switch models in the middle of a chat, and you can **replay any step with two different models side by side** to see which one really does the job better.

> **Live demo:** [dinner-produce-sandlot.ngrok-free.dev](https://dinner-produce-sandlot.ngrok-free.dev/)
> Create an account with any email and password to try it. On your first visit, ngrok shows a short notice page; select **Visit Site** to continue.

> The demo is served from a personal machine and may occasionally be offline. If it is unavailable, please email [singhamanjot014@gmail.com](mailto:singhamanjot014@gmail.com) and I will bring it back online.

<p align="center"><img src="docs/screenshots/17-comparison-result.png" alt="Gemini 3.5 Flash-Lite and GPT-6.2 Sol continuing the same feature task from the same checkpoint; both pass every check with different steps, tokens, time and cost" width="92%"></p>
<p align="center"><sub>A real comparison: Gemini 3.5 Flash-Lite and GPT-6.2 Sol continue the same feature task from the same checkpoint, on identical files and with the same grader. Both pass every check; the difference is in how they got there (13 vs 4 steps, 27.5k vs 6.4k input tokens, $0.0111 vs plan allowance).</sub></p>

**[Live demo](https://dinner-produce-sandlot.ngrok-free.dev/)** · **[Why AJS](#why-ajs)** · **[Feature tour](#feature-tour-with-screenshots)** · **[Quick start](#quick-start)** · **[Architecture](#architecture)** · **[Models and connections](#models-connections-and-spend)** · **[Share it with friends](#share-it-hosted-accounts-and-admin)** · **[Commands](#commands)** · **[Changelog](#changelog)**

> 📸 **All screenshots are in [`docs/screenshots/`](docs/screenshots/).** They were taken from a real session using real models (ChatGPT-plan `gpt-6.2-sol` and `gpt-6-luna`, Gemini `gemini-3.5-flash-lite`) and real Docker test runs, not mock-ups. Email addresses were replaced with `@example.com` placeholders.

---

## Why AJS

A normal AI chat gives you an answer and asks you to trust it. AJS is built for the moment *after* the answer, when you need to know whether the change is right, what it touched, and whether another model would have done better.

| | Typical single-provider AI chat | **AJS** |
|---|---|---|
| **Models** | One company's models | ChatGPT plan, OpenAI, Claude, Gemini, Groq and free demo models in one app. Pick one per message, or let **Auto** choose. |
| **How you pay** | That company's subscription | **Bring your own API key**, **sign in with your ChatGPT plan**, or turn on **Free API usage only** so nothing paid can run. |
| **Your code** | Pasted into a chat box | Works on a **copy** of your folder or repo. Your original files are never changed; you get a diff and a `.patch`. |
| **Running code** | Usually not, or out of sight | Commands and tests run in a **locked-down Docker sandbox** (no network by default), and every step appears in a **timeline**. |
| **"Is it correct?"** | You find out later | **Independent checks** the agent did not write, plus an optional **LLM-as-a-judge** review of the exact diff. A failed check can never be overruled by a "looks good". |
| **"Would another model do better?"** | Start over and compare by hand | **Compare from here**: fork any checkpoint and run two models (or two handoff styles) from identical files, judged by the same checks. |
| **Rules like "don't touch `legacy/`"** | Forgotten when the chat gets long | Stored outside the conversation, re-sent in every fresh session, and **enforced** on files and commands. |
| **Long conversations** | Old messages silently drop out | A live **context window** meter, rolling summaries, and **Export / Import context** to move a conversation into a new chat or another AI. |
| **Sharing with others** | Everyone needs their own account | **Hosted mode**: friends sign up with email and password and use *your* connections without seeing your keys. You set their daily $, requests per minute and models. |
| **Where data lives** | The provider's cloud | On your machine (`.data/`, git-ignored). Saved keys are encrypted with AES-256-GCM. |

---

## Feature tour (with screenshots)

### 1. Start a chat and pick what it works on

**Chat and Code.** Two buttons at the top of the sidebar switch between two spaces, like Claude's. **Chat** (`/`) is for plain conversations. **Code** (`/code`, so it can stay open in its own tab) is for everything that works on files: sample projects, local folders, new projects and your VS Code chats, with the Agent picker (Auto / One agent / Team) and Benchmarks.

A new chat in Chat is **Just chat**. In one place you can pick the model, attach an image or PDF, import an earlier conversation, or switch to a project. Before anything is sent, AJS shows **which model will answer, which connection pays for it, and the worst-case cost of the first call**.

<p><img src="docs/screenshots/01-new-chat.png" alt="New chat screen" width="49%"> <img src="docs/screenshots/03-route-details.png" alt="Route preview showing model, connection, billing and estimated first-call cost" width="49%"></p>

**What should this chat work on?** Chat is always **Just chat**. In Code, the message box has **Runs on** (the computer, with its state, e.g. *This computer · ready* or *LAPTOP · offline since 12:40*) and one **Folder** choice:

| Folder | What the agent gets | Where the result goes |
|---|---|---|
| **Just chat** (the Chat space) | The conversation, plus any attached file | A reply. No tools, no sandbox. |
| **A folder from the list** (that computer's folders) | A copy of its saved files | Your own folders: review and **Apply in VS Code** there. Folders in the computer's projects folder: each reply's files are saved into it. |
| **New folder…** | A new, empty folder in the computer's projects folder | Each reply's files are saved into it. Files you edit yourself are never overwritten. |
| **Upload folder…** | A folder or a .zip from the device you're on, sent to that computer (up to 50 MB and 5,000 files; `node_modules`, `.git` and `.env` are left out) | Saved into the computer's projects folder, then each reply's files too. The same name again uses the folder that's there: nothing is uploaded or overwritten. |
| **Try the demo** | A copy of a bundled sample project | Proposed changes and a downloadable patch |

Send is off, with the reason, when the computer is off, isn't linked, or isn't running Runback.

### 2. Many models, your keys, your ChatGPT plan

The model picker next to **Send** lists every model you can use right now, from every connected provider. **Settings → Connections & billing** is where you add API keys, **Continue with ChatGPT** (your plan allowance, not API billing), choose default connections, and **sign out or remove a key** at any time. Removing a connection takes effect before the next model call.

<p><img src="docs/screenshots/09-model-picker.png" alt="Model picker listing ChatGPT-plan, Gemini and Groq models" width="49%"> <img src="docs/screenshots/04-settings-connections.png" alt="Connections and billing with providers and the free-only switch" width="49%"></p>
<p><img src="docs/screenshots/05-connection-openai-models.png" alt="OpenAI provider signed in with a ChatGPT plan, listing plan models and a Sign out button" width="49%"> <img src="docs/screenshots/05b-connections-keys.png" alt="API-key connections for Gemini and Anthropic" width="49%"></p>

- **Free API usage only** blocks paid and unknown tiers, with a separate opt-in for subscription usage.
- **Permissions** decide which providers may receive your code, whether file edits need approval, and whether the sandbox may use the network.
- **Models & routing** sets how Auto picks a model (Economy, Balanced or Best quality), plus tie-breaker, failover and retry options.

<p><img src="docs/screenshots/22-settings-models-routing.png" alt="Settings: Models and routing with the Auto preference, tie-breaker and failover options" width="60%"></p>

### 3. Just chat, with a visible context window

Ask anything. Follow-ups remember the conversation, even when you switch models mid-chat. Every reply has **Run details**: the model, the tokens used, **how much of the context window is left**, who reported the numbers (the provider or an estimate), the cost, and **why this model was chosen**.

<p><img src="docs/screenshots/20-just-chat.png" alt="A two-message chat with a ChatGPT model" width="49%"> <img src="docs/screenshots/21-context-window.png" alt="Run details with context window usage, tokens, cost and routing reason" width="49%"></p>

Long chats are handled for you. Recent turns are sent word for word, and older ones are folded into a rolling summary that keeps your decisions and corrections. If a reply is still running, new messages are queued.

### 4. A project run: result, approvals, timeline, proposed changes

Give it a task on a project. The agent lists, searches and reads files, makes targeted edits, and runs the tests in Docker. If you chose *ask before edits*, it pauses and shows the exact change for you to **Approve** or **Deny**.

<p><img src="docs/screenshots/10b-approval.png" alt="Run paused for approval of an exact edit" width="49%"> <img src="docs/screenshots/10-run-result.png" alt="Finished run with the agent's answer and the checks verdict" width="49%"></p>

Every reply opens into four sections:

- **Run details**: model, project, usage, context window, cost, data sharing, limits, routing reason.
- **Verification & rules**: pinned rules, what was enforced, and the verification report.
- **Timeline**: every model call, tool call, result, approval and checkpoint, in order.
- **Proposed changes**: the full diff per file, plus **Download .patch**.

<p><img src="docs/screenshots/11-run-details.png" alt="Run details" width="49%"> <img src="docs/screenshots/13-timeline.png" alt="Timeline with tool calls, results and checkpoints" width="49%"></p>
<p><img src="docs/screenshots/14-proposed-changes.png" alt="Proposed changes with a unified diff" width="49%"> <img src="docs/screenshots/12-verification-rules.png" alt="Verification report showing an independent check that failed" width="49%"></p>

In this real run, ChatGPT fixed the duplicate-alert bug and said "all tests pass", but it had also edited an existing test file. AJS's independent check caught that and marked the run **Checks FAILED**. The model's own claim is not the verdict.

### 5. Rules that survive, checks that are independent

- **Pinned rules.** "Do not edit legacy/" is saved word for word outside the conversation and re-sent in every fresh session. Path rules are **enforced**: file tools refuse the edit, the sandbox mounts the path read-only, and the result is compared against the original. Attempts are recorded even when blocked.
- **Three kinds of test evidence.** Existing tests (written before the run), agent-written tests, and **independent checks** the agent never saw, such as "new tests fail on the original code" and "pre-existing tests were not modified".
- **Requirements from your request** are listed one by one as verified, or as still needing a human.

### 6. Team mode: planner → coder ∥ test writer → reviewer → one repair

For bigger tasks, AJS can run a small team on the same model. Pick it with **Agent: Team** in Code or in VS Code (Auto decides for you; in VS Code, where you approve each command, Auto means one agent). A planner splits the work; a coder and a test writer work in parallel on separate copies; a reviewer checks the merged result; and at most one repair round fixes what the reviewer found. Each role's calls and tokens are shown.

<p><img src="docs/screenshots/31-team-verification.png" alt="Team run verification: roles, calls, tokens, independent checks, reviewer request and repair round" width="70%"></p>

In this run (ChatGPT `gpt-6.2-sol`), the reviewer found an overflow edge case. The repair round fixed it, and all 9 tests plus every independent check passed. [Team run reply](docs/screenshots/30-team-run.png)

### 7. LLM-as-a-judge: review the exact diff

Click **Review changes** after a project reply, or turn on **Review before saving** for Empty-folder projects. A separate model call sees your request, the exact diff, the agent's answer and the check results, and returns **Pass / Fail / Uncertain** with evidence for each file.

- A failed check always makes it **Fail**. A cut-short diff can never **Pass**.
- With *Review before saving*, nothing is written to your folder unless it passes. Otherwise you choose **Save to folder** or **Keep unsaved**.
- A review belongs to one exact diff, so reloading or clicking twice never pays twice.

<p><img src="docs/screenshots/40-change-review.png" alt="Change review with a Fail verdict and per-file evidence, above the diff" width="70%"></p>

Here the judge (ChatGPT) failed a change that *worked*. It said the extra regression tests went beyond the "smallest correct fix" the user asked for: a judgement that plain tests can't make.

### 8. Compare from here: two models, same starting point

Every completed step of a direct-path run saves a **checkpoint**: the agent's state plus a hash of every file. Click **Compare from here** on any checkpoint and choose:

- **Different models, same handoff**: who solves it better from this exact point?
- **Same model, different handoffs**: does a free-text summary, structured notes or the recent messages help the agent resume best?

Each branch gets its own copy of the files at that moment, the same rules, the same permissions and **the same grader**. The preview shows the worst-case spend, and paid runs need your explicit approval.

<p><img src="docs/screenshots/15-compare-from-here.png" alt="Compare from here dialog: Gemini 3.5 Flash-Lite vs GPT-6.2 Sol, handoff, spend limit and approval" width="49%"> <img src="docs/screenshots/18-comparison-branch-details.png" alt="Comparison with each branch's handoff and changes since the checkpoint" width="49%"></p>

**This real comparison** gave both models a feature task on the inventory sample: add `lowStockReport(inventory, threshold)`, test it in a new file, and document it. It forked the run after the agent had read the code (step 1):

| | Branch A · `gemini-3.5-flash-lite` | Branch B · `gpt-6.2-sol` |
|---|---|---|
| Result | ✓ **Verified**: every automated check passed | ✓ **Verified**: every automated check passed |
| Independent checks | existing tests pass · its new tests pass · new tests fail on the original code · old tests untouched | same four, all passed |
| Steps / model calls | 13 / 13 | 4 / 4 |
| Tokens in / out (reported by the provider) | 27,525 / 1,148 | 6,446 / 842 |
| Active time | 20.5 s | 23.1 s |
| Cost | $0.0111 (catalog estimate, Gemini API key) | ChatGPT plan allowance (no API billing) |
| Files changed since the checkpoint | `README.md`, `src/report.js`, `test/report.test.js` | `README.md`, `src/report.js`, `test/report.test.js` |

That is one run on one task, not a benchmark. It shows what the comparison makes visible beyond "did it work": both models delivered a verified feature, but Flash-Lite took three times as many steps and four times the input tokens to get there, while finishing slightly faster.

### 9. Portable context: Export, Import, New chat with import

- **Export context** downloads a compact Markdown brief of the chat: decisions, constraints, results and open questions, with known secrets redacted. Paste it into any AI, or import it here later.
- **Import context** attaches a brief to a chat as background, shown as a chip with its size.
- **New chat with import** starts a fresh chat that already knows the old one.

<p><img src="docs/screenshots/60-export-context.png" alt="Export context notice: messages 1-2, about 481 tokens, no model call" width="49%"> <img src="docs/screenshots/61-import-context-preview.png" alt="Import context preview showing the brief before it is attached" width="49%"></p>
<p><img src="docs/screenshots/63-import-attached.png" alt="New chat with the imported context attached" width="49%"> <img src="docs/screenshots/64-imported-chat-reply.png" alt="The new chat answering from the imported context" width="49%"></p>

In the last screenshot, a brand-new chat correctly answers "PostgreSQL… `payment_idempotency`". It knew this only from the imported brief. [New chat with import](docs/screenshots/62-new-chat-with-import.png)

### 10. Search, attachments, and the rest of the chat basics

- **Search chats**, reopen any turn, stop a running reply, queue or cancel follow-ups, delete chats.
- **Attach file**: one PNG, JPEG, WebP or PDF (up to 4 MiB) per message, sent natively to Gemini, OpenAI and Claude.

<p><img src="docs/screenshots/08-search-chats.png" alt="Search chats" width="60%"></p>

### 11. Memory across chats

- **Remembers you:** one short, editable line per fact, sorted into categories (About you, Response style, Coding, Work & goals, Learning, Interests, Food & lifestyle, Tools & setup), plus **project memory** for a project's decisions. Say "remember that…" / "forget…", or let AJS learn from your messages.
- **Cheap and cache-friendly:** Response style and About you go with every chat; other categories only when a chat is about them. A chat keeps the memory it started with, so the provider's prompt cache keeps working. Learning costs at most one short small-model call, and only when your message says something about you.
- **Past chats:** ask "what did we decide about…?" and AJS searches your earlier chats locally (SQLite full-text search), with links to them.
- **In your control:** "Saved: … Undo" under the reply; edit, delete, history, pause and reset in **Settings → Memory**; **Incognito** chats; secrets are never saved, sensitive topics only when you ask. Hosted: each person's memory is private.

<p><img src="docs/screenshots/80-memory-reply.png" alt="A real reply using memory: earlier notes and past-chat search answer where the user lived before" width="49%"> <img src="docs/screenshots/81-memory-settings.png" alt="Settings → Memory: switches, add a note, and saved notes by category" width="49%"></p>

### 12. Benchmarks

`npm run eval` runs repeatable tasks: a calculator bug, duplicate payment alerts, inventory restock, and repository exploration. **Hidden graders** run on a scratch copy the agent can't see. The **Benchmarks** screen separates measured model behaviour from deterministic harness checks: how well each handoff keeps the exact path, failed check and original instruction, and whether protected paths stayed blocked after a context reset.

<p><img src="docs/screenshots/50-benchmarks.png" alt="Benchmarks screen with measured model behaviour and harness checks" width="70%"></p>

The bundled batch shown uses scripted demo models ($0). Paid benchmark runs need `--confirm-spend`, and Auto routing only uses live results after 5 comparable runs.

---

### 13. Runback in VS Code

A sidebar chat about the folder you have open. The agent works on a frozen copy of your saved files. You review its changes in VS Code's diff view and apply them, all at once, file by file or block by block. Apply never overwrites edits you made meanwhile.

- **Fix with Runback** in the Quick Fix menu (the lightbulb) on any error or warning. On Auto, it runs on the cheapest light model.
- **Context chips**: your selection, the open file, problems, Git changes and the last terminal command (attached by default after a failure).
- **Locks**: right-click a file or folder and the agent can't change it. A 🔒 badge shows in the Explorer.
- **Timeline**: compare with any message's checkpoint, rewind files, or branch a new chat from a message.
- **Other models**: try another model on a turn, retry on a stronger one, or ask for a second opinion.
- **Starts by itself**: when Runback isn't running, the extension starts it in the background and stops it when the window closes.
- **Agent picker**: Auto, One agent or Team, for new chats and the next message of an open one.
- **On the web too**: the web app's Code space lists your VS Code chats by folder. Open one to see its progress, approvals and diffs, and continue it from the browser; the top right shows the computer and its state. A task started in the browser appears in VS Code's panel too. Apply stays in VS Code.
- **Link to Runback web**: link this computer to a hosted AJS account with a one-time code. That account's Code then shows **Your computers**, each one **online** or **offline since …**, with its VS Code chats copied (secrets removed). While the computer is on, you can send a follow-up, approve or stop from any browser, phone included. You can also start a new Code task there: **Runs on** shows the computer and the folder before Send, the folder is one the computer offers or a new project it creates, and the chat then appears in this panel for Apply. The computer does all the work with its own models and keys. You can also link it **View only**.

Install: `npm run ext:package`, then `code --install-extension vscode-extension/runback-0.1.0.vsix`. The guide is [docs/VSCODE.md](docs/VSCODE.md).

## Share it: hosted accounts and admin

Run AJS once and let friends or teammates use it from their browser:

- **Email + password sign-up**, sign-in and sign-out (optional Google sign-in).
- **Private workspaces**: each person has their own database and chats. Nobody sees anyone else's.
- **Your connections, never your keys**: people use the models you connected (including your ChatGPT plan), and they see connections read-only.
- **You are the admin**: per person, set a **daily USD limit**, **requests per minute**, and **which models** they may use (a dropdown of every model). You can also block an account. The **Usage by model** column shows each person's requests per model, today and for the last 7 days.
- **Code runs on their own computer**: anyone can link their own computer's Runback (in VS Code: **Runback: Link to Runback web**). Every Code task they start, in VS Code or on the website (from a phone too), then runs on that computer, with its own models and keys, never with your connections. Code shows **Runs on: <computer>** and the folder before Send. A new project is created and saved on that computer. Your server only runs their Just chat.

<p><img src="docs/screenshots/70-hosted-sign-in.png" alt="Hosted sign-in page" width="48%"> <img src="docs/screenshots/73-hosted-person-chat.png" alt="A signed-in person chatting with a ChatGPT model through the admin's connection" width="48%"></p>
<p><img src="docs/screenshots/78-admin-limits-saved.png" alt="Admin page: per-person daily limit, requests per minute, models dropdown (5 of 21) and usage by model" width="64%"> <img src="docs/screenshots/79-hosted-person-models.png" alt="The person's model picker now shows only the 5 models the admin allowed" width="32%"></p>

On the left, the admin gives `person@example.com` $1/day, 10 requests/minute and 5 of the 21 models, and sees their real `gpt-6.2-sol` request. On the right, that person's model picker now offers exactly those 5 models.

More hosted screens: [create account](docs/screenshots/71-hosted-create-account.png) · [person's home](docs/screenshots/72-hosted-person-home.png) · [person's read-only connections](docs/screenshots/74-hosted-person-connections.png) · [admin's app with the Admin link](docs/screenshots/76-hosted-admin-app.png) · [admin page](docs/screenshots/77-admin-page.png). Setup: [docs/HOSTED.md](docs/HOSTED.md).

---

## Quick start

You need **Node.js 18.18+**, npm, and **Docker Desktop** (for running project commands; plain chat works without it).

```bash
npm ci
npm run demo          # builds the UI, starts the server + background worker
```

Open **http://localhost:5317**. With no keys, the free scripted demo models answer, so you can try everything at $0. To use real models, open **Settings → Connections & billing** and add a key or **Continue with ChatGPT**. You can also copy `.env.example` to `.env`.

**The 2-minute demo** (no keys needed):

1. In **New chat**, click **Try the demo**, then **Send**. The task is to fix duplicate payment alerts without touching `legacy/`.
2. Open **Timeline**. A deliberately small context budget forces a fresh model session, and the pinned rule survives it. Open **Verification & rules** to see the tests, the protected files and any blocked attempts.
3. At the checkpoint after the failing test, click **Compare from here → Different models, same handoff → Start 2 branches**. Both branches fix the bug; branch B tries to edit `legacy/format.js` and AJS blocks and records it.

Full walkthrough: [docs/DEMO.md](docs/DEMO.md). For a terminal-only check of the same flow, run `npm run e2e`.

**Host it for others:** `npm run hosted:local` (preview at http://localhost:5319). The first account, or `RUNBACK_ADMIN_EMAIL`, becomes the admin. For a public HTTPS address, set `RUNBACK_PUBLIC_ORIGIN` and run `npm run hosted` behind an HTTPS proxy or tunnel. See [docs/HOSTED.md](docs/HOSTED.md).

---

## Architecture

The Express server prepares a working copy and queues the run in SQLite. A separate **background worker** claims it and drives the agent loop, so closing the browser (or even killing the worker) never loses a run. The browser reads progress, approvals and results through the API.
updated architecture
```mermaid
flowchart TD

subgraph group_web_interface["Web and editor interface"]
  node_web_app["Web app<br/>[App.tsx]"]
  node_vscode_ext["VS Code extension<br/>[controller.ts]"]
end

subgraph group_agent_runtime["Agent runtime and routing"]
  node_worker["Background worker<br/>[worker.ts]"]
  node_orchestrator["Orchestrator harness<br/>[orchestrator.ts]"]
  node_router["Model router<br/>[router.ts]"]
  node_context_manager["Context manager<br/>[contextManager.ts]"]
  node_policy["Permission policy<br/>[policy.ts]"]
  node_constraints["Stored constraints<br/>[constraints.ts]"]
  node_workspace["Workspace copy<br/>[workspace.ts]"]
  node_disclosure["Disclosure gate<br/>[disclosure.ts]"]
end

subgraph group_models_connections["Models and connections"]
  node_models_core["Model catalog core<br/>[models.ts]"]
  node_catalog["Connection catalog<br/>[catalog.ts]"]
  node_connection_store["Connection store<br/>[store.ts]"]
  node_providers_oauth["Providers and OAuth<br/>[oauth.ts]"]
end

subgraph group_server_storage["Server and storage"]
  node_server_app["HTTP server<br/>[app.ts]"]
  node_chat_service["Chat service<br/>[chat.ts]"]
  node_context_service["Context service<br/>[contextService.ts]"]
  node_db_store[("SQLite database<br/>[db.ts]")]
  node_reviews_store["Reviews store<br/>[reviews.ts]"]
  node_routing_store["Routing store<br/>[routing.ts]"]
end

subgraph group_execution_linking["Execution, review and linking"]
  node_sandbox_docker["Docker sandbox<br/>[docker.ts]"]
  node_change_review["Verify and review<br/>[changeReview.ts]"]
  node_mcp_toolset["MCP toolset<br/>[toolset.ts]"]
  node_hosted_service["Hosted service<br/>[service.ts]"]
  node_link_client["Linked computer client<br/>[client.ts]"]
end

node_user(("User"))

node_user -.->|"starts chat"| node_web_app
node_user -.->|"starts editor chat"| node_vscode_ext
node_web_app -->|"calls API"| node_server_app
node_vscode_ext -.->|"calls API"| node_server_app
node_server_app -->|"routes to"| node_chat_service
node_server_app -->|"routes to"| node_router
node_server_app -->|"imports"| node_workspace
node_server_app -->|"routes to"| node_context_service
node_server_app -->|"delegates to"| node_sandbox_docker
node_server_app -->|"provides tools"| node_mcp_toolset
node_chat_service -->|"chooses model"| node_router
node_chat_service -->|"resolves connections"| node_catalog
node_chat_service -->|"applies constraints"| node_constraints
node_chat_service -->|"reads preferences"| node_routing_store
node_chat_service -->|"uses context"| node_context_service
node_context_service -->|"delegates to"| node_context_manager
node_context_service -->|"resolves models"| node_catalog
node_context_service -->|"reads summaries"| node_db_store
node_worker -->|"runs harness"| node_orchestrator
node_worker -->|"gates calls"| node_disclosure
node_worker -->|"resolves models"| node_catalog
node_worker -->|"reads secrets"| node_connection_store
node_worker -->|"runs commands"| node_sandbox_docker
node_worker -->|"adds tools"| node_mcp_toolset
node_router -->|"reads catalog"| node_models_core
```
old architecture
```mermaid
flowchart LR
    subgraph client ["Client"]
        ui["React + Vite<br/>Chat, timeline, comparisons"]
    end
    subgraph server ["Server · Node.js + TypeScript"]
        api["Express API<br/>Run setup and hosted accounts"]
        worker["Background worker<br/>Orchestrator and agent loop"]
        tools["Tool executor<br/>Policy and approvals"]
        verify["Verification<br/>Checks and change review"]
        adapter["Provider adapters<br/>Disclosure gate"]
    end
    subgraph data ["Data · .data/"]
        db[("SQLite<br/>Run queue, state, tool journal")]
        files[("Project files<br/>Baseline, working copy, checkpoints")]
    end
    subgraph isolated ["Isolated execution"]
        docker["Docker container<br/>Read-only root filesystem<br/>Network off by default"]
    end
    subgraph providers ["External model services"]
        models["OpenAI and ChatGPT plan<br/>Anthropic · Gemini · Groq"]
    end

    ui <-->|"Tasks, approvals, results"| api
    api <-->|"Queue runs, read status"| db
    api -->|"Prepare project copy"| files
    worker <-->|"Claim runs, journal steps"| db
    worker --> tools
    worker --> verify
    worker --> adapter
    tools <-->|"Read and edit"| files
    tools -->|"Run commands"| docker
    verify -->|"Run tests"| docker
    docker -.->|"Mount working copy"| files
    adapter -->|"Allowed requests"| models
```

**[Architecture and code walkthrough →](docs/ARCHITECTURE.md)**

- **Crash-safe edits.** Before writing, the executor journals each file's expected hashes before and after. A new worker recognises an edit that was already applied, and pending approvals survive restarts. [Executor](src/core/executor.ts) · [Restart test](tests/restart.test.ts)
- **Fair comparisons.** A checkpoint stores the agent state and a manifest of file hashes. Branches restore their own copies with the same rules, permissions and grader. [Checkpoints](src/core/checkpoints.ts) · [Comparison service](src/server/compareService.ts)
- **Separate evidence.** Completion, test verdicts, protected-file checks and reviewer opinions are recorded separately, so a reply can honestly show **No automated checks applied**. [Verifier](src/core/verify.ts) · [Change review](src/core/changeReview.ts)
- **Context that fits.** The harness reserves room for the reply, moves long tool outputs behind references, compacts earlier work into notes, and can start a fresh session on the same model without losing pinned rules. [Context manager](src/core/contextManager.ts) · [Constraint ledger](src/core/constraints.ts)

To follow one turn through the code, start at the [run service](src/server/runService.ts), then the [worker](src/worker/worker.ts), then the [agent loop](src/core/harness.ts).

---

## Models, connections and spend

| Provider | Adapter | How to connect |
|---|---|---|
| **OpenAI** | Responses API | API key, or **Continue with ChatGPT** (uses your plan's allowance, not API billing) |
| **Anthropic** | Messages API | API key, or **Link your Claude organization** (operator-registered installs) |
| **Google Gemini** | `generateContent` | API key, or **Continue with Google** (your own OAuth client) |
| **Groq** | OpenAI-compatible | API key |
| **Demo** | Scripted | Nothing: works offline at $0 |

- **Auto routing** scores each message as light, standard or heavy and picks the cheapest capable model you have connected (free-tier and ChatGPT-plan models count as $0). Choose Economy, Balanced or Best quality in Settings → **Models & routing**. Each reply shows why its model was picked.
- **One run, one pinned connection.** If a key runs out of quota or is removed, the run pauses so you can retry, reconnect, or explicitly switch models.
- **Spend limits** per run and per comparison branch. Every call is checked against its worst case before it is sent. Catalog prices are estimates; the real charge depends on your connection.

### Verified with real models

| Connection | Verified live |
|---|---|
| **ChatGPT plan** | Chats, project runs with tool calls, a Team run, checkpoint comparisons (`gpt-6.2-sol` vs `gpt-6-luna`, and vs Gemini `gemini-3.5-flash-lite`), an LLM-as-a-judge review, context import, and hosted people using the admin's plan |
| **Gemini API key** | Chat, tool use, an image attachment, and a verified feature branch in a checkpoint comparison (`gemini-3.5-flash-lite`) |
| **Groq API key** | Chat (`openai/gpt-oss-120b`) |

OpenAI API-key and Claude adapters, PDF payloads, Gemini OAuth and Claude organization linking are covered by automated tests but have not yet been verified against the live services. The bundled benchmark batch uses scripted models. [Provider setup and verification record](docs/PROVIDERS.md) · [Model catalog](config/models.json)

---

## Safety and privacy

- **Sandbox.** Generated commands run in Docker as a non-root user, with a read-only root filesystem, dropped capabilities, CPU, memory, process and time limits, and **no network unless you allow it**. [Sandbox](src/sandbox/docker.ts)
- **Approvals.** Sensitive paths, whole-file replacements and unapproved commands wait for you. [Tool policy](src/core/policy.ts)
- **Disclosure gate.** Each model request is checked against the providers you allowed and stripped of known credentials. [Disclosure gate](src/core/disclosure.ts)
- **Your data stays with you.** Runs, checkpoints, copies and attachments live under the git-ignored `.data/`. Saved keys are encrypted with AES-256-GCM. [Secret store](src/connections/secretStore.ts)
- **Hosted isolation.** Separate databases per person, hashed sessions, `__Host-` secure cookies, origin checks, sign-in throttling, and spend reservations before every call. [Hosted service](src/hosted/service.ts)

---

## Commands

| Command | What it does |
|---|---|
| `npm run demo` | Build the UI and start the server + worker on port 5317 |
| `npm run hosted:local` / `npm run hosted` | Hosted preview on port 5319 / hosted service behind HTTPS |
| `npm test` | Vitest suite: worker recovery, comparisons, rules, attachments, change review, portable context, hosted accounts and isolation, browser folder sync, Docker-backed checks |
| `npm run typecheck` / `npm run check` | Type check (app + VS Code extension) / type check + all tests |
| `npm run e2e` | Ten checks against the real launcher, including killing and restarting the worker, protected paths after a context reset, and both comparison modes ($0) |
| `npm run ext:build` / `npm run ext:test` | Build the VS Code extension / run it in a real VS Code against a real server + worker (22 tests, $0; downloads VS Code into `.vscode-test/`) |
| `npm run ext:package` / `npm run ext:test:packaged` | Build `vscode-extension/runback-0.1.0.vsix` / install it into a throwaway VS Code profile and check that it starts Runback by itself ($0) |
| `npm run eval` | Key-free benchmark; writes a report under `.data/evals/` |
| `npm run test:live` | Opt-in live provider calls using `.env` keys (may cost money) |
| `npm run server` / `npm run worker` / `npm run sandbox:pull` | Run the services separately / pull the sandbox image |
| `npm run dev:web` / `npm run build:web` | Vite dev UI / production UI build |

## Changelog

### In progress: the VS Code extension
- **Works today:** install the .vsix, link the computer with a one-time code (**Runback: Link to Runback web**), see its VS Code chats in the browser and send it tasks from any browser. The computer the website runs on can be linked too.
- **Next:** sign in from VS Code (the panel locked until linked); **Use this version** that also applies; chat rules only from what you type, not from attached files; VS Code chats first in the Code list, with clean titles; Apply from the browser when VS Code has no unsaved edits; a self-contained .vsix that needs no repository and can use the website's models within the admin's limits.

### 2026-12-10
- **Code from anywhere:** the message box has **Runs on** (each computer with its state) and one **Folder** choice: the computer's folders, **New folder…** or **Upload folder…** (a folder, files or a .zip, up to 50 MB; sent to that computer). The same folder name again uses the folder that's there. The top right shows the chat's computer instead of "Sandbox ready". The message box's controls wrap instead of overlapping, and a chat's top bar stays on one line.
- **Less disk for VS Code chats:** a finished turn that is no longer in use keeps only the files the agent changed. Its other files share that turn's starting version (hard links), so 10 turns of a project take about 4 times its size instead of 12.
- **Code runs on your own computer:** a Code task started on the website, from a phone too, runs on the linked computer you choose (**Runs on**), in a folder it offers or as a new project saved there. Your server no longer runs people's Code tasks.
- **Link your computer:** every hosted account can link its own computers. Their VS Code chats are copied to Code with secrets removed, with an online / offline sign, and you can continue them from the browser while the computer is on (or link View only).
- **Chat | Code:** the web app has two spaces. Code (`/code`) holds projects and your VS Code chats, with the connection signs and the Agent picker (Auto / One agent / Team), also in VS Code.
- **Runback in VS Code:** a sidebar chat with safe Apply, faster snapshots and live replies, other models on a turn, locks and a checkpoint timeline, Fix with Runback, a terminal chip, automatic start, and a .vsix package.

### 2026-12-08
- **Memory across chats:** preferences and project decisions, editable in Settings → Memory, with Undo under each reply and Incognito chats.
- **Past-chat search:** local full-text search finds earlier chats, and replaced notes answer "where did I use to live?"-style questions.
- **Low cost:** memory is fixed per chat (prompt caching keeps working); learning uses one small-model call, only when a message is about you.

### 2026-12-07
- **Smart Auto routing:** each message is scored light / standard / heavy and sent to the cheapest capable model; Economy, Balanced or Best quality preference.
- **Reliability:** Auto chats fail over to a same-tier backup model on rate limits, outages or timeouts; one-click retry on a stronger model.
- **Prompt caching:** Claude requests use cache markers; costs count cached tokens at the cached price.
- **Visibility:** a routing badge on every reply; model cards and a routing log in Settings → Models & routing.

### 2026-12-05
- Hosted accounts with per-person admin limits, LLM review of file changes, portable chat context, image and PDF attachments.
- Initial release.

## Current scope

Project verification targets Node.js projects. Checkpoints are saved on direct-path project runs. Team roles work in separate copies, and plain chat has no tool steps to checkpoint. Branch restoration skips symlinks. Token and cost figures are estimates unless marked "reported by the provider", and four synthetic benchmark tasks say little about other repositories. The [architecture walkthrough](docs/ARCHITECTURE.md) maps each of these to the code.

**Stack:** TypeScript · Node.js · Express · React + Vite · SQLite (`better-sqlite3`) · Docker · Vitest
