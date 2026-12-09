import { execFile, spawn } from "node:child_process";
import crypto from "node:crypto";
import path from "node:path";
import type { BackgroundStatus } from "./background";

// Runs build/test commands for generated code inside a locked-down Docker container.
// If Docker is not usable, commands are REFUSED (never run on the host).

export interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  durationMs: number;
}

export interface RunCommandOptions {
  workspace: string;
  timeoutMs: number;
  network: boolean;
  signal?: AbortSignal;
  /** Workspace-relative paths mounted read-only on top of the workspace (pinned constraints). */
  readOnlyPaths?: string[];
}

export interface SandboxStatus {
  available: boolean;
  kind: "docker" | "none" | "fake" | "host";
  image: string;
  /** Human-readable explanation, especially when unavailable. */
  detail: string;
  limits: { memory: string; cpus: string; pids: number; user: string };
}

export interface Sandbox {
  status(): Promise<SandboxStatus>;
  runCommand(argv: string[], opts: RunCommandOptions): Promise<CommandResult>;
  /**
   * Run the agent's whole command line in a real shell (pipes, &&, quotes, installs). Only the
   * runners the user picked for editor chats have this (this computer, the reply's Docker
   * container); the user approves each command line first. The locked sandbox does not.
   */
  runShell?(command: string, opts: RunCommandOptions): Promise<CommandResult>;
  /**
   * Start a command line that keeps running (a server, a watcher) and return after its first output
   * (or its exit). Same runners as runShell; the user approves it first. Stopped when the reply ends.
   */
  startBackground?(command: string, opts: RunCommandOptions): Promise<BackgroundStatus>;
  /** How to install a missing program with this runner (shown to the model after "not found"). */
  installHint?(program: string): string;
  /** Output and state of a program started with startBackground; `stop` stops it first. */
  background?(id: string, stop: boolean): Promise<BackgroundStatus | undefined>;
  /** Where a command ran, for its output line (default: "sandbox: network on/off"). */
  where?(network: boolean): string;
  /** The run_command tool's description for the model, when this runner differs from the locked sandbox. */
  toolDescription?(): string;
  /** Release anything held for the run (e.g. a container). */
  dispose?(): Promise<void>;
}

export class SandboxUnavailableError extends Error {}

export const SANDBOX_LIMITS = { memory: "512m", cpus: "1", pids: 256 };
const MAX_CAPTURE = 512 * 1024;

export class DockerSandbox implements Sandbox {
  private cached?: { at: number; status: SandboxStatus };

  constructor(
    readonly image = process.env.HANDOFF_LAB_SANDBOX_IMAGE ?? "node:20-alpine",
    private readonly user = sandboxUser(),
  ) {}

  async status(): Promise<SandboxStatus> {
    if (this.cached && Date.now() - this.cached.at < 30_000) return this.cached.status;
    const base = { kind: "docker" as const, image: this.image, limits: { ...SANDBOX_LIMITS, user: this.user } };
    let status: SandboxStatus;
    try {
      const version = (await exec("docker", ["version", "--format", "{{.Server.Version}}"], 15_000)).trim();
      try {
        await exec("docker", ["image", "inspect", this.image, "--format", "{{.Id}}"], 15_000);
        status = { ...base, available: true, detail: `Docker ${version}, image ${this.image}` };
      } catch {
        status = {
          ...base,
          available: false,
          detail: `Docker ${version} is running but image ${this.image} is missing. Run: npm run sandbox:pull`,
        };
      }
    } catch (err) {
      status = {
        ...base,
        available: false,
        detail: `Docker is not reachable (${firstLine((err as Error).message)}). Start Docker Desktop; commands will be refused until then.`,
      };
    }
    this.cached = { at: Date.now(), status };
    return status;
  }

  /** The exact `docker run` arguments. Exported for tests and for transparency in the UI. */
  dockerArgs(name: string, argv: string[], opts: Pick<RunCommandOptions, "workspace" | "network" | "readOnlyPaths">): string[] {
    return [
      "run",
      "--rm",
      "--name",
      name,
      "--network",
      opts.network ? "bridge" : "none",
      "--user",
      this.user,
      "--memory",
      SANDBOX_LIMITS.memory,
      "--memory-swap",
      SANDBOX_LIMITS.memory,
      "--cpus",
      SANDBOX_LIMITS.cpus,
      "--pids-limit",
      String(SANDBOX_LIMITS.pids),
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--read-only",
      "--tmpfs",
      "/tmp:rw,size=256m",
      "--mount",
      `type=bind,source=${opts.workspace},target=/workspace`,
      // Protected paths (pinned constraints) are re-mounted read-only on top of the workspace.
      ...readOnlyMountArgs(opts.workspace, opts.readOnlyPaths ?? []),
      "--workdir",
      "/workspace",
      // Only these variables exist inside the container: no host env, no provider credentials.
      "--env",
      "HOME=/tmp",
      "--env",
      "CI=1",
      "--env",
      "npm_config_update_notifier=false",
      "--env",
      "npm_config_cache=/tmp/.npm",
      this.image,
      ...argv,
    ];
  }

