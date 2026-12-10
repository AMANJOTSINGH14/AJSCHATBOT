import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { readEngineFile, type EngineInfo } from "./engine";

// Milestone 21: start Runback (server + worker) in the background when the panel finds none running.
// Node.js from PATH runs Runback's own sources with tsx, exactly like `npm run server` / `npm run worker`.
// The extension host's Electron can't load Runback's native SQLite module, so a separate Node is used.
// Only processes started here are ever stopped: a Runback you started yourself is left alone.

export const MIN_NODE = [18, 19] as const;
const START_TIMEOUT_MS = 60_000;

export interface StartOptions {
  enginePath: string;
  dataDir: string;
  /** Where the server's and worker's output goes (the Runback output channel). */
  log: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  /** The process whose exit stops Runback (default: this extension host). */
  parentPid?: number;
}

export type StartResult = { ok: true; info: EngineInfo } | { ok: false; message: string };

/** "v18.20.5" → [18, 20]; null when it isn't a version. */
export function parseNodeVersion(text: string): [number, number] | null {
  const m = /^v?(\d+)\.(\d+)/.exec(text.trim());
  return m ? [Number(m[1]), Number(m[2])] : null;
}

export function nodeTooOld(v: [number, number]): boolean {
  return v[0] < MIN_NODE[0] || (v[0] === MIN_NODE[0] && v[1] < MIN_NODE[1]);
}

function nodeVersion(env: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("node", ["--version"], { env, windowsHide: true, timeout: 15_000 }, (err, stdout) => resolve(err ? null : stdout.trim()));
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class EngineStarter {
  private children: ChildProcess[] = [];
  private stopped = false;

  /** The pids of the processes this starter launched and that are still running. */
  get pids(): number[] {
    return this.children.filter((c) => c.exitCode === null && c.signalCode === null && c.pid).map((c) => c.pid!);
  }

  async start(opts: StartOptions): Promise<StartResult> {
    const baseEnv: NodeJS.ProcessEnv = { ...(opts.env ?? process.env) };
    // Electron's own switch would make `node` behave like Electron's Node in some setups; never pass it on.
    delete baseEnv.ELECTRON_RUN_AS_NODE;
    const version = await nodeVersion(baseEnv);
    if (!version) return { ok: false, message: "Node.js wasn't found on PATH, so Runback can't start by itself. Install Node.js 18.19 or newer, or use Start Runback (terminal)." };
    const v = parseNodeVersion(version);
    if (!v || nodeTooOld(v)) return { ok: false, message: `Node.js ${version} is too old for Runback (18.19 or newer is needed). Update Node.js, or use Start Runback (terminal).` };
    if (!fs.existsSync(path.join(opts.enginePath, "node_modules", "tsx"))) {
      return { ok: false, message: `Runback's dependencies aren't installed. Run "npm install" in ${opts.enginePath}, then Try again.` };
    }
    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      HANDOFF_LAB_DATA_DIR: opts.dataDir,
      HANDOFF_LAB_PARENT_PID: String(opts.parentPid ?? process.pid), // they exit when this window's extension host does
    };
    opts.log(`[runback] starting Runback with Node.js ${version} (folder: ${opts.enginePath}, data: ${opts.dataDir})`);
    let server = await this.startServer(opts, env);
    if (server.kind === "port_in_use") {
      // Another Runback may have just come up for the same data folder (another window): use it.
      for (let i = 0; i < 30; i++) {
        const info = readEngineFile(opts.dataDir);
        if (info) return { ok: true, info };
        await sleep(100);
      }
      opts.log(`[runback] port ${env.PORT ?? 5317} is taken; trying a free port`);
      server = await this.startServer(opts, { ...env, PORT: "0" });
    }
    if (server.kind === "port_in_use") return { ok: false, message: "Runback's server couldn't get a port, not even a free one. See the Runback output for details." };
    if (server.kind === "failed") return { ok: false, message: server.message };
    this.launch("worker", path.join("src", "worker", "index.ts"), opts, env);
    return { ok: true, info: server.info };
  }

  private async startServer(opts: StartOptions, env: NodeJS.ProcessEnv): Promise<{ kind: "ok"; info: EngineInfo } | { kind: "port_in_use" } | { kind: "failed"; message: string }> {
    let output = "";
    const child = this.launch("server", path.join("src", "server", "index.ts"), opts, env, (text) => {
      output = (output + text).slice(-4000);
    });
    let exited = false;
    child.once("exit", () => (exited = true));
    child.once("error", () => (exited = true));
    const until = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < until && !this.stopped) {
      const info = readEngineFile(opts.dataDir);
      if (info && info.pid === child.pid) return { kind: "ok", info };
      if (exited) {
        if (/already in use|EADDRINUSE/.test(output)) return { kind: "port_in_use" };
        const last = output.trim().split(/\r?\n/).filter(Boolean).slice(-2).join(" ");
        return { kind: "failed", message: `Runback's server stopped while starting${last ? `: ${last}` : ""}. See the Runback output for details.` };
      }
      await sleep(150);
    }
    child.kill();
    return { kind: "failed", message: this.stopped ? "Stopped." : `Runback's server didn't start within ${START_TIMEOUT_MS / 1000} seconds. See the Runback output for details.` };
  }

  private launch(name: string, file: string, opts: StartOptions, env: NodeJS.ProcessEnv, onText?: (t: string) => void): ChildProcess {
    const child = spawn("node", ["--import", "tsx", file], { cwd: opts.enginePath, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    this.children.push(child);
    const forward = (buf: Buffer) => {
      const text = buf.toString("utf8");
      onText?.(text);
      for (const line of text.split(/\r?\n/)) if (line.trim()) opts.log(line);
    };
    child.stdout?.on("data", forward);
    child.stderr?.on("data", forward);
    child.on("error", (err) => opts.log(`[runback] ${name} couldn't start: ${err.message}`));
    child.on("exit", (code, signal) => opts.log(`[runback] ${name} (pid ${child.pid}) exited (${signal ?? code})`));
    return child;
  }

  /** Stop what this starter launched (never anything else). */
  stop(): void {
    this.stopped = true;
    for (const c of this.children) if (c.exitCode === null && c.signalCode === null) c.kill();
    this.children = [];
  }
}
