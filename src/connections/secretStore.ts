import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// Protected backend storage for credentials (API keys, OAuth tokens).
//
// - Kept OUT of SQLite (so the database, exports and reports never contain them)
//   and out of Git (everything lives under the git-ignored data folder).
// - Encrypted at rest with AES-256-GCM. The 32-byte key comes from
//   HANDOFF_LAB_MASTER_KEY (base64) if set, otherwise from <data>/secrets/master.key,
//   created on first use with owner-only permissions (0600 where the OS supports it;
//   on Windows the file inherits the user-profile ACL of the data folder).
// - Honest limit: this protects against accidental disclosure (commits, copied
//   databases, exported reports, logs). It is not an OS keychain: anyone who can
//   read the user's data folder AND the key can decrypt it.
// - Only the server and worker processes read it. Values are never put in
//   prompts, events, logs, exports, or sent to the browser.

export type Secret = Record<string, string | number | undefined>;

interface FileFormat {
  v: 1;
  iv: string;
  tag: string;
  data: string;
}

export class SecretStore {
  private readonly file: string;
  private readonly keyFile: string;

  constructor(dataDir: string) {
    const dir = path.join(dataDir, "secrets");
    this.file = path.join(dir, "credentials.enc");
    this.keyFile = path.join(dir, "master.key");
  }

  get(id: string): Secret | undefined {
    return this.readAll()[id];
  }

  set(id: string, value: Secret): void {
    this.withLock(() => {
      const all = this.readAll();
      all[id] = value;
      this.writeAll(all);
    });
  }

  delete(id: string): void {
    this.withLock(() => {
      const all = this.readAll();
      if (id in all) {
        delete all[id];
        this.writeAll(all);
      }
    });
  }

  /**
   * The server (on connect) and the worker (on token refresh) both write this file.
   * A lock file serialises read-modify-write so a rotated refresh token is never lost.
   */
  private withLock<T>(fn: () => T): T {
    const lock = `${this.file}.lock`;
    fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
    const deadline = Date.now() + 5_000;
    let fd: number | undefined;
    while (fd === undefined) {
      try {
        fd = fs.openSync(lock, "wx");
      } catch {
        // A lock older than 30 s belongs to a crashed process.
        try {
          if (Date.now() - fs.statSync(lock).mtimeMs > 30_000) fs.rmSync(lock, { force: true });
        } catch {
          /* gone already */
        }
        if (Date.now() > deadline) throw new Error("Credential store is busy (lock held by another process).");
        const until = Date.now() + 20;
        while (Date.now() < until) {
          /* brief spin: this path is rare and short */
        }
      }
    }
    try {
      return fn();
    } finally {
      fs.closeSync(fd);
      fs.rmSync(lock, { force: true });
    }
  }

  /** Every secret string value (for the disclosure gate's "never send a credential" check). */
  allValues(): string[] {
    return Object.values(this.readAll()).flatMap((s) => Object.values(s).filter((v): v is string => typeof v === "string" && v.length >= 8));
  }

  private key(): Buffer {
    const fromEnv = process.env.HANDOFF_LAB_MASTER_KEY;
    if (fromEnv) {
      const k = Buffer.from(fromEnv, "base64");
      if (k.length !== 32) throw new Error("HANDOFF_LAB_MASTER_KEY must be 32 bytes, base64-encoded.");
      return k;
    }
    if (!fs.existsSync(this.keyFile)) {
      fs.mkdirSync(path.dirname(this.keyFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.keyFile, crypto.randomBytes(32).toString("base64"), { mode: 0o600, flag: "wx" });
    }
    return Buffer.from(fs.readFileSync(this.keyFile, "utf8").trim(), "base64");
  }

  private readAll(): Record<string, Secret> {
    if (!fs.existsSync(this.file)) return {};
    const f = JSON.parse(fs.readFileSync(this.file, "utf8")) as FileFormat;
    const decipher = crypto.createDecipheriv("aes-256-gcm", this.key(), Buffer.from(f.iv, "base64"));
    decipher.setAuthTag(Buffer.from(f.tag, "base64"));
    const plain = Buffer.concat([decipher.update(Buffer.from(f.data, "base64")), decipher.final()]);
    return JSON.parse(plain.toString("utf8"));
  }

  private writeAll(all: Record<string, Secret>): void {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.key(), iv);
    const data = Buffer.concat([cipher.update(JSON.stringify(all), "utf8"), cipher.final()]);
    const out: FileFormat = { v: 1, iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") };
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}
