# Runback in VS Code

A sidebar chat about the folder you have open. The agent works on a **copy of your saved files**. You review its changes in VS Code's own diff view and apply them. Apply **never overwrites work you did meanwhile**, and the panel always tells you **exactly what was tested** and whether your files still match it.

<p><img src="screenshots/90-vscode-changes-ready.png" alt="The Runback panel: a finished reply, two changed files ready to apply, checks passed on the agent's version" width="100%"></p>

## Set it up (2 minutes)

You need Node.js 18.18+, VS Code 1.90+, and Docker Desktop for checks and commands (without Docker, file edits still work, commands are refused, and results say "Not tested").

```bash
npm install
npm run ext:build      # builds vscode-extension/dist
npm run demo           # Runback itself: server + worker (keep it running)
```

Open this repository in VS Code and press **F5** ("Runback extension (F5)"). A second VS Code window opens: the **Extension Development Host**. Open your project folder there (File → Open Folder) and click the **Runback** icon in the activity bar.

- **Not running?** The panel offers **Start Runback**. It opens a visible terminal in the Runback folder that runs `npm run demo`; nothing runs hidden. The panel connects by itself once the server is up.
- **Runback is somewhere else?** Use **Where is Runback?** to pick the folder (setting `runback.enginePath`). If you moved its data folder with `HANDOFF_LAB_DATA_DIR`, set `runback.dataDir` too.
- **No API keys?** Pick a scripted model (e.g. *Mock · VS Code edits (named files)*) to try everything at $0. Real models work once connected in the web app (Settings → Connections & billing).

## Using it

1. **Ask.** The composer attaches context as chips you can switch off with ×: your selection and the active file (on by default), and Problems and Git changes (off by default). Each chip shows its estimated token count. Before the first message the panel shows which model Auto picks, why, and what the first call can cost at most. If files have unsaved edits, it asks whether to **Save all and send** or **Send anyway**, because the agent only sees saved files.
2. **Watch.** Each step appears as it happens (the panel polls every 0.7 s), with an elapsed timer such as "Waiting for <model>… 14 s". If the worker stops sending heartbeats, the panel says so and offers Stop and Retry.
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

- **One edit for all text changes.** All modified text files go into one VS Code edit, which either applies completely or not at all. Each file changes only in the span that differs, keeping your file's own line endings. **One Ctrl+Z undoes the whole Apply in every file** (verified in VS Code 1.149.1, see Tests). New and deleted files follow as separate steps, each reported.
- **Saving.** Files that were saved before Apply are saved after it. Files with unsaved edits stay unsaved.
- **Never merged, no conflict markers.** With Auto Save on, markers would be written straight to disk. For a conflict, open **Agent's change** or **Your change** (each a diff from the turn's start) and combine them yourself, or ask the agent in a new turn.
- **Binary and non-UTF-8 files** are listed but never applied. **Show agent's copy** reveals the file so you can copy it yourself.

<p><img src="screenshots/92-vscode-conflict-kept.png" alt="You edited app.js during the run and left it unsaved: Apply kept your text (conflict), applied lib.js, and the Tested box says your saved files differ from what was tested in app.js" width="100%"></p>

## Each turn starts from a frozen snapshot

When a turn starts, the worker copies your **saved** files. It does this at turn start, not at send time, so edits you save while a message waits in the queue count. In a Git repository only the files Git would list are copied (`git ls-files --cached --others --exclude-standard`), so ignored files like `.env` and `dist/` stay out. That copy is the turn's starting version and never changes.

If you neither applied nor discarded a change from the previous turn, it is **carried into the next turn**, as long as you haven't edited that file since. If you have, the change is **dropped**, and the reply says which file and why. Nothing is ever merged.

## What was tested vs what you have

When the run's final checks execute, Runback records a fingerprint of every file they ran on. The Tested box then shows one of these:

- **Checks passed / failed on the agent's version.** After a full Apply: "Your saved files match what was tested". After a partial Apply or your own edits: "differ from what was tested in N file(s)", with the files named.
- Open files with unsaved edits are named and not compared ("save to include them").
- **Not tested** when no check command actually ran (for example, a project with no detectable checks). It never says "passed" in that case.
- **Re-run checks on my files** adds a check-only turn to the same chat: a snapshot of your saved files, the project's checks in Docker, and a new fingerprint marked "your saved files".

## Security

- On start, the server writes `<data dir>/engine.json` (port, process id, a random 32-byte token). It removes the file on exit if the file is still its own.
- Every `/api` request must come to a loopback Host (this blocks DNS rebinding). An Origin header, if present, must be a loopback origin (this blocks other websites). `/api/editor/*` additionally requires `Authorization: Bearer <token>`.
- The token stays in the extension host. The panel's web page can't reach the network at all: a strict Content-Security-Policy allows only the extension's own script (by nonce) and styles.

## Known limits (Milestone 17)

- **Folder size.** Each turn copies the folder twice. Measured on this PC: 1,000 files ≈ 1.5 s, 5,000 files ≈ 26 s per copy. The panel warns above 2,000 files. Incremental sync is Milestone 18.
- **Scope.** One folder: the first workspace folder. No multi-root, Remote/WSL or hosted mode.
- **Automatic checks** run in Runback's locked Docker sandbox (`node:20-alpine`, Node only); without Docker they say "not run". Agent commands can run on this computer or in a Docker container they can install into (see Where commands run).
- **Checks** detect Node projects (`npm test` / `node --test`, plus build, typecheck and lint scripts). The first check in a fresh Docker session can take ~30 s (container start); later ones take a few seconds.
- **Text only.** UTF-8 text files only; binary files are never applied.
- **No streaming yet.** Progress arrives step by step every 0.7 s, not word by word (Milestone 18).
- **Not available in editor chats yet:** Compare from here, retry on a stronger model, second opinion, apply by hunk (Milestone 19). Locks and the checkpoint timeline come in Milestone 20.
- **Hosted service.** VS Code jobs are taken only by the local worker (`npm run demo` / `npm run worker`). The hosted service's workers skip them, even though they share `.data`. Restart a hosted service that was started before this fix.
- **Who can read the token.** Other programs running as you can read `engine.json`, just as they can read `.env`.
- **Not packaged.** The extension runs from this repository (F5). Packaging and automatic start are Milestone 21.

## Tests

| Command | What it covers |
|---|---|
| `npm test` (`tests/editor.test.ts`, `tests/vscodeRules.test.ts`) | Engine: snapshots, Git filtering, carry/drop/discard, fingerprints, the security guard (403/401), the full editor flow with the worker, real-Docker re-checks. Extension logic: every Apply rule, the smallest edit (CRLF and surrogate pairs), finding Runback, stale `engine.json`. |
| `npm run ext:test` | **A real VS Code** (downloaded into `.vscode-test/`) with the real extension, server, worker and Docker, using scripted models ($0). 13 tests: the panel renders without errors; connect; Approve / Deny in the panel on this computer; a command in the reply's Docker container; clean Apply + one Ctrl+Z undoes both files; **the key test** (unsaved edit during the run → kept, other file applied, both conflict diffs, tested vs yours); Auto Save on; created-file conflict and binary not applied; create; Re-run checks; Stop; Start Runback terminal; worker killed → warning. Add `-- --screenshots` to capture the window (Windows). |

Not covered by an automated VS Code test: deleting a file (the scripted model can't delete; the rule is unit-tested), the >2,000-file warning in the panel (the engine's flag is tested), and the Auto routing reason in the status-bar tooltip (the tests pin scripted models).
