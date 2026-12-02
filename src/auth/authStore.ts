import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface OperatorAccount {
  id: string;
  name: string;
  email: string;
  badgeId: string;
  role: string;
  passwordSalt: string;
  passwordHash: string;
  createdAt: string;
}

export interface SessionRecord {
  tokenHash: string;
  operatorId: string;
  name: string;
  email: string;
  badgeId: string;
  role: string;
  createdAt: string;
  expiresAt: number;
}

export function hashPassword(password: string, saltHex: string): string {
  return crypto.scryptSync(password, saltHex, 64).toString("hex");
}

export function verifyPassword(
  password: string,
  saltHex: string,
  expectedHashHex: string
): boolean {
  const actualBuf = Buffer.from(hashPassword(password, saltHex), "hex");
  const expectedBuf = Buffer.from(expectedHashHex, "hex");
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

export function hashSessionToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken).digest("hex");
}

export class AuthStore {
  private readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(dbPath: string = path.resolve("logs", "sirensync.db")) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;

      CREATE TABLE IF NOT EXISTS operators (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        email TEXT NOT NULL UNIQUE,
        badge_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'Traffic Operator',
        password_salt TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        operator_id TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY (operator_id) REFERENCES operators(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
    `);
  }

  public getDbPath(): string {
    return this.dbPath;
  }

  public findOperatorByEmail(email: string): OperatorAccount | null {
    const normalizedEmail = email.trim().toLowerCase();
    const row = this.db
      .prepare(
        `SELECT id, name, email, badge_id, role, password_salt, password_hash, created_at
         FROM operators WHERE email = ?`
      )
      .get(normalizedEmail) as Record<string, string> | undefined;

    if (!row) return null;

    return {
      id: row.id,
      name: row.name,
      email: row.email,
      badgeId: row.badge_id,
      role: row.role,
      passwordSalt: row.password_salt,
      passwordHash: row.password_hash,
      createdAt: row.created_at,
    };
  }

  public createOperator(input: {
    name: string;
    email: string;
    badgeId: string;
    password: string;
    role?: string;
  }):
    | { ok: true; operator: OperatorAccount }
    | { ok: false; reason: "DUPLICATE_EMAIL"; error: string } {
    const normalizedEmail = input.email.trim().toLowerCase();
    const existing = this.findOperatorByEmail(normalizedEmail);
    if (existing) {
      return {
        ok: false,
        reason: "DUPLICATE_EMAIL",
        error:
          "An operator account with this email already exists. Please sign in instead.",
      };
    }

    const salt = crypto.randomBytes(16).toString("hex");
    const passwordHash = hashPassword(input.password, salt);
    const createdAt = new Date().toISOString();
    const id = crypto.randomUUID();
    const role = input.role?.trim() || "Traffic Operator";

    const account: OperatorAccount = {
      id,
      name: input.name.trim(),
      email: normalizedEmail,
      badgeId: input.badgeId.trim().toUpperCase(),
      role,
      passwordSalt: salt,
      passwordHash,
      createdAt,
    };

    try {
      this.db
        .prepare(
          `INSERT INTO operators (id, name, email, badge_id, role, password_salt, password_hash, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          account.id,
          account.name,
          account.email,
          account.badgeId,
          account.role,
          account.passwordSalt,
          account.passwordHash,
          account.createdAt
        );
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (/UNIQUE/i.test(msg)) {
        return {
          ok: false,
          reason: "DUPLICATE_EMAIL",
          error:
            "An operator account with this email already exists. Please sign in instead.",
        };
      }
      throw err;
    }

    return { ok: true, operator: account };
  }

  public verifyCredentials(
    email: string,
    password: string
  ):
    | { ok: true; operator: OperatorAccount }
    | { ok: false; reason: "UNREGISTERED_EMAIL" | "INVALID_PASSWORD"; error: string } {
    const account = this.findOperatorByEmail(email);
    if (!account) {
      return {
        ok: false,
        reason: "UNREGISTERED_EMAIL",
        error: "No account found with this email address. Please register first.",
      };
    }

    if (!verifyPassword(password, account.passwordSalt, account.passwordHash)) {
      return {
        ok: false,
        reason: "INVALID_PASSWORD",
        error: "Incorrect password. Please verify your password and try again.",
      };
    }

    return { ok: true, operator: account };
  }

  public createSession(
    operatorId: string,
    ttlMs: number
  ): { rawToken: string; expiresAt: number } {
    const now = Date.now();
    this.db.prepare(`DELETE FROM sessions WHERE expires_at <= ?`).run(now);

    const rawToken = crypto.randomBytes(32).toString("hex");
    const tokenHash = hashSessionToken(rawToken);
    const expiresAt = now + ttlMs;
    const createdAt = new Date(now).toISOString();

    this.db
      .prepare(
        `INSERT INTO sessions (token_hash, operator_id, expires_at, created_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(tokenHash, operatorId, expiresAt, createdAt);

    return { rawToken, expiresAt };
  }

  public getSessionByToken(rawToken: string): SessionRecord | null {
    if (typeof rawToken !== "string" || !/^[a-f0-9]{64}$/i.test(rawToken)) {
      return null;
    }

    const tokenHash = hashSessionToken(rawToken);
    const row = this.db
      .prepare(
        `SELECT
           s.token_hash AS tokenHash,
           s.expires_at AS expiresAt,
           o.id AS operatorId,
           o.name AS name,
           o.email AS email,
           o.badge_id AS badgeId,
           o.role AS role,
           o.created_at AS createdAt
         FROM sessions s
         INNER JOIN operators o ON o.id = s.operator_id
         WHERE s.token_hash = ?`
      )
      .get(tokenHash) as
      | {
          tokenHash: string;
          expiresAt: number;
          operatorId: string;
          name: string;
          email: string;
          badgeId: string;
          role: string;
          createdAt: string;
        }
      | undefined;

    if (!row) return null;

    if (Date.now() > Number(row.expiresAt)) {
      this.db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).run(tokenHash);
      return null;
    }

    return {
      tokenHash: row.tokenHash,
      operatorId: row.operatorId,
      name: row.name,
      email: row.email,
      badgeId: row.badgeId,
      role: row.role,
      createdAt: row.createdAt,
      expiresAt: Number(row.expiresAt),
    };
  }

  public deleteSessionByToken(rawToken: string): boolean {
    if (typeof rawToken !== "string" || !/^[a-f0-9]{64}$/i.test(rawToken)) {
      return false;
    }
    const tokenHash = hashSessionToken(rawToken);
    const res = this.db
      .prepare(`DELETE FROM sessions WHERE token_hash = ?`)
      .run(tokenHash);
    return Number(res.changes) > 0;
  }

  public deleteOperatorByEmail(email: string): void {
    this.db
      .prepare(`DELETE FROM operators WHERE email = ?`)
      .run(email.trim().toLowerCase());
  }

  public checkHealth(): { ok: boolean; operatorCount: number; error?: string } {
    try {
      const row = this.db
        .prepare(`SELECT COUNT(*) AS count FROM operators`)
        .get() as { count: number } | undefined;
      return {
        ok: true,
        operatorCount: Number(row?.count ?? 0),
      };
    } catch (err) {
      return {
        ok: false,
        operatorCount: 0,
        error: err instanceof Error ? err.message : "SQLite database query failed.",
      };
    }
  }

  public close(): void {
    if (this.db.isOpen) {
      this.db.close();
    }
  }
}
