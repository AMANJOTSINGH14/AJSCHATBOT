import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { CREDENTIAL_ENV_VARS } from "../env";
import { BACKGROUND_FIRST_WAIT_MS, BACKGROUND_NOTE, BackgroundJobs, type BackgroundStatus } from "./background";
import type { CommandResult, RunCommandOptions, Sandbox, SandboxStatus } from "./docker";

// "Run commands on this computer" (VS Code chats, the user's choice): like Claude Code, the agent's
// command line runs in a real shell with the user's own tools, and the agent can install what the
// project needs (npm i, pip install, gem install, winget install, ...).
// What keeps it safe:
//   - the harness asks the user before EVERY command in this mode and shows the exact command line;
//   - it starts in the turn's working copy, never in the user's folder (that changes only on Apply);
//   - credentials are removed from its environment (API keys, tokens, secrets);
//   - no keyboard input: an installer that waits for an answer gets end-of-input instead of hanging;
//   - timeouts and Stop kill the whole process tree.
// Automatic checks still use runCommand (plain words, fixed commands).

const MAX_CAPTURE = 512 * 1024;

/** winget ids for common missing programs on Windows. */
const WINGET_IDS: Record<string, string> = {
  go: "GoLang.Go",
  cargo: "Rustlang.Rustup",
  rustc: "Rustlang.Rustup",
  rustup: "Rustlang.Rustup",
  python: "Python.Python.3.12",
  py: "Python.Python.3.12",
  pip: "Python.Python.3.12",
  node: "OpenJS.NodeJS.LTS",
  npm: "OpenJS.NodeJS.LTS",
  npx: "OpenJS.NodeJS.LTS",
  java: "Microsoft.OpenJDK.21",
  javac: "Microsoft.OpenJDK.21",
  git: "Git.Git",
  dotnet: "Microsoft.DotNet.SDK.8",
  ruby: "RubyInstallerTeam.RubyWithDevKit.3.3",
  gem: "RubyInstallerTeam.RubyWithDevKit.3.3",
};
const WINDOWS = process.platform === "win32";

/**
 * Make the usual ways of naming a program work in cmd.exe:
 *  - "./app" or "app" for a program built in the working copy (cmd.exe does not understand "./", and
 *    with NoDefaultCurrentDirectoryInExePath set it will not look in the current folder at all), so a
 *    program that exists in the working copy is started as ".\app";
 *  - "python3" / "pip3", which on Windows are usually Microsoft Store stubs, become "python" / "pip".
 */
export function windowsArgv(argv: string[], workspace: string): string[] {
  if (argv.length === 0) return argv;
  let first = argv[0];
  if (first === "python3") first = "python";
  else if (first === "pip3") first = "pip";
  const local = first.replace(/^\.\//, "").replace(/\//g, "\\");
  const inWorkingCopy = ["", ".exe", ".bat", ".cmd"].some((ext) => {
    const p = path.resolve(workspace, local + ext);
    return p.startsWith(path.resolve(workspace) + path.sep) && fs.existsSync(p) && fs.statSync(p).isFile();
  });
  if (inWorkingCopy) first = ".\\" + local;
  return [first, ...argv.slice(1)];
}

/**
 * The same for a whole cmd.exe command line: at the start of each command (after && || & |),
 * "./x/y" becomes ".\x\y" and python3/pip3 become python/pip. Everything else is left alone.
 */
export function windowsCommandLine(command: string): string {
  return command
    .replace(/(^|&&|\|\||&|\|)(\s*)\.\/([\w.\-\/]+)/g, (_m, sep: string, sp: string, p: string) => `${sep}${sp}.\\${p.replace(/\//g, "\\")}`)
    .replace(/(^|&&|\|\||&|\|)(\s*)(python|pip)3(?=\s|$)/g, "$1$2$3");
}

/** Expand %NAME% in a registry REG_EXPAND_SZ value using the current environment. */
function expandWindowsVars(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(/%([^%]+)%/g, (m, name: string) => {
    const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
    return key && env[key] !== undefined ? String(env[key]) : m;
  });
}

function registryPath(key: string): string[] {
  const r = spawnSync("reg", ["query", key, "/v", "Path"], { encoding: "utf8", windowsHide: true });
  const line = (r.stdout ?? "").split(/\r?\n/).find((l) => /^\s+Path\s+REG_(EXPAND_)?SZ\s+/i.test(l));
  if (!line) return [];
  return line.replace(/^\s+Path\s+REG_(EXPAND_)?SZ\s+/i, "").split(";").filter(Boolean);
}

/**
 * The PATH a NEW terminal would get (system + user, read from the registry now), then anything else
 * this process had. So a tool the agent just installed (winget, an installer) is found by the next
 * command without restarting Runback, and a shell's own additions (e.g. Git Bash putting its own
 * mingw64 first) don't shadow the user's tools.
 */
export function freshWindowsPath(env: NodeJS.ProcessEnv = process.env): string {
  const fromRegistry = [
    ...registryPath("HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"),
    ...registryPath("HKCU\\Environment"),
  ].map((p) => expandWindowsVars(p, env));
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH");
  const current = (pathKey ? String(env[pathKey] ?? "") : "").split(";").filter(Boolean);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of [...fromRegistry, ...current]) {
    const k = p.replace(/[\\/]+$/, "").toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(p);
  }
  return out.join(";");
}

