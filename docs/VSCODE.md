# Runback in VS Code

A sidebar chat about the folder you have open. The agent works on a **copy of your saved files**. You review its changes in VS Code's own diff view and apply them. Apply **never overwrites work you did meanwhile**, and the panel always tells you **exactly what was tested** and whether your files still match it.

<p><img src="screenshots/90-vscode-changes-ready.png" alt="The Runback panel: a finished reply, two changed files ready to apply, checks passed on the agent's version" width="100%"></p>

## Set it up (2 minutes)

You need Node.js 18.19+ on PATH, VS Code 1.93+, and Docker Desktop for checks and commands (without Docker, file edits still work, commands are refused, and results say "Not tested").

```bash
npm install
npm run ext:package    # builds vscode-extension/runback-0.1.0.vsix
code --install-extension vscode-extension/runback-0.1.0.vsix
```

Open your project folder in VS Code and click the **Runback** icon in the activity bar. The first time, use **Where is Runback?** to pick this repository (it's stored in the setting `runback.enginePath`). The panel then starts Runback by itself (see below) and connects.

To work on the extension itself instead, open this repository in VS Code and press **F5** ("Runback extension (F5)"). A second VS Code window opens, the **Extension Development Host**, with the extension loaded from `vscode-extension/dist` (`npm run ext:build`).

- **Not running?** The panel starts Runback in the background: the server and the worker, with Node.js from PATH, no terminal window (setting `runback.autoStart`, on by default). Their output goes to the **Runback** output channel. If the usual port (5317) is taken, it retries once on a free port. A Runback started this way stops when this VS Code window closes; a reply that was running continues at the next start, as after a worker restart. A Runback you started yourself (`npm run demo`) is used as it is and never stopped.
- **It can't start?** If Node.js is missing or older than 18.19, Runback's dependencies aren't installed, or the server stops while starting, the panel says why and offers **Start Runback**, which opens a visible terminal in the Runback folder running `npm run demo`, and **Try again**.
- **Runback is somewhere else?** Use **Where is Runback?** to pick the folder (setting `runback.enginePath`). If you moved its data folder with `HANDOFF_LAB_DATA_DIR`, set `runback.dataDir` too.
- **No API keys?** Pick a scripted model (e.g. *Mock · VS Code edits (named files)*) to try everything at $0. Real models work once connected in the web app (Settings → Connections & billing).

## Using it

1. **Ask.** The composer attaches context as chips you can switch off with ×: your selection and the active file (on by default), and Problems and Git changes (off by default). Each chip shows its estimated token count. Before the first message the panel shows which model Auto picks, why, and what the first call can cost at most. If files have unsaved edits, it asks whether to **Save all and send** or **Send anyway**, because the agent only sees saved files.
2. **Watch.** Each step appears as it happens (the engine pushes it to the panel), with an elapsed timer such as "Waiting for <model>… 14 s". If the worker stops sending heartbeats, the panel says so and offers Stop and Retry.
   **Approve.** When the agent wants to do something that needs your OK (any command outside the short safe list: `npm test`, `npm run build`/`lint`/`typecheck`, `node --test`, `npx tsc --noEmit`), the panel shows the exact command with **Approve** and **Deny**.
3. **Review.** **Changes** lists every added, modified or deleted file. Click a name for VS Code's diff (your file ↔ the agent's version). Nothing in your folder has changed yet.
4. **Apply** (all, or file by file), or **Discard**.
5. **Check.** **Tested** says what the checks ran on and whether your saved files match it. **Re-run checks on my files** runs the project's checks on your saved files in Docker ($0, no model).

<p><img src="screenshots/91-vscode-live-progress.png" alt="Live progress while the agent works; you keep editing app.js meanwhile" width="100%"></p>

## Where commands run

Choose next to the model picker (**Run: this computer** / **Run: Docker**), or with the setting `runback.runCommands`. A chat keeps its choice from turn to turn, and switching applies from the next turn.

| | **This computer** (default) | **Docker** |
|---|---|---|
| Works like | Claude Code: a real shell (`cmd.exe` on Windows, `/bin/sh` elsewhere) with your installed tools | A real shell (`/bin/sh`) in one container (Alpine Linux, root, network on) for the whole reply |
| Installing things | The agent installs what the project needs, as in a terminal: `npm install`, `pip install`, `gem install rails`, `winget install … --accept-package-agreements`. The next command finds a newly installed program, because the PATH is re-read from Windows before each command. Installs land on your computer (packages in the working copy, global tools system-wide), so approve with care | The agent installs with `apk add --no-cache …`, `npm install`, `gem install …`; it stays for the rest of the reply and disappears with the container. Nothing is installed on your computer |
| Command line | Pipes, `&&`, quotes and redirects work. On Windows, `./program` becomes `.\program` and `python3`/`pip3` become `python`/`pip` | Pipes, `&&`, quotes and redirects work |
| You approve | **Every** command, shown exactly as it will run | Every command outside the safe list (`npm test`, `npm run build`/`lint`/`typecheck`, `node --test`, `npx tsc --noEmit`) |
| Where | Starts in the turn's working copy. Your folder changes only on Apply, but an approved command can reach anything you can | The working copy, mounted at `/workspace`; nothing else of your computer |
| Time limit | 10 minutes per command (installs); Stop works any time | 10 minutes per command; Stop works any time |
| Needs Docker | No | Yes (Docker Desktop running) |