  async runCommand(argv: string[], opts: RunCommandOptions): Promise<CommandResult> {
    const st = await this.status();
    if (!st.available) throw new SandboxUnavailableError(st.detail);
    const name = `hlab-${crypto.randomBytes(6).toString("hex")}`;
    const started = Date.now();
    return new Promise((resolve) => {
      // Spawned with an explicit, empty-ish env so no credentials reach the docker CLI call either.
      const child = spawn("docker", this.dockerArgs(name, argv, opts), {
        env: dockerClientEnv(),
        windowsHide: true,
      });
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let cancelled = false;
      child.stdout.on("data", (d) => (stdout = cap(stdout + d)));
      child.stderr.on("data", (d) => (stderr = cap(stderr + d)));
      const kill = () => {
        // Killing the `docker run` client does NOT stop its container, and the container may not
        // exist yet when a short timeout fires. Force-remove it, retrying until Docker confirms.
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
      child.on("close", (code) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        resolve({ exitCode: code, stdout, stderr, timedOut, cancelled, durationMs: Date.now() - started });
      });
      child.on("error", (err) => {
        stderr += `\n${err.message}`;
      });
    });
  }
}

/**
 * `--mount` arguments for read-only protected paths. Paths with characters the
 * --mount syntax can't carry (",", "=", quotes) are skipped; the post-command
 * revert still protects them.
 */
export function readOnlyMountArgs(workspace: string, relPaths: string[]): string[] {
  const out: string[] = [];
  for (const rel of relPaths) {
    const clean = rel.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    if (!clean || clean.startsWith("..") || /[,="'\n]/.test(clean)) continue;
    out.push("--mount", `type=bind,source=${path.join(workspace, ...clean.split("/"))},target=/workspace/${clean},readonly`);
  }
  return out;
}

/**
 * Stop and remove a sandbox container by name. Retries with backoff: "No such container" may
 * just mean it hasn't been created yet. Gives up after ~15 s (the container also has --rm).
 */
export function forceRemoveContainer(name: string, attempt = 0): void {
  execFile("docker", ["rm", "-f", name], { env: dockerClientEnv(), windowsHide: true }, (err) => {
    // Success: gone. Failure (e.g. "No such container" while Docker is still creating it): try again.
    if (err && attempt < 6) setTimeout(() => forceRemoveContainer(name, attempt + 1), 250 * 2 ** attempt);
  });
}

/** Used when isolation is unavailable or explicitly disabled. Every command is refused. */
export class NoSandbox implements Sandbox {
  constructor(private readonly reason: string) {}
  async status(): Promise<SandboxStatus> {
    return {
      available: false,
      kind: "none",
      image: "",
      detail: this.reason,
      limits: { ...SANDBOX_LIMITS, user: "n/a" },
    };
  }
  async runCommand(): Promise<CommandResult> {
    throw new SandboxUnavailableError(this.reason);
  }
}

/** Non-root UID:GID for the container. On Windows/macOS Docker Desktop maps bind-mount ownership. */
function sandboxUser(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : 1000;
  const gid = typeof process.getgid === "function" ? process.getgid() : 1000;
  return uid === 0 ? "1000:1000" : `${uid}:${gid}`;
}

/** Minimal environment for invoking the docker CLI: enough to find the daemon, nothing else. */
export function dockerClientEnv(): NodeJS.ProcessEnv {
  const keep = ["PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "HOME", "USERPROFILE", "APPDATA",
    "LOCALAPPDATA", "ProgramData", "ProgramFiles", "TEMP", "TMP", "DOCKER_HOST", "DOCKER_CONTEXT",
    "DOCKER_CONFIG", "DOCKER_CERT_PATH", "DOCKER_TLS_VERIFY", "XDG_RUNTIME_DIR"];
  const env: NodeJS.ProcessEnv = {};
  for (const k of keep) if (process.env[k] !== undefined) env[k] = process.env[k];
  return env;
}

function exec(cmd: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, env: dockerClientEnv(), windowsHide: true }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr?.toString().trim() || err.message));
      else resolve(stdout.toString());
    });
  });
}

function cap(s: string): string {
  return s.length > MAX_CAPTURE ? s.slice(s.length - MAX_CAPTURE) : s;
}

function firstLine(s: string): string {
  return s.split("\n")[0].slice(0, 200);
}
