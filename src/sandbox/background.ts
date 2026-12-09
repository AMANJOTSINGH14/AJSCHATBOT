import type { ChildProcess } from "node:child_process";

// Programs that keep running (a web server, a watcher) started by the agent with
// run_command background=true. They belong to ONE reply: the runner stops them all when the reply
// ends (dispose), and the agent can read their output or stop one with command_output.

const MAX_CAPTURE = 256 * 1024;
/** How long run_command waits for a background program's first output before returning. */
export const BACKGROUND_FIRST_WAIT_MS = 8_000;
const MAX_JOBS = 5;

/** What the model is told about background programs (both shell runners). */
export const BACKGROUND_NOTE =
  "For a program that keeps running (a web server, a watcher), set background to 'true': it starts, you get its first output, " +
  "and it keeps running while you test it with other commands (e.g. curl http://localhost:3000). Read its output later, or stop it, " +
  "with command_output. Background programs stop when your reply ends. Never start a server without background 'true'; it would block until the time limit.";

export interface BackgroundStatus {
  id: string;
  command: string;
  running: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  runningForMs: number;
}

interface Job {
  id: string;
  command: string;
  child: ChildProcess;
  kill: () => void;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  done: boolean;
  closed: Promise<void>;
  startedAt: number;
}

export class BackgroundJobs {
  private readonly jobs = new Map<string, Job>();
  private next = 1;

  /** Track a started program. `kill` must stop it and everything it started. */
  add(command: string, child: ChildProcess, kill: () => void): string {
    const id = `bg_${this.next++}`;
    let resolveClosed!: () => void;
    const job: Job = { id, command, child, kill, stdout: "", stderr: "", exitCode: null, done: false, closed: new Promise((r) => (resolveClosed = r)), startedAt: Date.now() };
    const cap = (s: string) => (s.length > MAX_CAPTURE ? s.slice(-MAX_CAPTURE) : s);
    child.stdout?.on("data", (d) => (job.stdout = cap(job.stdout + d)));
    child.stderr?.on("data", (d) => (job.stderr = cap(job.stderr + d)));
    const finish = (code: number | null, extra = "") => {
      if (job.done) return;
      job.done = true;
      job.exitCode = code;
      job.stderr += extra;
      resolveClosed();
    };
    child.on("error", (err) => finish(null, `\n${err.message}`));
    child.on("close", (code) => finish(code));
    this.jobs.set(id, job);
    return id;
  }

  /** Refuse more than a handful at once (each one is a running program). */
  full(): boolean {
    return [...this.jobs.values()].filter((j) => !j.done).length >= MAX_JOBS;
  }

  /** Wait until the program exits or `waitMs` passes (or the reply is stopped), then report. */
  async settle(id: string, waitMs: number, signal?: AbortSignal): Promise<BackgroundStatus | undefined> {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    await Promise.race([
      job.closed,
      new Promise<void>((r) => setTimeout(r, waitMs)),
      new Promise<void>((r) => (signal?.aborted ? r() : signal?.addEventListener("abort", () => r(), { once: true }))),
    ]);
    return this.status(id);
  }

  status(id: string): BackgroundStatus | undefined {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    return { id, command: job.command, running: !job.done, exitCode: job.exitCode, stdout: job.stdout, stderr: job.stderr, runningForMs: Date.now() - job.startedAt };
  }

  list(): BackgroundStatus[] {
    return [...this.jobs.keys()].map((id) => this.status(id)!);
  }

  /** Stop one program (and what it started); waits up to 5 s for it to go. */
  async stop(id: string): Promise<BackgroundStatus | undefined> {
    const job = this.jobs.get(id);
    if (!job) return undefined;
    if (!job.done) {
      job.kill();
      await Promise.race([job.closed, new Promise<void>((r) => setTimeout(r, 5_000))]);
    }
    return this.status(id);
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.jobs.keys()].map((id) => this.stop(id)));
  }
}