There is no keyboard input: an installer that waits for an answer gets end-of-input instead of hanging, and the agent is told to use `-y` / `--yes`. On this computer, API keys, tokens and secrets are removed from the command's environment, and Stop or the time limit kills the whole process tree. The automatic checks after a reply always run in Runback's locked Docker sandbox (plain commands, no shell), because they run code the agent wrote and nobody approves them. When you press **Re-run checks on my files** in "This computer" mode, they run on your computer. Only the token-protected VS Code routes can choose "this computer" or Docker; the web app and the hosted service keep the locked sandbox, which still refuses shell syntax.

Checked on Windows: an npm package installed and used on this computer; in Docker, Ruby + Rails 8.1 installed, `rails new`, `bundle install` and `bin/rails runner` (about 3 minutes in all); C++ (g++), Python, Java and .NET builds run on this computer.

### Approve: Ask / Auto

Next to **Run:** in the panel (or the setting `runback.autoApprove`, default off). On **Auto**, everything the agent would ask about goes ahead without asking: commands, installs (including `winget` on this computer), whole-file replacements, and reading files that may hold secrets such as `.env` (whose contents are then sent to the model). Policy denials still apply (unknown tools, paths outside the working copy, shell syntax in the locked sandbox). Switching to Auto while a request is waiting approves it within a moment. Each chat remembers its choice for follow-ups, and **Stop** still works. Only the token-protected VS Code routes can turn it on: a web request can't (`sanitizeSettings` drops it), and a run without a VS Code folder never auto-approves.

### Programs that keep running, and missing tools

- **Servers and watchers.** The model starts them with `run_command` and `background: "true"`. It gets the first output after up to 8 seconds, tests the program with other commands (for example `curl`), and reads its output or stops it with `command_output`. At most 5 run at once. All of them stop when the reply ends (on this computer, the whole process tree). The approval card says "keeps running in the background until the reply ends".
- **A missing program.** When a command fails with "not found" or "is not recognized", Runback adds a note to the result with the install command for that runner. In Docker that's the Alpine package (e.g. `apk add --no-cache go`); on Windows it's the `winget` command with the program's ID. The model is told to install it and run again, and not to switch languages. If you deny the install, it tells you what to install.
- **Changes stay clean.** Build output the model's tools create is hidden from Changes when a `.gitignore` in the working copy excludes it (for example `target/` after `cargo init`). Python caches and `.venv` are always hidden.

### Checked with a real model (gpt-6-luna on the ChatGPT plan, 10 requests, $0)

| # | Runner | Task | Result |
|---|---|---|---|
| 1 | this computer | Python script | ✅ ran, correct output |
| 2 | this computer | C++ tic-tac-toe | ✅ `g++ … && ./tictac` compiled and ran |
| 3 | this computer | Express server | ✅ `npm install`, server in the background, `curl` OK; stopped after the reply |
| 4 | Docker | Go (not installed) | ❌ the model gave up and printed the numbers with Node. Led to the missing-program note |
| 5 | Docker | Go, again | ✅ `apk add --no-cache go && go run main.go` |
| 6 | Docker | Ruby Sinatra server | ✅ installed Ruby, Sinatra, puma and curl; HTTP 200 |
| 7 | Docker | Rust with cargo | ✅ built and ran. Changes listed `target/` build files, which led to the `.gitignore` rule (now 4 files) |
| 8 | this computer | Ruby (not installed) | ⚠️ honest, but didn't try to install. Led to the shell system prompt |
| 9 | this computer | Ruby, again | ✅ proposed `winget install --id RubyInstallerTeam.RubyWithDevKit.3.3 …`; the test denied it (nothing installed on the PC), and the model gave the exact command |
| 10 | Docker | Flask server | ✅ installed Python and Flask, server in the background, HTTP 200 |

## The Apply rules

Every decision compares **your file now** with the version the turn started from and the agent's version. "Your file now" is the open editor's text, unsaved edits included, or the file on disk. Line endings (CRLF/LF) and a leading byte-order mark don't count as differences.

| Your file now | Modified by the agent | Created by the agent | Deleted by the agent |
|---|---|---|---|
| Same as the turn's start | **applied** | n/a (the file didn't exist) | **deleted** |
| Doesn't exist | conflict | **created** | already done |
| Same as the agent's version | already applied | already applied | n/a |
| Anything else (your edits, saved or not) | **conflict: untouched** | conflict: untouched | conflict: untouched |

- **One edit for all text changes.** All modified text files go into one VS Code edit, which either applies completely or not at all. Each file changes only in the span that differs, keeping your file's own line endings. **One Ctrl+Z undoes the whole Apply in every file** (verified in VS Code 1.150.0, see Tests). New and deleted files follow as separate steps, each reported.
- **Saving.** Files that were saved before Apply are saved after it. Files with unsaved edits stay unsaved.
- **Never merged, no conflict markers.** With Auto Save on, markers would be written straight to disk. For a conflict, open **Agent's change** or **Your change** (each a diff from the turn's start) and combine them yourself, or ask the agent in a new turn.
- **Binary and non-UTF-8 files** are listed but never applied. **Show agent's copy** reveals the file so you can copy it yourself.
- **Apply part… (Milestone 19).** For a modified text file, pick which of its change blocks to apply. The result is exactly the turn's starting version plus the blocks you picked, in your file's line endings. The same rule as Apply holds: only when your file, unsaved edits included, is still the turn's starting version; otherwise nothing is written. One Ctrl+Z undoes it.

