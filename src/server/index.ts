import path from "node:path";
import { exitWhenParentDies } from "../cli/parentWatch";
import { appPaths, repoRoot } from "../config";
import { loadDotEnv } from "../env";
import { DockerSandbox } from "../sandbox/docker";
import { openDb } from "../store/db";
import { createApp } from "./app";

// Web app entry point: `npm run server` (or via `npm run demo`, which also starts the worker).

loadDotEnv(); // API keys stay in this process; the browser never sees them
const paths = appPaths();
const port = Number(process.env.PORT ?? 5317);
const db = openDb(paths.dbFile);
const app = createApp(db, paths, new DockerSandbox(), path.join(repoRoot, "dist", "web"));

exitWhenParentDies();
const server = app.listen(port, "127.0.0.1", () => {
  console.log(`[server] AJS UI: http://localhost:${port}   (data: ${paths.dataDir})`);
});
server.on("error", (err: NodeJS.ErrnoException) => {
  if (err.code === "EADDRINUSE") {
    console.error(`[server] Port ${port} is already in use (another AJS?). Stop it or set PORT to a free port.`);
  } else {
    console.error(`[server] ${err.message}`);
  }
  process.exit(1);
});
