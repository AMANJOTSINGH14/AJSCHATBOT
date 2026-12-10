import fs from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { exitWhenParentDies } from "../cli/parentWatch";
import { appPaths, repoRoot } from "../config";
import { loadDotEnv } from "../env";
import { DockerSandbox } from "../sandbox/docker";
import { openDb } from "../store/db";
import { LinkClient } from "../link/client";
import { createApp } from "./app";
import { newToken } from "./security";

// Web app entry point: `npm run server` (or via `npm run demo`, which also starts the worker).

loadDotEnv(); // API keys stay in this process; the browser never sees them
const paths = appPaths();
const port = Number(process.env.PORT ?? 5317);
const db = openDb(paths.dbFile);
// Milestone 17: a fresh token per start; the VS Code extension reads it from <data dir>/engine.json.
const token = newToken();
// Milestone 23: the link to a Runback website (resumed from <data dir>/link.json if this computer is linked).
const link = new LinkClient({ db, paths, log: (line) => console.log(line) });
const app = createApp(db, paths, new DockerSandbox(), path.join(repoRoot, "dist", "web"), { guard: { token }, link });
link.start();
const engineFile = path.join(paths.dataDir, "engine.json");

exitWhenParentDies();
const server = app.listen(port, "127.0.0.1", () => {
  const actual = (server.address() as AddressInfo).port;
  writeEngineFile(actual);
  console.log(`[server] AJS UI: http://localhost:${actual}   (data: ${paths.dataDir})`);
});
server.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EADDRINUSE") {
    console.error(`[server] Port ${port} is already in use (another AJS?). Stop it or set PORT to a free port.`);
  } else {
    console.error(`[server] ${err.message}`);
  }
  process.exit(1);
});

/** Readable only by you (on Windows the data folder's own permissions apply). Written atomically. */
function writeEngineFile(actualPort: number): void {
  fs.mkdirSync(paths.dataDir, { recursive: true });
  const tmp = `${engineFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, port: actualPort, pid: process.pid, token, dataDir: paths.dataDir, startedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, engineFile);
}

/** Remove engine.json on the way out, but only if it is still ours (another server may have replaced it). */
function removeEngineFile(): void {
  try {
    const info = JSON.parse(fs.readFileSync(engineFile, "utf8")) as { pid?: number };
    if (info.pid === process.pid) fs.rmSync(engineFile, { force: true });
  } catch {
    /* already gone */
  }
}
process.on("exit", removeEngineFile);
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => process.exit(0));