<p><img src="screenshots/92-vscode-conflict-kept.png" alt="You edited app.js during the run and left it unsaved: Apply kept your text (conflict), applied lib.js, and the Tested box says your saved files differ from what was tested in app.js" width="100%"></p>

## Each turn starts from a frozen snapshot

When a turn starts, the worker copies your **saved** files. It does this at turn start, not at send time, so edits you save while a message waits in the queue count. In a Git repository only the files Git would list are copied (`git ls-files --cached --others --exclude-standard`), so ignored files like `.env` and `dist/` stay out. That copy is the turn's starting version and never changes.

If you neither applied nor discarded a change from the previous turn, it is **carried into the next turn**, as long as you haven't edited that file since. If you have, the change is **dropped**, and the reply says which file and why. Nothing is ever merged.

### Faster turns for bigger folders (Milestone 18)

Every turn still has its own complete, frozen starting version, but later turns don't copy what you haven't changed:

- A file whose size, modification time, change time and file id are all exactly as when the previous snapshot of this folder copied it becomes a **hard link** to that snapshot's file: no copy. Anything else is copied. So is a file saved within 2 s of that snapshot, because its timestamp can't prove it is unchanged. A link that fails (another drive, the link limit) also falls back to a copy. Links only ever join Runback's own snapshots, never your folder.
- The agent's working copy is always a **real copy**, made from the turn's starting version, so the agent can never change a starting version.
- Each snapshot keeps a small manifest next to it (path → content key + file stat). Changes, carry-forward and "what was tested" read the manifest and re-read only files whose stat changed.
- Nothing writes into a starting version anymore. "Did this also fail on the original code?" runs on a scratch copy.

Measured on this PC (Windows 10, a busy disk, so times vary by up to 2× between runs). Snapshot of an unchanged folder:

| Project files | M17 (every turn) | M18 first turn | M18 later turns | Changes list, M17 → M18 |
|---|---|---|---|---|
| 1,000 | 3.7–7.6 s | 3.2–6.0 s | 1.9–4.2 s | 1.0–1.1 s → 0.25–0.33 s |
| 5,000 | 13.7–42.5 s | 13.3–45.7 s | 5.5–17.1 s | 4.3–7.8 s → 0.8–2.8 s |

Most of what remains is creating the agent's copy (one new file per project file). The panel warns above 5,000 project files.

### Old turns keep one copy (Milestone 25)

Each turn's working copy is a full copy, and it used to stay until you deleted the chat: 10 turns of a project took about 12 times its size. Now, once a turn is finished and no longer in use, each file the agent didn't change in its copy becomes a hard link to that turn's starting version, so it's stored once. The turn's files, its changes and its diffs stay exactly the same.

- **Still full copies:** the chat's latest turn in which the agent worked, its tries with other models, the turn its unapplied changes came from, and every newer turn. Those are the copies Apply, the next message and Try with another model use.
- **Only identical files:** a file is linked only if its bytes are the same as the starting version's (a change of line endings counts as a change). Team role copies and check scratch copies of a finished turn are linked the same way.
- **Safe to interrupt:** each file is replaced in one step (a link under a temporary name, then a rename). A file that is open or locked is left as it is. Links stay well under Windows' limit per file, so later snapshots can still link.
- **Never in your way:** it runs in the worker only after it has been idle for 3 seconds, pauses between files when a reply starts, and also handles older chats once when the worker starts.

Measured on this PC (Windows 10), a scripted VS Code chat of 10 turns, each changing one file. Size on disk counts each hard-linked file once:

| Project | Before (10 turns) | After (10 turns) | Turn snapshots, before → after | Background work after the last turn |
|---|---|---|---|---|
| 1,000 files, 3.9 MB | 46.3 MB (11.9×) | 15.2 MB (3.9×) | 0.9–3.3 s → 1.1–2.6 s | 34 s |
| 5,000 files, 19.5 MB | 231.5 MB (11.9×) | 76.0 MB (3.9×) | 3.9–5.2 s → 4.0–4.7 s; all 10 turns 89.7–91.5 s → 90.0 s | 134 s |

What remains is one shared starting version, the two copies still in use, and each turn's small file lists. Linking takes about 3 ms a file on this disk (the link and the rename), which is why it waits for idle time. Before that rule, compacting while turns ran back to back made them up to 19% slower.

### The reply while it's written (Milestone 18)

The panel follows a reply over a live stream from the engine (`GET /api/editor/runs/:id/stream`, Server-Sent Events, same token). New steps, approvals and status arrive as they happen. For models that stream, the reply's text appears word by word. If the stream isn't available (an older engine, or a proxy), the panel asks every 0.7 s instead; with polling the text still appears, in bigger pieces. The Runback output channel notes the switch.

