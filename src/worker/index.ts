import "./threadpool"; // first: sizes Node's thread pool before anything uses it
import { exitWhenParentDies } from "../cli/parentWatch";
import { appPaths } from "../config";
import { loadDotEnv } from "../env";
import { DockerSandbox } from "../sandbox/docker";
import { openDb } from "../store/db";
import { startWorker } from "./worker";

// Worker process entry point: `npm run worker`.

loadDotEnv(); // provider keys are read here and never passed to the sandbox
const paths = appPaths();
const db = openDb(paths.dbFile);
const sandbox = new DockerSandbox();
const log = (msg: string) => console.log(`[worker] ${msg}`);

const status = await sandbox.status();
log(`sandbox: ${status.available ? "READY" : "UNAVAILABLE"} — ${status.detail}`);
if (!status.available) log("commands (generated code) will be refused until the sandbox is available.");

const worker = startWorker({ db, sandbox, log });
log(`started ${worker.id} (pid ${process.pid}); polling ${paths.dbFile}`);

let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal}: stopping; in-flight runs will be re-queued`);
  await worker.stop();
  db.close();
  process.exit(0);
};
exitWhenParentDies(() => void shutdown("launcher exited"));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
