import crypto from "node:crypto";
import type express from "express";

// Milestone 17: the local server listens on 127.0.0.1 only, but a web page in your browser can still
// try to reach it. Two browser checks for every /api request:
//   - Host must be a loopback name: a page on another site that re-points its own domain at
//     127.0.0.1 (DNS rebinding) sends ITS domain as Host and is refused.
//   - An Origin header, when present, must be a loopback http origin: other websites are refused.
// The routes the VS Code extension uses (/api/editor/*) also need the server's random token
// (Authorization: Bearer …), which only the extension reads from <data dir>/engine.json.
// The web app keeps working as before (same-origin page, no token).

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function isLoopbackOrigin(origin: string): boolean {
  try {
    const u = new URL(origin);
    return (u.protocol === "http:" || u.protocol === "https:") && LOOPBACK_HOSTS.has(u.hostname);
  } catch {
    return false; // includes "null" (sandboxed frames, file://)
  }
}

function hostnameOf(hostHeader: string | undefined): string {
  if (!hostHeader) return "";
  if (hostHeader.startsWith("[")) return hostHeader.slice(0, hostHeader.indexOf("]") + 1).toLowerCase();
  return hostHeader.split(":")[0].toLowerCase();
}

export function tokenMatches(expected: string, header: string | undefined): boolean {
  const m = /^Bearer\s+(.+)$/i.exec(header ?? "");
  if (!m) return false;
  const a = Buffer.from(m[1].trim());
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function newToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export interface GuardOptions {
  /** Required (Bearer) for /api/editor/*. */
  token: string;
}

export function loopbackGuard(opts: GuardOptions): express.RequestHandler {
  return (req, res, next) => {
    if (!req.path.startsWith("/api/")) return next();
    if (!LOOPBACK_HOSTS.has(hostnameOf(req.headers.host))) {
      return res.status(403).json({ error: "Refused: this server only answers requests addressed to localhost." });
    }
    const origin = req.headers.origin;
    if (origin !== undefined && !isLoopbackOrigin(origin)) {
      return res.status(403).json({ error: "Refused: requests from other websites are not allowed." });
    }
    if (req.path.startsWith("/api/editor/") && !tokenMatches(opts.token, req.headers.authorization)) {
      return res.status(401).json({ error: "This route needs the Runback token (the VS Code extension reads it from engine.json)." });
    }
    next();
  };
}