Which models stream: OpenAI (ChatGPT plan and API key) and Anthropic, plus the scripted mocks. Gemini and OpenAI-compatible providers (Groq) still send the whole reply at once. With those, you see "Waiting for the model…" and then the steps. Streaming is tested against fake provider streams; it hasn't been verified against the live providers.

## What was tested vs what you have

When the run's final checks execute, Runback records a fingerprint of every file they ran on. The Tested box then shows one of these:

- **Checks passed / failed on the agent's version.** After a full Apply: "Your saved files match what was tested". After a partial Apply or your own edits: "differ from what was tested in N file(s)", with the files named.
- Open files with unsaved edits are named and not compared ("save to include them").
- **Not tested** when no check command actually ran (for example, a project with no detectable checks). It never says "passed" in that case.
- **Re-run checks on my files** adds a check-only turn to the same chat: a snapshot of your saved files, the project's checks in Docker, and a new fingerprint marked "your saved files".

## Other models, a stronger retry, a second opinion (Milestone 19)

Under Changes, **This turn** works on the chat's latest turn in which the agent worked:

- **Try with this model.** Runs the same message, with the same earlier conversation, on the model you pick. It starts from exactly the files that turn started with (its frozen starting version, linked, plus the same unapplied changes it continued), even if you have edited your folder since. It isn't a new message: the chat, its Changes and the turn itself stay as they are. Each try is listed with its status, checks, files changed and cost, and **Show changes** opens its diff. A try that wants to run a command shows Approve / Deny on its row, and **Stop** ends a try. Up to 5 tries per turn. Picking a model from another provider allows that provider to receive this chat, as when you switch model.
- **Use this version** makes a finished try the turn's result. Changes and Apply, what was tested, the unapplied changes your next message continues, and the reply the next message sees in the chat history all follow it. **Switch back** returns to the turn's own version. Both work only for the latest turn and only while no reply is running. A stopped try can't be used.
- **Retry on a stronger model.** After failed checks, a failed turn, the output limit or a refusal, the panel shows the engine's offer (Milestone 15): the stronger connected model, its typical cost per call and the most its first call can cost. One click sends the same message to it as the next turn. Scripted models have no stronger version, and the panel says so.
- **Second opinion.** The model you pick reviews the changes in use with the Milestone 11 review: read-only, nothing is changed. Only that model's provider receives the diff, for that review only, and the chat's own data-sharing setting doesn't change. The panel shows the verdict, explanation, notes and cost. Asking the same model about the same changes returns its saved result; another model makes a new review. Scripted models use the scripted judge.

Runback stores tries, the version in use and reviews in its database (`runs.alternative_of`, `runs.adopted_alt`, `change_reviews.reviewer`). Deleting a chat deletes its tries. An incognito chat's tries are incognito too.

## Locks you can see (Milestone 20)

Right-click a file or folder in the Explorer (or an editor tab) and choose **Runback: Lock for the agent**. You can also use the command palette, or **Lock a file or folder…** in the panel's **Locks** section.

- **What a lock does.** The agent can't change the file, or anything inside the folder. Its file tools are refused, its commands see the path read-only in Docker, and anything a command still changes there is put back (the Milestone 5 enforcement). The reply says what it couldn't change.
- **Where it applies.** A lock belongs to the folder: every Runback chat in this folder, every later message and every try of a turn. Runback keeps locks in its database, never in your folder. A reply that's already running keeps the locks it started with, and the panel says so.
- **Where you see it.** The Explorer shows a 🔒 badge and a greyed name (also on files inside a locked folder). A locked file's editor shows a banner at the top with **Unlock**. Paths protected by a rule in the open chat's messages ("Do not edit legacy/.") get the same badge, with the rule as the tooltip.
- **Your own edits.** You can still edit a locked file yourself. The lock is for the agent only.
- **Earlier changes.** An unapplied change the agent made before you locked a file isn't continued into the next turn (the turn says why). Changes tags the file "locked", and Apply and Apply part skip it. Unlock it to apply that change.
- **Unlocking.** Use **Unlock** in the banner, the Locks section or the Explorer. The agent may change the file from the next message on. Locks aren't copied from message to message like the rules you write in messages, so removing a lock really removes it.

A lock doesn't make Auto choose a stronger model, and a turn that changes nothing doesn't run checks just because a folder has locks.

## Timeline: compare, rewind, branch (Milestone 20)

Each message's turn saved a frozen copy of your saved files when it started. The panel's **Timeline** lists these checkpoints, newest first, with the message, model, result, cost and how many other models tried it:

- **Compare with now** lists the files that differ between that checkpoint and your folder now: changed, new since, or deleted since. Pick one to open it in VS Code's diff view, with the checkpoint on the left and your file on the right.
- **Rewind files…** puts files back exactly as they were at that checkpoint. You pick the files (all are selected) and confirm. Files created since are deleted, and files deleted since are recreated. All text changes are one edit, so one Ctrl+Z undoes them. A file with unsaved edits is skipped, never overwritten. The chat itself doesn't change.
- **Branch from here** starts a new chat from that message. The new chat gets the conversation before that message as background (the Milestone 12 context export, cut at that point, with secrets removed), and the message is put in the input box for you to edit. You can also rewind your files to that checkpoint in the same step. The original chat stays as it is. If the earlier conversation is too long to carry as it is, the chat's own model first condenses it (one model call on that chat's connection). The panel shows this, and you can send once it's ready.