/** The user's environment minus anything that looks like a credential. */
export function hostCommandEnv(env: NodeJS.ProcessEnv = process.env, opts: { freshPath?: boolean } = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  const drop = new Set<string>(CREDENTIAL_ENV_VARS);
  for (const [k, v] of Object.entries(env)) {
    if (drop.has(k) || /(API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|MASTER_KEY|PRIVATE_KEY)/i.test(k)) continue;
    // Set by some launchers (not by Windows): stops cmd.exe finding programs in the current folder.
    if (k.toUpperCase() === "NODEFAULTCURRENTDIRECTORYINEXEPATH") continue;
    out[k] = v;
  }
  if (WINDOWS && opts.freshPath) {
    const pathKey = Object.keys(out).find((k) => k.toUpperCase() === "PATH") ?? "Path";
    out[pathKey] = freshWindowsPath(env);
  }
  out.CI = "1";
  return out;
}

export class HostSandbox implements Sandbox {
  readonly kind = "host" as const;

  async status(): Promise<SandboxStatus> {
    return {
      available: true,
      kind: "host",
      image: "",
      detail: `This computer (${WINDOWS ? "Windows" : process.platform}): your installed tools; you approve every command`,
      limits: { memory: "-", cpus: "-", pids: 0, user: "you" },
    };
  }

  where(): string {
    return "on this computer";
  }

  toolDescription(): string {
    const shell = WINDOWS
      ? "Windows cmd.exe: chain with &&, run a program you built as .\\name (or ./name), use dir/type/copy/del (not ls/cat/cp/rm), set VAR=value, python (not python3)"
      : `${process.platform} /bin/sh`;
    return (
      `Run a shell command line on the user's computer (${shell}). It starts in the project's working copy and uses the user's installed tools. ` +
      "The user approves every command first and sees it exactly. Pipes, &&, quotes and redirects work. " +
      "If a tool or package is missing, install it (e.g. npm install, pip install x, gem install rails" +
      (WINDOWS ? ", winget install --id <Id> -e --accept-source-agreements --accept-package-agreements" : "") +
      "), then continue: the next command sees newly installed programs. Never switch to another language or tool because something is missing, and never claim a program ran when it didn't. " +
      "There is no keyboard input, so use non-interactive flags (-y, --yes). A command may run up to 10 minutes. " +
      BACKGROUND_NOTE
    );
  }

