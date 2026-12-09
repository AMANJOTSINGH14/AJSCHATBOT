import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import { BACKGROUND_FIRST_WAIT_MS, BACKGROUND_NOTE, BackgroundJobs, type BackgroundStatus } from "./background";
import { DockerSandbox, dockerClientEnv, forceRemoveContainer, readOnlyMountArgs, SandboxUnavailableError, type CommandResult, type RunCommandOptions, type Sandbox, type SandboxStatus } from "./docker";

// "Run commands in Docker" (VS Code chats, the user's choice): ONE container for the whole reply,
// so what a command installs stays for the next one (`apk add --no-cache python3`, then
// `python3 app.py`). Unlike the locked per-command sandbox it has network access and runs as the
// container's root user (needed to install packages), but it still sees nothing of this computer
// except the turn's working copy, mounted at /workspace. The user approves every command except
// the short safe list (npm test, …). The container is removed when the reply ends, and removes
// itself after 2 hours in any case (e.g. if the worker was killed).

const MAX_CAPTURE = 512 * 1024;

/** Install commands for common missing programs in the reply's Alpine container. */
const ALPINE_PACKAGES: Record<string, string> = {
  go: "apk add --no-cache go",
  gofmt: "apk add --no-cache go",
  cargo: "apk add --no-cache rust cargo",
  rustc: "apk add --no-cache rust cargo",
  ruby: "apk add --no-cache ruby ruby-dev build-base",
  gem: "apk add --no-cache ruby ruby-dev build-base",
  irb: "apk add --no-cache ruby ruby-dev build-base",
  bundle: "apk add --no-cache ruby ruby-dev ruby-bundler build-base",
  rails: "apk add --no-cache ruby ruby-dev build-base yaml-dev sqlite-dev tzdata && gem install rails --no-document",
  python: "apk add --no-cache python3 py3-pip (the program is python3; for packages use python3 -m venv .venv && .venv/bin/pip install <pkg>)",
  python3: "apk add --no-cache python3 py3-pip (for packages use python3 -m venv .venv && .venv/bin/pip install <pkg>)",
  pip: "apk add --no-cache python3 py3-pip, then python3 -m venv .venv && .venv/bin/pip install <pkg>",
  pip3: "apk add --no-cache python3 py3-pip, then python3 -m venv .venv && .venv/bin/pip install <pkg>",
  gcc: "apk add --no-cache build-base",
  "g++": "apk add --no-cache build-base",
  cc: "apk add --no-cache build-base",
  "c++": "apk add --no-cache build-base",
  make: "apk add --no-cache build-base",
  cmake: "apk add --no-cache cmake build-base",
  java: "apk add --no-cache openjdk21",
  javac: "apk add --no-cache openjdk21",
  dotnet: "apk add --no-cache dotnet8-sdk",
  git: "apk add --no-cache git",
  curl: "apk add --no-cache curl",
  bash: "apk add --no-cache bash",
  perl: "apk add --no-cache perl",
  lua: "apk add --no-cache lua5.4 (the program is lua5.4)",
};
const LIFETIME_S = 2 * 60 * 60;

export class DockerSessionSandbox implements Sandbox {
  private readonly containers = new Map<string, string>(); // workspace → container name
  private readonly locked: DockerSandbox;

  constructor(private readonly runId: string, readonly image = process.env.HANDOFF_LAB_SANDBOX_IMAGE ?? "node:20-alpine") {
    this.locked = new DockerSandbox(image);
  }

  async status(): Promise<SandboxStatus> {
    const st = await this.locked.status();
    return { ...st, detail: st.available ? `${st.detail}; one container per reply, network on, you can install packages` : st.detail };
  }

  where(): string {
    return "in Docker: this reply's container, network on";
  }

  toolDescription(): string {
    return (
      "Run a shell command line (/bin/sh) in a Docker container (Alpine Linux, root, network on) that lasts for this reply, starting in the project's working copy (/workspace). " +
      "Pipes, &&, quotes and redirects work. Node.js and npm are installed; install anything else with apk (e.g. 'apk add --no-cache python3 py3-pip', " +
      "'apk add --no-cache g++ make', 'apk add --no-cache ruby ruby-dev build-base && gem install rails'). What you install stays for the rest of the reply. If a program is missing, install it and run it; never switch to another language or tool instead. " +
      "There is no keyboard input, so use non-interactive flags (-y, --yes). A command may run up to 10 minutes. The user approves commands first. " +
      BACKGROUND_NOTE
    );
  }