A checkpoint whose copy of your files no longer exists is listed with the reason.

## Fix with Runback (Milestone 21)

On an error or a warning in a file of the folder, VS Code's Quick Fix menu (the lightbulb, or Ctrl+.) offers **Fix with Runback: <the problem>**. It starts a new chat with one message: the file, the line, the problem as VS Code reports it (with its source and code, e.g. `eslint no-unused-vars`), and the numbered lines around it. The usual chips aren't attached, because the message carries its own context.

- **On Auto** a quick fix counts as light work: the cheapest light model you can use, with "It is a quick fix of one reported problem (Fix with Runback)" in the routing explanation, and no tie-breaker call even when the rules can't place the message. A model you picked is used as is.
- **Nothing changes until you press Apply.** Changes, the Apply rules, the checks and **Retry on a stronger model** work as for any other message.
- It isn't offered for files outside the folder, or for hints and information.

## The terminal chip (Milestone 21)

With VS Code's shell integration (on by default for PowerShell, bash, zsh and fish), the last command you ran in a VS Code terminal becomes a chip: **Terminal: <command> (exit N)**. It holds the command, its exit code and the end of its output, with colours and other escape codes removed and progress bars reduced to their last state. It's cut to the last 4,000 characters or so, and shows its token estimate like any chip.

