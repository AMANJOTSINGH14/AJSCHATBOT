import path from "node:path";
import { appPaths, repoRoot } from "../config";
import { loadDotEnv } from "../env";
import { DockerSandbox } from "../sandbox/docker";
import { hostedService, isLoopbackOrigin } from "./service";

// `npm run hosted`        — behind your HTTPS reverse proxy (RUNBACK_PUBLIC_ORIGIN=https://…).
// `npm run hosted:local`  — preview on this computer at http://localhost:5319. Nothing to configure: people sign up
//                           with email + password, the first account is the admin, and the free scripted chat model
//                           is used unless RUNBACK_MODELS lists others (their API keys go in .env).

loadDotEnv();
const env = process.env;
const localPreview = process.argv.includes("--local");
const origin = env.RUNBACK_PUBLIC_ORIGIN ?? (localPreview ? `http://localhost:${env.PORT ?? 5319}` : "");
const list = (v: string | undefined) => (v ?? "").split(",").map((id) => id.trim()).filter(Boolean);
// Default models for people the admin hasn't configured yet (the free scripted chat model if unset).
const models = list(env.RUNBACK_MODELS);
const service = hostedService({
  directory: path.join(appPaths().dataDir, "hosted"),
  // The admin signs in to the SAME data as the normal app: existing chats, Connections & billing, all models.
  operatorDir: appPaths().dataDir,
  sandbox: new DockerSandbox(),
  webDir: path.join(repoRoot, "dist/web"),
  origin,
  // Optional: "Continue with Google" next to email + password.
  clientId: env.RUNBACK_GOOGLE_CLIENT_ID || undefined,
  adminEmail: env.RUNBACK_ADMIN_EMAIL || undefined,
  models,
  freeModels: list(env.RUNBACK_FREE_MODELS),
  // Milestone 16: RUNBACK_MEMORY=off turns memory across chats off for everyone but the admin.
  memory: env.RUNBACK_MEMORY !== "off",
  limits: {
    userDailyUsd: Number(env.RUNBACK_USER_DAILY_USD ?? 3),
    serviceUsd: Number(env.RUNBACK_SERVICE_USD ?? 25),
    callsPerMinute: Number(env.RUNBACK_CALLS_PER_MINUTE ?? 20),
    parallel: Number(env.RUNBACK_PARALLEL_CALLS ?? 2),
  },
});
const port = Number(env.PORT ?? (isLoopbackOrigin(origin) ? new URL(origin).port || 80 : 5319));
const server = service.app.listen(port, "127.0.0.1", () => {
  console.log(isLoopbackOrigin(origin) ? `AJS hosted (local preview): open ${origin}. The first account to sign up is the admin.` : "Hosted Runback ready behind the HTTPS proxy.");
});
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  server.close(async () => { await service.close(); });
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