  private async ensure(opts: RunCommandOptions): Promise<string> {
    const existing = this.containers.get(opts.workspace);
    if (existing) return existing;
    const st = await this.locked.status();
    if (!st.available) throw new SandboxUnavailableError(st.detail);
    const name = `rb-reply-${this.runId.slice(0, 8)}-${crypto.randomBytes(4).toString("hex")}`;
    const args = [
      "run", "-d", "--rm", "--name", name,
      "--label", `runback.run=${this.runId}`,
      "--network", "bridge",
      "--memory", "2g", "--memory-swap", "2g", "--cpus", "2", "--pids-limit", "512",
      "--security-opt", "no-new-privileges",
      "--mount", `type=bind,source=${opts.workspace},target=/workspace`,
      ...readOnlyMountArgs(opts.workspace, opts.readOnlyPaths ?? []),
      "--workdir", "/workspace",
      // Only these variables: no host environment, no credentials.
      "--env", "HOME=/root", "--env", "CI=1", "--env", "npm_config_update_notifier=false",
      this.image, "sleep", String(LIFETIME_S),
    ];
    await new Promise<void>((resolve, reject) =>
      execFile("docker", args, { env: dockerClientEnv(), windowsHide: true, timeout: 60_000 }, (err, _out, stderr) =>
        err ? reject(new SandboxUnavailableError(`Couldn't start the reply's container: ${String(stderr || err.message).trim().split("\n")[0]}`)) : resolve(),
      ),
    );
    this.containers.set(opts.workspace, name);
    return name;
  }

  /** The agent's command line, run by the container's /bin/sh (the user approved this exact text). */
  async runShell(command: string, opts: RunCommandOptions): Promise<CommandResult> {
    return this.runCommand(["sh", "-c", command], opts);
  }

  async runCommand(argv: string[], opts: RunCommandOptions): Promise<CommandResult> {
    const name = await this.ensure(opts);
    const started = Date.now();
    return new Promise((resolve) => {
      const child = spawn("docker", ["exec", "-w", "/workspace", name, ...argv], { env: dockerClientEnv(), windowsHide: true });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let cancelled = false;
      const cap = (s: string) => (s.length > MAX_CAPTURE ? s.slice(s.length - MAX_CAPTURE) : s);
      child.stdout.on("data", (d) => (stdout = cap(stdout + d)));
      child.stderr.on("data", (d) => (stderr = cap(stderr + d)));
      // Stopping the `docker exec` client doesn't stop the process inside: remove the container
      // (what was installed is lost; the next command starts a fresh one).
      const kill = () => {
        this.containers.delete(opts.workspace);
        forceRemoveContainer(name);
        child.kill();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, opts.timeoutMs);
      const onAbort = () => {
        cancelled = true;
        kill();
      };
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      child.on("error", (err) => (stderr += `\n${err.message}`));
      child.on("close", (code) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        resolve({ exitCode: code, stdout, stderr, timedOut, cancelled, durationMs: Date.now() - started });
      });
    });
  }

  private readonly jobs = new BackgroundJobs();

  installHint(program: string): string {
    const pkg = ALPINE_PACKAGES[program];
    return pkg
      ? `In this container (Alpine Linux, root) run: ${pkg}`
      : `Find its Alpine package with 'apk search ${program}' and install it with 'apk add --no-cache <package>'; if Alpine has none, download the official release.`;
  }

  /** A command line that keeps running (a server) in the reply's container; returns after its first output. */
  async startBackground(command: string, opts: RunCommandOptions): Promise<BackgroundStatus> {
    if (this.jobs.full()) throw new Error("Too many programs running in the background: stop one with command_output first.");
    const name = await this.ensure(opts);
    const tag = crypto.randomBytes(4).toString("hex");
    // The program's shell writes its pid, so Stop can end it and everything it started.
    const child = spawn("docker", ["exec", "-w", "/workspace", name, "sh", "-c", `echo $$ > /tmp/rb-bg-${tag}.pid; exec sh -c "$0"`, command], {
      env: dockerClientEnv(),
      windowsHide: true,
    });
    const kill = () => {
      const script = `kt(){ for c in $(pgrep -P "$1"); do kt "$c"; done; kill -9 "$1" 2>/dev/null; }; kt "$(cat /tmp/rb-bg-${tag}.pid)"`;
      execFile("docker", ["exec", name, "sh", "-c", script], { env: dockerClientEnv(), windowsHide: true }, () => child.kill());
    };
    const id = this.jobs.add(command, child, kill);
    return (await this.jobs.settle(id, BACKGROUND_FIRST_WAIT_MS, opts.signal))!;
  }

  async background(id: string, stop: boolean): Promise<BackgroundStatus | undefined> {
    return stop ? this.jobs.stop(id) : this.jobs.status(id);
  }

  async dispose(): Promise<void> {
    await this.jobs.stopAll();
    const names = [...this.containers.values()];
    this.containers.clear();
    await Promise.all(
      names.map((n) => new Promise<void>((resolve) => execFile("docker", ["rm", "-f", n], { env: dockerClientEnv(), windowsHide: true }, () => resolve()))),
    );
  }
}