- It's attached by default when the command failed in the last 10 minutes. Otherwise it's one click away. Once sent, it isn't attached again by default until you run another command.
- Only terminals in this folder count (or terminals whose folder VS Code doesn't know).
- Without shell integration (some shells, or when it's turned off) there's no terminal chip. Nothing else changes.
- VS Code's PowerShell integration reports any failure as exit code 1, so the chip says "(exit 1)" whatever the program returned.

## The Agent picker (Milestone 22)

Next to **Run:** and **Approve:** in the panel (or the setting `runback.agent`, default Auto). The web app's Code space has the same picker.

- **Agent: Auto.** Runback decides. In VS Code this means one agent, because commands run in your shell (on this computer or in Docker) and you approve each one: two agents would ask you twice for the same commands and installs.
- **Agent: One agent.** One agent does the whole task.
- **Agent: Team.** A planner, then a coder and a test writer in parallel, a reviewer, and at most one repair. It makes more model calls, and two agents may ask you about commands. A scripted mock can only play one agent, so with one the turn says so and runs one agent.

The choice is the default for new chats. Changing it on an open chat applies from its next message (a reply that's running keeps the one it started with). The turn's routing details say which path ran and why.

## Your VS Code chats on the web (Milestone 22)

The web app (`npm run demo`, http://localhost:5317) has two spaces, **Chat** and **Code**: the two buttons at the top of the sidebar. **Code** (`/code`) lists your VS Code chats grouped by folder, next to the web app's own projects. Since Milestone 26 the sidebar has no status signs. Whether a computer is ready shows in the message box (**Runs on**) and at the top right, and a folder open in VS Code says so in the **Folder** list (see Code from anywhere):

- **This computer · ready** while a worker that runs VS Code chats is running (the one VS Code starts, or `npm run demo`); otherwise **Runback not running**. The hosted service's own worker doesn't count: it never runs VS Code chats.
- **open in VS Code,** for each folder in the list. While connected, the extension reports its folder every few seconds; a folder counts as open for 30 seconds after the last report.

Opening a VS Code chat on the web shows its messages, live progress, Approve / Deny, and the changed files with their diffs. A message sent from the web runs like one sent in VS Code: a fresh snapshot of the folder's **saved** files, with the chat's model and settings. **Apply and Discard stay in VS Code**, because only VS Code can see your unsaved edits, and Apply never overwrites them. When this computer's Runback is offline, the web's reply box is off and says why.

The web app on this computer shows this computer's chats. To see and continue them on a Runback website, from anywhere and with any account, link the computer (next section).

## Link to Runback web (Milestone 23)

Every account on a Runback website (the hosted service, docs/HOSTED.md) can link its own computers. The website then shows that computer's VS Code chats in **Code → Your computers**, and while the computer is on you can continue them from the browser. **The work still happens on the computer**: its Runback and VS Code, with its own models and keys. The website only shows copies and relays your requests.

1. On the website: **Code → Link a computer**. It shows its address and a one-time code (`ABCD-EFGH`, valid for 10 minutes; a new code replaces the old one).
2. In VS Code: **Runback: Link to Runback web** (Command Palette). Enter the address and the code. The confirmation says what is copied and what the website can do. Choose:
   - **View and continue from the browser**: the website can send follow-ups, approve or deny commands, stop a reply, and start new Code tasks on this computer (next section). Tasks started from the website always use Approve: Ask.
   - **View only**: the website shows the chats and can't send anything. The computer refuses requests too, not just the website.
3. **Runback: Unlink from Runback web** in VS Code, or **Unlink** next to the computer on the website, ends the link. Either way the website deletes its copies; your chats on the computer stay.

What the website gets, within a few seconds of each change: each VS Code chat's title, messages, replies, status, model, cost, the last 80 progress lines, pending approvals, and the changed files with their diffs (up to 100,000 characters per file and 600,000 per chat; larger diffs say "open it in VS Code"). **Secrets are removed first** with the same scrubber as Export context: your saved keys, and text in the usual key formats (API keys, GitHub and Slack tokens, Bearer tokens, private keys), become `[redacted]`. The copies stay readable on the website while the computer is off. **Apply and Discard stay in VS Code.**

**Online / offline.** The computer's Runback keeps one outgoing HTTPS request open to the website (long polling, renewed every 25 seconds). No port is opened on your computer, so it works behind a home router. The website shows the computer as **online** while that request is alive (within the last 40 seconds), otherwise **offline since …**. While it's offline, or linked View only, the website's buttons are off and say why. A request that gets no answer within 2 minutes is shown as failed.

**Rules.** A computer links to one account at a time; an account can link several computers. The Runback the website itself runs on can be linked too (since 2026-12-10, at the user's request): the account it links to then sees its VS Code chats and can send it tasks, which run there with its keys, as with any linked computer. Each account sees and acts only on its own computers: the website checks the account on every request. Chats from a linked computer never use the website's model connections; that computer's own keys pay for them.

## Code tasks run on your computer (Milestone 24)

On a Runback website, **every Code task runs on a computer you linked**, whether you start it in VS Code or on the website, from a phone too. That computer's Runback reads and edits the files, runs the commands and the checks, and calls the models with its own keys. The website relays the request and shows the progress. For people, it never runs a Code task itself (their Just chat still runs there).

**Before Send**, Code shows **Runs on: <computer>** and the folder, e.g. *Runs on **LAPTOP** · `C:\Users\me\shop`*. With several linked computers you pick one in **Runs on**. Then:

- **Project folder** lists the folders that computer offers: folders with VS Code chats, folders open in VS Code with Runback, and the folders in its projects folder. **The computer decides**: it sends the list, and it checks the folder again when the request arrives. A path from the browser that isn't on the list is refused, by the website and by the computer. A folder picked on your phone or another device is never treated as a folder on the computer.
- **New project…** (since Milestone 26: **New folder…**) takes a plain folder name of at most 60 characters: no `\ / : * ? " < > |`, no leading dot, no dot or space at the end, not a reserved Windows name such as `con`. The computer creates `<projects folder>/<name>`. Since Milestone 26, a name that's already there is that folder: the task runs in it and nothing new is made. The projects folder is `~/Runback Projects`, or the VS Code setting **`runback.projectsFolder`** (used when VS Code starts Runback; for a Runback you start yourself, set `RUNBACK_PROJECTS_DIR`).
- The model, the Agent (Auto / One agent / Team) and **Commands** (as in this folder / on the computer / in Docker there) are chosen there too. Each of them runs on the computer: Team's agents and their checks too.

**Your files stay safe.** A task in an existing folder works on a copy of its saved files, as in VS Code. The chat appears in VS Code's Runback panel within seconds, and **Apply** there writes the changes, never over your edits. A **new project** has nothing to keep, so each finished reply's files are saved into its folder on the computer, with the Empty folder rule: a file you changed since the reply started is kept, and the progress says so (*Saved to the folder: 1 file written; kept your version of notes.txt*). Follow-ups in that chat save the same way.

**Can't send?** With no linked computer, Code shows the setup steps (install Runback for VS Code, **Link a computer**, **Runback: Link to Runback web**). When the chosen computer is offline, or linked View only, Send is off and says why. A request sent just before the computer went offline fails after 2 minutes, with the reason.

**Older project chats.** Before Milestone 24, a person's sample and Empty-folder projects ran on the website. Those chats stay readable, but they can't continue there: start the task again on your computer.

## Code from anywhere (Milestone 26)

The same Code chats, from VS Code or any browser, on a laptop or a phone. **The work always happens on your computer**; the browser shows the chat and sends what you type. The local web app (http://localhost:5317) works the same way for **This computer**.

**In the message box:**

- **Runs on** lists where the task can run, each with its state: *This computer · ready* (the local app, and the admin on the website), and your linked computers: *LAPTOP · ready*, *LAPTOP · offline since 12:40*, *LAPTOP · Runback not running*, *LAPTOP · view only*. **Send is off, with the reason,** when the computer is off, isn't linked to your account, or isn't running Runback (VS Code closed).
- **Folder** is the only project choice. It lists that computer's folders (folders with VS Code chats, folders open in VS Code, and the folders in its projects folder), then **New folder…** and **Upload folder…**. The sample project is only behind **Try the demo**.
- The top right of a Code chat shows its computer and state, instead of "Sandbox ready".

**Where the changes go.** A folder in the computer's projects folder (made by New folder or Upload) gets each reply's files saved into it, with the Empty folder rule: a file you changed meanwhile is kept. Your own folders elsewhere are worked on in a copy, and you apply the changes in VS Code there, as before.

**Upload folder…** sends a folder from the device you're on to the computer:

- On a desktop browser: **Choose a folder**. On a phone: **Files or a .zip** (the browser unpacks the .zip).
- `node_modules`, `.git` and `.env` files are left out, so secrets in `.env` stay on your device.
- The limit is 50 MB and 5,000 files. A bigger folder is refused before anything is sent: *Open it in VS Code on your PC, then pick it in the folder list.* For a big repository, the browser is for the chat and the instructions ("create a file", "run it"); the files stay on the computer.
- The computer writes the folder into its projects folder under a hidden temporary name and renames it when complete, so a failed upload leaves nothing behind. On the website, the files wait in the website's `link-uploads` folder only until the computer has them (deleted after its answer, or after an hour).

**The same folder again.** If the computer already has a folder with that name, nothing is uploaded, no new folder is made and nothing is overwritten: the task runs in the folder that's there. The browser checks the computer's folder list first and says so before Send (*“shop” is already on LAPTOP … nothing is uploaded*). The computer checks again when the request arrives. It uses `<projects folder>/<name>` first, else the one listed folder with that name; with two folders of that name it asks you to pick one from the list.

**Both ways.** A chat started in the browser is a VS Code chat on that computer: it appears in the Runback panel of that folder within seconds. A chat started in VS Code appears in the browser (the local app's Code list, and the website's copy of a linked computer). Either side can continue it.

## Security

- On start, the server writes `<data dir>/engine.json` (port, process id, a random 32-byte token). It removes the file on exit if the file is still its own.
- Every `/api` request must come to a loopback Host (this blocks DNS rebinding). An Origin header, if present, must be a loopback origin (this blocks other websites). `/api/editor/*` additionally requires `Authorization: Bearer <token>`.
- The token stays in the extension host. The panel's web page can't reach the network at all: a strict Content-Security-Policy allows only the extension's own script (by nonce) and styles.
- **The link token** (Milestone 23) is kept in `<data dir>/link.json`, readable only by you: mode 0600 on macOS and Linux; on Windows the file's permissions allow only your user, set before the token is written. It never goes into SQLite, logs, the panel or Git (`.data/` is ignored). The website stores only its SHA-256 hash, so a copy of the website's database can't act as your computer. Link codes are single-use, last 10 minutes, are also stored only as hashes, and one IP address gets 20 wrong tries per 15 minutes. The website's address must be `https://` (plain `http://` only for `localhost` / `127.0.0.1`, for a local preview).

## Known limits

- **Folder size.** Since Milestone 18, later turns link your unchanged files instead of copying them, but the agent's own copy is still a full copy while a turn is in use. Since Milestone 25, older turns share their unchanged files (see Old turns keep one copy). The panel warns above 5,000 files.
- **Scope.** One folder: the first workspace folder. No multi-root or Remote/WSL. The web app on this computer shows this computer's chats; a Runback website shows a computer's chats once it's linked (see Link to Runback web).
- **Uploads.** At most 50 MB and 5,000 files (without `node_modules`, `.git` and `.env` files). A .zip must use the standard (deflate) method, without a password or Zip64. Bigger folders: open them in VS Code on the computer, then pick them in the list.
- **Linked computers.** The website shows copies, so what you see there can be a few seconds behind. A task from the website can use only a folder the computer offers (see Code tasks run on your computer), and a new project is created only in its projects folder. Attachments, Try with another model, the timeline, locks and Apply stay in VS Code. The website's own Runback chats are the admin's Code; if that Runback is linked to another account, that account sees them too.
- **Automatic checks** run in Runback's locked Docker sandbox (`node:20-alpine`, Node only); without Docker they say "not run". Agent commands can run on this computer or in a Docker container they can install into (see Where commands run).
- **Checks** detect Node projects (`npm test` / `node --test`, plus build, typecheck and lint scripts). The first check in a fresh Docker session can take ~30 s (container start); later ones take a few seconds.
- **Text only.** UTF-8 text files only; binary files are never applied.
- **Streaming** only for OpenAI and Anthropic models (and only verified against fake provider streams). Gemini and Groq replies arrive whole.
- **Tries start from the turn's start only.** Compare from here's per-step checkpoints aren't used in editor chats. The timeline's checkpoints are the start of each message, not every step.
- **Locks are per folder and only for Runback's VS Code chats.** Web-app runs on the same folder don't get them. A lock on a path that doesn't exist yet blocks creating it.
- **Live providers.** Retry on a stronger model and second opinions are tested against fake provider HTTP only; they haven't been verified against the live providers.
- **Hosted service.** VS Code jobs are taken only by the local worker (`npm run demo` / `npm run worker`). The hosted service's workers skip them, even though they share `.data`. Restart a hosted service that was started before this fix.
- **Who can read the token.** Other programs running as you can read `engine.json`, just as they can read `.env`.
- **The .vsix isn't self-contained.** It holds only the extension and its panel. Runback itself runs from this repository, with Node.js from PATH, so the repository (with `npm install` done) must stay on the computer. The package isn't on the Marketplace and isn't signed; it's built by `npm run ext:package` (Microsoft's `vsce` needs Node 20+, so Runback writes the same layout itself).
- **Automatic start** runs Runback's sources with `node --import tsx`, as `npm run server` and `npm run worker` do. Starting takes a few seconds, and longer the first time (tsx compiles the sources). It doesn't build the web app, so the web UI is only there if you built it before (`npm run demo` builds it).

## Tests

| Command | What it covers |
|---|---|
| `npm test` (`tests/editor.test.ts`, `tests/snapshotSync.test.ts`, `tests/editorStream.test.ts`, `tests/editorOptions.test.ts`, `tests/editorTimeline.test.ts`, `tests/quickFix.test.ts`, `tests/code.test.ts`, `tests/link.test.ts`, `tests/vscodeRules.test.ts`) | Engine: snapshots, Git filtering, carry/drop/discard, fingerprints, the security guard (403/401), the full editor flow with the worker, real-Docker re-checks; linked snapshots and manifests (M18); the live stream with reconnects (M18); tries from the turn's start, Use this version / Switch back, a try's approvals and Stop, incognito tries, second opinions, and retry on a stronger model with fake provider HTTP (M19); locks (paths, per folder, enforced each turn, not carried as text, no carry into a locked file, Changes tag), checkpoints, Compare with now (LF/CRLF, new, deleted) and Branch from here (M20); a quick fix on Auto routed to the light tier with its reason and no tie-breaker call, while the same message as an ordinary chat gets one, and a picked model used as is (M21); the web's Code space: chats listed by space, this computer's Runback online only with a worker that runs VS Code chats (not the hosted one), VS Code open for 30 s after the last report, a VS Code chat's changes with diffs on the web, a follow-up and an approval from the web, and the Agent choice stored and reaching the strategy decision (M22); linking to a Runback website with a second "laptop" Runback (wrong, expired, reused codes; the token hashed on the website and owner-only on the laptop; chats copied with secrets removed; readable offline; follow-up, Team, approval, Stop and a new chat relayed and run on the laptop; View only; unlink from either side; other accounts and the admin can't see or act; the website's own Runback refused) (M23); `tests/compaction.test.ts`: compacting a finished turn's copies (identical bytes only, a CRLF move kept, the role copy, locked file and link limit skipped, leftovers removed, pause and stop) and the worker on a chat with several turns, a try and Use this version (only older turns, every view unchanged, later turns still link) (M25); `tests/runOnPc.test.ts`: two accounts, each with its own linked "PC" and scripted models. Each account's Team task with an approved command runs the command, the checks and the file writes only on its own PC (the website's sandbox runs nothing, the folder stays unchanged until Apply); a new project is saved into that PC's projects folder; a follow-up keeps your edit made during the run; offered folders only, checked by the website and the PC; bad and duplicate project names refused; an offline PC refused; each account reaches only its own computers. `tests/hosted.test.ts`: people's project runs and follow-ups on the website refused (M24). Extension logic: every Apply rule, the smallest edit (CRLF and surrogate pairs), change blocks for Apply part (LF and CRLF), finding Runback, stale `engine.json`, the quick-fix message, the terminal text (escape codes, progress bars, the 4,000-character cut, on by default only after a recent failure), the Node.js version check, and the .vsix zip writer (names, sizes, CRCs, deflated bytes). |
| `npm run ext:test` | **A real VS Code** (downloaded into `.vscode-test/`) with the real extension, server, worker and Docker, using scripted models ($0). 24 tests: the panel renders without errors; connect (and nothing is started automatically when Runback already runs); clean Apply + one Ctrl+Z undoes both files; **the key test** (unsaved edit during the run → kept, other file applied, both conflict diffs, tested vs yours); Auto Save on; created-file conflict and binary not applied; create; Re-run checks; Approve / Deny on this computer; Approve: Auto; a command in the reply's Docker container; Stop; Start Runback terminal; Apply part (exact blocks, refused after your edit or with unsaved edits, one undo); Try with another model, Use this version / Switch back and a second opinion; locks (the Explorer badge and the editor banner, the agent refused, Apply and Apply part skip a locked file, a message's rule shown the same way); the timeline (Compare with now opens the diff, Rewind with one undo and an unsaved file skipped, Branch from here into a new chat with the earlier conversation); the reply's text over the stream; polling when there's no stream; **Fix with Runback** (offered for a problem in the folder, not outside it; its message; a scripted fix applied); the **terminal chip** from a real terminal with shell integration (command, exit code, output without escape codes, on by default after a failure, removable); the **Agent picker** (Team saved as the default, sent with a new chat and kept by it, switched on an open chat) and the folder shown as open in the web's Code list; **Runback: Link to Runback web** against a test website (a wrong code links nothing; the website's code links this computer, the token file appears, the website lists the computer online with this folder's chats and a readable copy; running it again changes nothing; a task started on the website runs here, appears in the panel, and Apply writes it; Unlink removes the file and the website's copy); worker killed → warning. Add `-- --screenshots` to capture the window (Windows). |
| `npm run ext:test:packaged` | **The installed .vsix** (M21): checks that the package holds exactly the built extension, the panel, its icon, README and the two manifests; installs it with `code --install-extension` into an empty extensions folder of the test VS Code (never your own) and checks it is listed as `local.runback@0.1.0`; then opens that VS Code with **no Runback running** and the usual port taken. The installed extension must start Runback by itself on a free port, connect, render the panel and run a scripted turn that Apply writes. After VS Code closes, the server and worker it started must be gone. |

Not covered by an automated VS Code test: deleting a file (the scripted model can't delete; the rule is unit-tested), the >2,000-file warning in the panel (the engine's flag is tested), and the Auto routing reason in the status-bar tooltip (the tests pin scripted models).
