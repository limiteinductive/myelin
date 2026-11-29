// Who may sign in: users, one-time login links and signed-in devices. This is server bookkeeping,
// not a learner's record, so unlike the event log its rows change (a link is used, a device is seen).
// Login and device secrets are stored only as SHA-256 hashes. A friend's model API key is stored as
// given, since the server must send it to the provider: the file is readable by its owner only.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface User {
  id: string;
  name: string;
  created_at: number;
}

export interface Device {
  id: string;
  user_id: string;
}

export interface AgentTokenRecord {
  id: string;
  user_id: string;
  label: string;
  grants: string[];
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

export const DEFAULT_EXTERNAL_AGENT_GRANTS: readonly string[] = [
  "read:memory",
  "read:graph",
  "read:thread",
  "read:snapshot",
];

export const LINK_TTL_MS = 7 * 24 * 3_600_000;

const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const token = () => randomBytes(32).toString("base64url");
const shortId = (prefix: string) => `${prefix}_${randomBytes(10).toString("base64url").replace(/[-_]/g, "x").toLowerCase()}`;

export class RegistryError extends Error {}

export class Registry {
  readonly db: DatabaseSync;

  constructor(readonly dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    const file = join(dataDir, "registry.sqlite");
    this.db = new DatabaseSync(file);
    // Before the WAL exists, which SQLite then makes with the same mode.
    chmodSync(file, 0o600);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS login_links (
        token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, device_id TEXT
      );
      CREATE TABLE IF NOT EXISTS devices (
        id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, user_id TEXT NOT NULL REFERENCES users(id),
        created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, user_agent TEXT
      );
      CREATE TABLE IF NOT EXISTS model_keys (
        user_id TEXT NOT NULL REFERENCES users(id), provider TEXT NOT NULL, api_key TEXT NOT NULL,
        set_at INTEGER NOT NULL, PRIMARY KEY (user_id, provider)
      );
      CREATE TABLE IF NOT EXISTS agent_tokens (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        user_id TEXT NOT NULL REFERENCES users(id),
        label TEXT NOT NULL,
        grants_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS agent_tokens_user_idx ON agent_tokens(user_id);
    `);
  }

  close(): void {
    this.db.close();
  }

  users(): User[] {
    return this.db.prepare("SELECT id, name, created_at FROM users ORDER BY created_at").all() as unknown as User[];
  }

  user(id: string): User | undefined {
    return this.db.prepare("SELECT id, name, created_at FROM users WHERE id = ?").get(id) as unknown as User | undefined;
  }

  userByName(name: string): User | undefined {
    return this.db.prepare("SELECT id, name, created_at FROM users WHERE name = ?").get(name) as unknown as User | undefined;
  }

  createUser(name: string, now = Date.now()): User {
    const clean = name.trim();
    if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u.test(clean)) throw new RegistryError(`bad user name: ${JSON.stringify(name)}`);
    if (this.userByName(clean)) throw new RegistryError(`user ${clean} already exists`);
    const u: User = { id: shortId("u"), name: clean, created_at: now };
    this.db.prepare("INSERT INTO users (id, name, created_at) VALUES (?, ?, ?)").run(u.id, u.name, u.created_at);
    return u;
  }

  /** Issues a one-time login link token for a new device. */
  issueLink(userId: string, now = Date.now(), ttlMs = LINK_TTL_MS): string {
    if (!this.user(userId)) throw new RegistryError(`no user ${userId}`);
    const t = token();
    this.db.prepare("INSERT INTO login_links (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run(hash(t), userId, now, now + ttlMs);
    return t;
  }

  /** Spends a login link and signs in a new device. Returns the device's long-lived token. */
  redeemLink(linkToken: string, userAgent: string | null, now = Date.now()): { user: User; device: Device; deviceToken: string } {
    const h = hash(linkToken);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const link = this.db.prepare("SELECT user_id, expires_at, used_at FROM login_links WHERE token_hash = ?").get(h) as
        | { user_id: string; expires_at: number; used_at: number | null }
        | undefined;
      if (!link || link.used_at !== null || link.expires_at < now) throw new RegistryError("this link has been used or has expired");
      const device: Device = { id: shortId("dev"), user_id: link.user_id };
      const deviceToken = token();
      this.db
        .prepare("INSERT INTO devices (id, token_hash, user_id, created_at, last_seen_at, user_agent) VALUES (?, ?, ?, ?, ?, ?)")
        .run(device.id, hash(deviceToken), device.user_id, now, now, userAgent);
      this.db.prepare("UPDATE login_links SET used_at = ?, device_id = ? WHERE token_hash = ?").run(now, device.id, h);
      this.db.exec("COMMIT");
      return { user: this.user(link.user_id)!, device, deviceToken };
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  authenticate(deviceToken: string, now = Date.now()): { user: User; device: Device } | null {
    const row = this.db.prepare("SELECT id, user_id, last_seen_at FROM devices WHERE token_hash = ?").get(hash(deviceToken)) as
      | { id: string; user_id: string; last_seen_at: number }
      | undefined;
    if (!row) return null;
    if (now - row.last_seen_at > 60_000) this.db.prepare("UPDATE devices SET last_seen_at = ? WHERE id = ?").run(now, row.id);
    return { user: this.user(row.user_id)!, device: { id: row.id, user_id: row.user_id } };
  }

  /** A learner's own key for a model provider. Never sent to a client. */
  modelKey(userId: string, provider: string): string | undefined {
    const row = this.db.prepare("SELECT api_key FROM model_keys WHERE user_id = ? AND provider = ?").get(userId, provider) as { api_key: string } | undefined;
    return row?.api_key;
  }

  setModelKey(userId: string, provider: string, apiKey: string, now = Date.now()): void {
    if (!this.user(userId)) throw new RegistryError(`no user ${userId}`);
    this.db
      .prepare("INSERT INTO model_keys (user_id, provider, api_key, set_at) VALUES (?, ?, ?, ?) ON CONFLICT (user_id, provider) DO UPDATE SET api_key = excluded.api_key, set_at = excluded.set_at")
      .run(userId, provider, apiKey, now);
  }

  // --- Dedicated hashed credentials for external MCP agents (never browser cookies) ---

  private parseAgentTokenRow(r: Record<string, unknown>): AgentTokenRecord {
    return {
      id: String(r.id),
      user_id: String(r.user_id),
      label: String(r.label ?? "agent"),
      grants: JSON.parse(String(r.grants_json || "[]")) as string[],
      created_at: Number(r.created_at ?? 0),
      last_used_at: typeof r.last_used_at === "number" ? r.last_used_at : null,
      revoked_at: typeof r.revoked_at === "number" ? r.revoked_at : null,
    };
  }

  issueAgentToken(
    userId: string,
    label = "external-agent",
    grants: readonly string[] = DEFAULT_EXTERNAL_AGENT_GRANTS,
    now = Date.now(),
  ): { token: string; record: AgentTokenRecord } {
    if (!this.user(userId)) throw new RegistryError(`no user ${userId}`);
    const cleanLabel = label.trim().slice(0, 80) || "external-agent";
    const cleanGrants = [...new Set(grants.map((g) => g.trim()).filter(Boolean))];
    const id = shortId("agt");
    const rawToken = `myl_agt_${token()}`;
    this.db
      .prepare(
        `INSERT INTO agent_tokens (id, token_hash, user_id, label, grants_json, created_at, last_used_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)`,
      )
      .run(id, hash(rawToken), userId, cleanLabel, JSON.stringify(cleanGrants), now);
    return {
      token: rawToken,
      record: {
        id,
        user_id: userId,
        label: cleanLabel,
        grants: cleanGrants,
        created_at: now,
        last_used_at: null,
        revoked_at: null,
      },
    };
  }

  authenticateAgentToken(rawToken: string, now = Date.now()): { user: User; record: AgentTokenRecord } | null {
    if (!rawToken || !rawToken.startsWith("myl_agt_")) return null;
    const row = this.db
      .prepare("SELECT * FROM agent_tokens WHERE token_hash = ? AND revoked_at IS NULL")
      .get(hash(rawToken)) as Record<string, unknown> | undefined;
    if (!row) return null;
    const record = this.parseAgentTokenRow(row);
    const user = this.user(record.user_id);
    if (!user) return null;
    if (record.last_used_at === null || now - record.last_used_at > 60_000) {
      this.db.prepare("UPDATE agent_tokens SET last_used_at = ? WHERE id = ?").run(now, record.id);
      record.last_used_at = now;
    }
    return { user, record };
  }

  listAgentTokens(userId?: string): AgentTokenRecord[] {
    const rows = userId
      ? (this.db.prepare("SELECT * FROM agent_tokens WHERE user_id = ? ORDER BY created_at DESC").all(userId) as unknown as Record<string, unknown>[])
      : (this.db.prepare("SELECT * FROM agent_tokens ORDER BY created_at DESC").all() as unknown as Record<string, unknown>[]);
    return rows.map((r) => this.parseAgentTokenRow(r));
  }

  revokeAgentToken(tokenId: string, userId?: string, now = Date.now()): boolean {
    const info = userId
      ? this.db
          .prepare("UPDATE agent_tokens SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL")
          .run(now, tokenId, userId)
      : this.db
          .prepare("UPDATE agent_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
          .run(now, tokenId);
    return Number(info.changes ?? 0) > 0;
  }
}