  installHint(program: string): string {
    if (!WINDOWS) {
      return `Install it with the system's package manager (e.g. brew install ${program} or sudo apt-get install -y ${program}); the user approves the command.`;
    }
    const id = WINGET_IDS[program];
    return (
      (id
        ? `Install it on this computer with: winget install --id ${id} -e --accept-source-agreements --accept-package-agreements`
        : `Find it with 'winget search ${program}', then: winget install --id <Id> -e --accept-source-agreements --accept-package-agreements`) +
      " (the user approves it; the next command finds the new program). If the user denies it, tell them what to install, or suggest switching Run to Docker."
    );
  }

  /** Plain words, no shell (automatic checks). */
  async runCommand(argvIn: string[], opts: RunCommandOptions): Promise<CommandResult> {
    if (WINDOWS && argvIn.some((a) => /[%^!]/.test(a))) {
      return { exitCode: null, stdout: "", stderr: "Refused: % ^ ! are not allowed in commands on Windows (cmd.exe would expand them).", timedOut: false, cancelled: false, durationMs: 0 };
    }
    const argv = WINDOWS ? windowsArgv(argvIn, opts.workspace) : argvIn;
    // Windows needs cmd.exe to start npm.cmd, npx.cmd and friends; the policy already refused every
    // character cmd.exe would treat specially, so the words can be joined safely.
    return collect(
      WINDOWS
        ? spawn(argv.join(" "), { cwd: opts.workspace, env: hostCommandEnv(), shell: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
        : spawn(argv[0], argv.slice(1), { cwd: opts.workspace, env: hostCommandEnv(), windowsHide: true, detached: true, stdio: ["ignore", "pipe", "pipe"] }),
      opts,
    );
  }

  /** The agent's command line, in a real shell (the user approved this exact text). */
  async runShell(command: string, opts: RunCommandOptions): Promise<CommandResult> {
    return collect(spawnShell(command, opts.workspace), opts);
  }

  private readonly jobs = new BackgroundJobs();

  /** A command line that keeps running (a server): returns after its first output; stopped when the reply ends. */
  async startBackground(command: string, opts: RunCommandOptions): Promise<BackgroundStatus> {
    if (this.jobs.full()) throw new Error("Too many programs running in the background: stop one with command_output first.");
    const child = spawnShell(command, opts.workspace);
    const id = this.jobs.add(command, child, () => killProcessTree(child));
    return (await this.jobs.settle(id, BACKGROUND_FIRST_WAIT_MS, opts.signal))!;
  }

  async background(id: string, stop: boolean): Promise<BackgroundStatus | undefined> {
    return stop ? this.jobs.stop(id) : this.jobs.status(id);
  }

  async dispose(): Promise<void> {
    await this.jobs.stopAll();
  }
}

function spawnShell(command: string, cwd: string): ChildProcess {
  const env = hostCommandEnv(process.env, { freshPath: true });
  return WINDOWS
    ? spawn(windowsCommandLine(command), { cwd, env, shell: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
    : spawn("/bin/sh", ["-c", command], { cwd, env, windowsHide: true, detached: true, stdio: ["ignore", "pipe", "pipe"] });
}

/** Stop a process and everything it started. */
function killProcessTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (WINDOWS) spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
  else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}

function collect(child: ChildProcess, opts: RunCommandOptions): Promise<CommandResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    const cap = (s: string) => (s.length > MAX_CAPTURE ? s.slice(-MAX_CAPTURE) : s);
    child.stdout?.on("data", (d) => (stdout = cap(stdout + d)));
    child.stderr?.on("data", (d) => (stderr = cap(stderr + d)));
    const killTree = () => killProcessTree(child);
    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, opts.timeoutMs);
    const onAbort = () => {
      cancelled = true;
      killTree();
    };
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener("abort", onAbort, { once: true });
    const done = (exitCode: number | null, extra = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ exitCode, stdout, stderr: stderr + extra, timedOut, cancelled, durationMs: Date.now() - started });
    };
    child.on("error", (err) => done(null, `\n${err.message}`));
    child.on("close", (code) => done(code));
  });
}
