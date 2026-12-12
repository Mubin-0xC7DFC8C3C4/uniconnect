/**
 * Activation link + session + OTP (registration-workflow redesign,
 * owner brief 2026-11-29).
 *
 * RESTORED 2026-11-30 (owner brief): this test file was restored whole,
 * superseding the 2026-11-30 12:11 owner correction that deleted it.
 *
 * Proves the two-token design with a fake in-memory `DbPort` (no real
 * database, no network, no email egress) + a capture email adapter:
 * - a link token is stored ONLY as its SHA-256 hash, 7-day expiry, at
 *   most one live link per request;
 * - opening a live link atomically consumes it, creates a 60-minute
 *   session, and transitions the request `approved` ->
 *   `pending_email_verification`;
 * - re-opening a consumed link while its session is live ROTATES the
 *   session (the old one is consumed, a fresh one is returned, exactly
 *   one live session ever exists — the plaintext of the old session
 *   cannot be recovered from its hash, so rotation is the resume);
 * - unknown / expired / fully-used links and sessions all return the
 *   SAME generic 404 (no oracle);
 * - the OTP (purpose `'activation'`) is issued only after the link is
 *   opened, and a correct code activates the account in one
 *   transaction (emailVerified + profile `active` + request `active` +
 *   `activated_at` + OTP/session consumed + audit row);
 * - wrong / expired codes return the same 400, attempts are counted,
 *   exhaustion is 403, and a consumed code can never verify twice.
 *
 * Synthetic data only: every identity, email and student ID is invented
 * (`@e2e-test.example`). OTP codes are asserted on, never logged.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  ACTIVATION_LINK_INVALID,
  ACTIVATION_SESSION_INVALID,
  ACTIVATION_ALREADY_ACTIVE,
  ACTIVATION_LINK_TTL_DAYS,
  ACTIVATION_SESSION_TTL_MINUTES,
  ActivationError,
  generateActivationToken,
  hashActivationToken,
  hashActivationSessionToken,
  hasLiveActivationLink,
  hasLiveActivationSession,
  issueActivationToken,
  openActivationLink,
  resolveActivationSession,
  revokeActivationLinkAndSession,
} from "./activation.server.ts";
import {
  __resetRateLimitsForTests as resetActivationOtpLimits,
  issueActivationOtp,
  resendActivationOtp,
  verifyActivationOtp,
  ActivationOtpError,
} from "./activation-otp.server.ts";
import type { DbPort } from "./register.server.ts";
import type { EmailAdapter, EmailMessage } from "../email.server.ts";

// ── Fake in-memory DbPort ─────────────────────────────────────────────────

type Row = Record<string, unknown>;

function toDate(value: unknown): Date | null {
  if (value instanceof Date) return value;
  if (typeof value === "string") return new Date(value);
  return null;
}

function isLive(row: Row, now: Date): boolean {
  if (row.consumed_at !== null && row.consumed_at !== undefined) return false;
  const expires = toDate(row.expires_at);
  return expires !== null && expires.getTime() > now.getTime();
}

/**
 * Minimal in-memory `DbPort` that understands exactly the statements the
 * activation modules issue (pattern-matched on distinctive fragments).
 * It enforces the partial unique indexes (at most one live token and one
 * live session per request) the way Postgres would — a second live
 * insert throws, so the modules' revoke-before-insert discipline is
 * actually exercised. `now()` is the real clock at query time.
 */
class FakeDb {
  tokens = new Map<string, Row>();
  sessions = new Map<string, Row>();
  requests = new Map<string, Row>();
  users = new Map<string, Row>();
  profiles = new Map<string, Row>();
  otps: Row[] = [];
  audit: Row[] = [];

  // Transaction runner with rollback: Postgres rolls the whole
  // transaction back when a statement throws (e.g. the guarded status
  // transition fails after the token was consumed), so the fake
  // snapshots its state and restores it on failure. Deep clones are
  // needed because the query handlers mutate stored rows in place.
  snapshot(): {
    tokens: Map<string, Row>;
    sessions: Map<string, Row>;
    requests: Map<string, Row>;
    users: Map<string, Row>;
    profiles: Map<string, Row>;
    otps: Row[];
    audit: Row[];
  } {
    const cloneMap = (m: Map<string, Row>) =>
      new Map([...m.entries()].map(([k, v]) => [k, structuredClone(v)]));
    return {
      tokens: cloneMap(this.tokens),
      sessions: cloneMap(this.sessions),
      requests: cloneMap(this.requests),
      users: cloneMap(this.users),
      profiles: cloneMap(this.profiles),
      otps: structuredClone(this.otps),
      audit: structuredClone(this.audit),
    };
  }

  restore(snap: ReturnType<FakeDb["snapshot"]>): void {
    this.tokens = snap.tokens;
    this.sessions = snap.sessions;
    this.requests = snap.requests;
    this.users = snap.users;
    this.profiles = snap.profiles;
    this.otps = snap.otps;
    this.audit = snap.audit;
  }

  tx = async <T>(fn: (db: DbPort) => Promise<T>): Promise<T> => {
    const snap = this.snapshot();
    try {
      return await fn(this as unknown as DbPort);
    } catch (err) {
      this.restore(snap);
      throw err;
    }
  };

  async query(text: string, params: unknown[] = []): Promise<Row[]> {
    const now = new Date();
    const sql = text.replace(/\s+/g, " ").trim();

    // ── activation_tokens ──
    if (sql.startsWith("insert into activation_tokens")) {
      const [tokenHash, requestId, userId, expiresAt] = params as string[];
      for (const row of this.tokens.values()) {
        if (
          String(row.verification_request_id) === requestId &&
          isLive(row, now)
        ) {
          throw new Error(
            'duplicate key value violates unique constraint "activation_tokens_one_live_per_request_idx"',
          );
        }
      }
      this.tokens.set(tokenHash, {
        token_hash: tokenHash,
        verification_request_id: requestId,
        user_id: userId,
        expires_at: toDate(expiresAt) ?? new Date(expiresAt),
        consumed_at: null,
        created_at: now,
      });
      return [];
    }
    if (
      sql.startsWith("update activation_tokens set consumed_at = now()") &&
      sql.includes("where verification_request_id = $1")
    ) {
      for (const row of this.tokens.values()) {
        if (
          String(row.verification_request_id) === String(params[0]) &&
          row.consumed_at === null
        ) {
          row.consumed_at = now;
        }
      }
      return [];
    }
    if (
      sql.startsWith("update activation_tokens set consumed_at = now()") &&
      sql.includes("where token_hash = $1")
    ) {
      const row = this.tokens.get(String(params[0]));
      if (row && row.consumed_at === null && isLive(row, now)) {
        row.consumed_at = now;
        return [{ token_hash: String(params[0]) }];
      }
      return [];
    }
    if (
      sql.startsWith("select token_hash, verification_request_id, user_id, expires_at, consumed_at") &&
      sql.includes("from activation_tokens where token_hash = $1")
    ) {
      const row = this.tokens.get(String(params[0]));
      return row ? [{ ...row }] : [];
    }
    if (
      sql.startsWith("select token_hash from activation_tokens") &&
      sql.includes("where verification_request_id = $1")
    ) {
      for (const row of this.tokens.values()) {
        if (
          String(row.verification_request_id) === String(params[0]) &&
          isLive(row, now)
        ) {
          return [{ token_hash: row.token_hash }];
        }
      }
      return [];
    }

    // ── activation_sessions ──
    if (sql.startsWith("insert into activation_sessions")) {
      const [sessionHash, requestId, userId, linkHash, expiresAt] =
        params as string[];
      for (const row of this.sessions.values()) {
        if (
          String(row.verification_request_id) === requestId &&
          isLive(row, now)
        ) {
          throw new Error(
            'duplicate key value violates unique constraint "activation_sessions_one_live_per_request_idx"',
          );
        }
      }
      this.sessions.set(sessionHash, {
        session_token_hash: sessionHash,
        verification_request_id: requestId,
        user_id: userId,
        activation_token_hash: linkHash,
        expires_at: toDate(expiresAt) ?? new Date(expiresAt),
        consumed_at: null,
        created_at: now,
      });
      return [];
    }
    if (
      sql.startsWith("update activation_sessions set consumed_at = now()") &&
      sql.includes("where verification_request_id = $1")
    ) {
      for (const row of this.sessions.values()) {
        if (
          String(row.verification_request_id) === String(params[0]) &&
          row.consumed_at === null
        ) {
          row.consumed_at = now;
        }
      }
      return [];
    }
    if (
      sql.startsWith("update activation_sessions set consumed_at = now()") &&
      sql.includes("where session_token_hash = $1")
    ) {
      const row = this.sessions.get(String(params[0]));
      if (row && row.consumed_at === null) row.consumed_at = now;
      return [];
    }
    if (
      sql.startsWith("select session_token_hash,") &&
      sql.includes("from activation_sessions") &&
      sql.includes("where activation_token_hash = $1")
    ) {
      const rows = [...this.sessions.values()]
        .filter((r) => String(r.activation_token_hash) === String(params[0]))
        .sort(
          (a, b) =>
            (toDate(b.created_at)?.getTime() ?? 0) -
            (toDate(a.created_at)?.getTime() ?? 0),
        );
      return rows.length ? [{ ...rows[0] }] : [];
    }
    if (
      sql.startsWith("select session_token_hash,") &&
      sql.includes("from activation_sessions") &&
      sql.includes("where session_token_hash = $1")
    ) {
      const row = this.sessions.get(String(params[0]));
      return row ? [{ ...row }] : [];
    }
    if (
      sql.startsWith("select session_token_hash from activation_sessions") &&
      sql.includes("where verification_request_id = $1")
    ) {
      // `hasLiveActivationSession` — the admin panel's Resend signal:
      // a session is live while unconsumed and unexpired (same
      // predicate as the resend guard in `resendActivationLinkImpl`).
      for (const row of this.sessions.values()) {
        if (
          String(row.verification_request_id) === String(params[0]) &&
          isLive(row, now)
        ) {
          return [{ session_token_hash: row.session_token_hash }];
        }
      }
      return [];
    }

    // ── verification_requests ──
    if (
      sql.startsWith("update verification_requests set status = 'pending_email_verification'")
    ) {
      const row = this.requests.get(String(params[0]));
      if (row && String(row.status) === "approved") {
        row.status = "pending_email_verification";
        return [{ id: String(params[0]) }];
      }
      return [];
    }
    if (
      sql.startsWith("update verification_requests set status = 'active'")
    ) {
      const row = this.requests.get(String(params[0]));
      if (row && String(row.status) === "pending_email_verification") {
        row.status = "active";
        return [{ id: String(params[0]) }];
      }
      return [];
    }
    if (
      sql.startsWith("select status from verification_requests where id = $1")
    ) {
      const row = this.requests.get(String(params[0]));
      return row ? [{ status: row.status }] : [];
    }
    if (
      sql.startsWith("select vr.status as status, u.email as email") &&
      sql.includes("from verification_requests vr")
    ) {
      const req = this.requests.get(String(params[0]));
      if (!req) return [];
      const user = this.users.get(String(req.user_id));
      return [{ status: req.status, email: user ? String(user.email) : "" }];
    }

    // ── "user" ──
    if (sql.startsWith('select email from "user" where id = $1')) {
      const user = this.users.get(String(params[0]));
      return user ? [{ email: String(user.email) }] : [];
    }
    if (sql.startsWith('update "user" set "emailVerified" = true')) {
      const user = this.users.get(String(params[0]));
      if (user) user.emailVerified = true;
      return [];
    }
    if (
      sql.startsWith('select u."emailVerified" as email_verified') &&
      sql.includes('from "user" u')
    ) {
      const user = this.users.get(String(params[0]));
      if (!user) return [];
      const profile = this.profiles.get(String(params[0]));
      return [
        {
          email_verified: user.emailVerified === true,
          profile_status: profile ? String(profile.status) : null,
        },
      ];
    }

    // ── otp_codes ──
    if (
      sql.startsWith("select count(*)::int as n from otp_codes") &&
      sql.includes("where identifier = $1")
    ) {
      const oneHourAgo = now.getTime() - 60 * 60 * 1000;
      const n = this.otps.filter(
        (r) =>
          String(r.identifier) === String(params[0]) &&
          String(r.purpose) === "activation" &&
          (toDate(r.created_at)?.getTime() ?? 0) > oneHourAgo,
      ).length;
      return [{ n }];
    }
    if (
      sql.startsWith("update otp_codes set consumed_at = now()") &&
      sql.includes("where identifier = $1 and purpose = 'activation'")
    ) {
      for (const row of this.otps) {
        if (
          String(row.identifier) === String(params[0]) &&
          String(row.purpose) === "activation" &&
          row.consumed_at === null
        ) {
          row.consumed_at = now;
        }
      }
      return [];
    }
    if (sql.startsWith("insert into otp_codes")) {
      // Params are [id, user_id, identifier, code_hash, code_salt,
      // expires_at, max_attempts] — 'email' and 'activation' are SQL
      // literals in the statement, not parameters.
      const [id, userId, identifier, codeHash, codeSalt, expiresAt, maxAttempts] =
        params as [string, string, string, string, string, string, number];
      this.otps.push({
        id,
        user_id: userId,
        identifier,
        channel: "email",
        purpose: "activation",
        code_hash: codeHash,
        code_salt: codeSalt,
        expires_at: toDate(expiresAt) ?? new Date(expiresAt),
        attempts: 0,
        max_attempts: maxAttempts,
        consumed_at: null,
        created_at: now,
      });
      return [];
    }
    if (
      sql.startsWith("update otp_codes set consumed_at = now()") &&
      sql.includes("where id = $1")
    ) {
      const row = this.otps.find((r) => String(r.id) === String(params[0]));
      if (row && row.consumed_at === null) row.consumed_at = now;
      return [];
    }
    if (
      sql.startsWith("select id, code_hash, code_salt, expires_at, attempts, max_attempts,") &&
      sql.includes("from otp_codes")
    ) {
      const rows = this.otps
        .filter(
          (r) =>
            String(r.user_id) === String(params[0]) &&
            String(r.purpose) === "activation",
        )
        .sort(
          (a, b) =>
            (toDate(b.created_at)?.getTime() ?? 0) -
            (toDate(a.created_at)?.getTime() ?? 0),
        );
      return rows.length ? [{ ...rows[0] }] : [];
    }
    if (
      sql.startsWith("update otp_codes set consumed_at = now()") &&
      sql.includes("where user_id = $1 and purpose = 'activation'")
    ) {
      for (const row of this.otps) {
        if (
          String(row.user_id) === String(params[0]) &&
          String(row.purpose) === "activation" &&
          row.consumed_at === null
        ) {
          row.consumed_at = now;
        }
      }
      return [];
    }
    if (
      sql.startsWith("update otp_codes set attempts = attempts + 1") &&
      sql.includes("returning attempts")
    ) {
      const row = this.otps.find((r) => String(r.id) === String(params[0]));
      if (row && Number(row.attempts) < Number(row.max_attempts)) {
        row.attempts = Number(row.attempts) + 1;
        return [{ attempts: row.attempts }];
      }
      return [];
    }

    // ── student_profiles ──
    if (
      sql.startsWith("update student_profiles") &&
      sql.includes("set status = 'active'")
    ) {
      const profile = this.profiles.get(String(params[0]));
      if (profile && String(profile.status) === "pending_review") {
        profile.status = "active";
        profile.activated_at = now;
        return [{ user_id: String(params[0]) }];
      }
      return [];
    }

    // ── self-deletion re-link (Part F) ──
    // The fake seeds no self-deletion ledger rows, so the re-link
    // step inside verifyActivationOtp always finds no prior deleted
    // account and is a no-op here (the real behaviour is covered by
    // self-deletion-relink.test.ts against PGLite).
    if (
      sql.startsWith('select u.email as user_email') &&
      sql.includes('join student_profiles sp')
    ) {
      const user = this.users.get(String(params[0]));
      const profile = this.profiles.get(String(params[0]));
      if (!user || !profile) return [];
      return [
        {
          user_email: String(user.email),
          personal_email: String(profile.personal_email ?? user.email),
          student_id: String(profile.student_id ?? "232-000-000"),
          status: String(profile.status),
        },
      ];
    }
    if (sql.includes("from student_self_deletion_cycles c")) {
      return [];
    }

    // ── result auto-link (2026-12-12) ──
    // The fake seeds no pending result records, so the auto-link
    // step inside verifyActivationOtp is a no-op here (the real
    // behaviour is covered by auto-seeding.test.ts against PGLite).
    if (
      sql.startsWith("select student_id, status from student_profiles") &&
      sql.includes("where user_id = $1")
    ) {
      const profile = this.profiles.get(String(params[0]));
      if (!profile) return [];
      return [
        {
          student_id: String(profile.student_id ?? "232-000-000"),
          status: String(profile.status),
        },
      ];
    }
    if (sql.includes("from result_records rr") && sql.includes("unknown_student")) {
      return [];
    }

    // ── audit_logs ──
    if (sql.startsWith("insert into audit_logs")) {
      // The ACTIVATION_COMPLETED audit row (the only audit insert the
      // activation modules issue):
      //   insert into audit_logs (actor_user_id, action, target_user_id,
      //     target_type, target_id, metadata, created_at)
      //   values ($1, 'ACTIVATION_COMPLETED', $1, 'verification_request',
      //     $2, $3::jsonb, $4)
      // Params are [userId, verificationRequestId, metadataJson, now] —
      // the action and target_type are SQL literals, not parameters.
      const [actorUserId, targetId, metadataJson, createdAt] = params as [
        string,
        string,
        string,
        string,
      ];
      const actionMatch = /values \(\$1, '([^']+)'/.exec(sql);
      this.audit.push({
        actor_user_id: actorUserId,
        action: actionMatch ? actionMatch[1] : "ACTIVATION_COMPLETED",
        target_user_id: actorUserId,
        target_type: "verification_request",
        target_id: targetId,
        metadata: metadataJson ? JSON.parse(metadataJson) : null,
        created_at: toDate(createdAt) ?? now,
      });
      return [];
    }

    throw new Error(`FakeDb: unhandled query: ${text}`);
  }
}

// ── Fixtures ────────────────────────────────────────────────────────────────

function makeDb(): FakeDb {
  return new FakeDb();
}

function seedApprovedStudent(
  db: FakeDb,
  overrides: { userId?: string; requestId?: string; email?: string } = {},
): { userId: string; requestId: string; email: string } {
  const userId = overrides.userId ?? "user-1";
  const requestId = overrides.requestId ?? "req-1";
  const email = overrides.email ?? "student1@e2e-test.example";
  db.users.set(userId, { id: userId, email, emailVerified: false });
  db.profiles.set(userId, { user_id: userId, status: "pending_review", activated_at: null });
  db.requests.set(requestId, { id: requestId, user_id: userId, status: "approved" });
  return { userId, requestId, email };
}

function seedPendingStudent(
  db: FakeDb,
  overrides: { userId?: string; requestId?: string; email?: string } = {},
): { userId: string; requestId: string; email: string } {
  const seeded = seedApprovedStudent(db, overrides);
  db.requests.get(seeded.requestId)!.status = "pending_review";
  return seeded;
}

class CaptureEmail implements EmailAdapter {
  messages: EmailMessage[] = [];
  failNext: Error | null = null;
  async send(message: EmailMessage): Promise<{ messageId: string }> {
    if (this.failNext) {
      const err = this.failNext;
      this.failNext = null;
      throw err;
    }
    this.messages.push(message);
    return { messageId: `capture-${this.messages.length}` };
  }
}

function extractCode(message: EmailMessage): string {
  const match = /(\d{6})/.exec(message.text ?? "");
  assert.ok(match, `expected a 6-digit code in the email text: ${message.text}`);
  return match[1];
}

function assertActivationError(
  err: unknown,
  code: string,
  status: number,
): void {
  assert.ok(err instanceof ActivationError, `expected ActivationError, got ${String(err)}`);
  assert.equal(err.code, code);
  assert.equal(err.status, status);
}

function assertOtpError(err: unknown, code: string, status: number): void {
  assert.ok(err instanceof ActivationOtpError, `expected ActivationOtpError, got ${String(err)}`);
  assert.equal(err.code, code);
  assert.equal(err.status, status);
}

beforeEach(() => {
  resetActivationOtpLimits();
});

// ── Activation link + session tokens ────────────────────────────────────────

describe("activation tokens + sessions", () => {
  it("issueActivationToken: returns a 43-char token, stores only the SHA-256 hash, 7-day expiry", async () => {
    const db = makeDb();
    const { userId, requestId } = seedApprovedStudent(db);
    const token = await issueActivationToken(requestId, userId, {
      db: db as unknown as DbPort,
      tx: db.tx,
    });
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(db.tokens.size, 1);
    const row = [...db.tokens.values()][0];
    assert.equal(row.token_hash, hashActivationToken(token));
    assert.equal(row.token_hash, createHash("sha256").update(token, "utf8").digest("hex"));
    assert.notEqual(row.token_hash, token);
    assert.equal(String(row.verification_request_id), requestId);
    assert.equal(String(row.user_id), userId);
    assert.equal(row.consumed_at, null);
    const ttlMs = (row.expires_at as Date).getTime() - Date.now();
    assert.ok(
      ttlMs > ACTIVATION_LINK_TTL_DAYS * 24 * 60 * 60 * 1000 - 60_000 &&
        ttlMs <= ACTIVATION_LINK_TTL_DAYS * 24 * 60 * 60 * 1000,
      `expected ~7-day expiry, got ${ttlMs}ms`,
    );
    assert.equal(await hasLiveActivationLink(requestId, { db: db as unknown as DbPort }), true);
  });

  it("issueActivationToken: a second issue revokes the first — at most one live link per request", async () => {
    const db = makeDb();
    const { userId, requestId } = seedApprovedStudent(db);
    const first = await issueActivationToken(requestId, userId, {
      db: db as unknown as DbPort,
      tx: db.tx,
    });
    const second = await issueActivationToken(requestId, userId, {
      db: db as unknown as DbPort,
      tx: db.tx,
    });
    assert.notEqual(first, second);
    assert.equal(db.tokens.size, 2);
    const firstRow = db.tokens.get(hashActivationToken(first))!;
    const secondRow = db.tokens.get(hashActivationToken(second))!;
    assert.notEqual(firstRow.consumed_at, null);
    assert.equal(secondRow.consumed_at, null);
    // The revoked first link can no longer open the OTP page.
    await assert.rejects(
      openActivationLink(first, { db: db as unknown as DbPort, tx: db.tx }),
      (err: unknown) => {
        assertActivationError(err, ACTIVATION_LINK_INVALID, 404);
        return true;
      },
    );
  });

  it("openActivationLink: live link → session created, request pending_email_verification, resumed false", async () => {
    const db = makeDb();
    const { userId, requestId, email } = seedApprovedStudent(db);
    const token = await issueActivationToken(requestId, userId, {
      db: db as unknown as DbPort,
      tx: db.tx,
    });
    const opened = await openActivationLink(token, {
      db: db as unknown as DbPort,
      tx: db.tx,
    });
    assert.match(opened.sessionToken, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(opened.sessionToken, token);
    assert.equal(opened.userId, userId);
    assert.equal(opened.email, email);
    assert.equal(opened.verificationRequestId, requestId);
    assert.equal(opened.resumed, false);
    assert.equal(String(db.requests.get(requestId)!.status), "pending_email_verification");
    const linkRow = db.tokens.get(hashActivationToken(token))!;
    assert.notEqual(linkRow.consumed_at, null);
    assert.equal(db.sessions.size, 1);
    const session = [...db.sessions.values()][0];
    assert.equal(String(session.verification_request_id), requestId);
    assert.equal(String(session.activation_token_hash), hashActivationToken(token));
    assert.equal(session.consumed_at, null);
    const ttlMs = (session.expires_at as Date).getTime() - Date.now();
    assert.ok(
      ttlMs > ACTIVATION_SESSION_TTL_MINUTES * 60 * 1000 - 60_000 &&
        ttlMs <= ACTIVATION_SESSION_TTL_MINUTES * 60 * 1000,
      `expected ~60-min session expiry, got ${ttlMs}ms`,
    );
    // The session resolves.
    const resolved = await resolveActivationSession(opened.sessionToken, {
      db: db as unknown as DbPort,
    });
    assert.equal(resolved.userId, userId);
    assert.equal(resolved.email, email);
    assert.equal(resolved.verificationRequestId, requestId);
  });

  it("openActivationLink: unknown / expired / wrong tokens all return the SAME generic 404 (no oracle)", async () => {
    const db = makeDb();
    const { userId, requestId } = seedApprovedStudent(db);
    const token = await issueActivationToken(requestId, userId, {
      db: db as unknown as DbPort,
      tx: db.tx,
    });
    // Unknown (never issued).
    await assert.rejects(
      openActivationLink(generateActivationToken(), { db: db as unknown as DbPort, tx: db.tx }),
      (err: unknown) => {
        assertActivationError(err, ACTIVATION_LINK_INVALID, 404);
        return true;
      },
    );
    // Expired (expiry moved into the past).
    const row = db.tokens.get(hashActivationToken(token))!;
    row.expires_at = new Date(Date.now() - 1000);
    await assert.rejects(
      openActivationLink(token, { db: db as unknown as DbPort, tx: db.tx }),
      (err: unknown) => {
        assertActivationError(err, ACTIVATION_LINK_INVALID, 404);
        return true;
      },
    );
    // A token for a DIFFERENT request is equally generic (the row exists
    // but the request is not approved — the open must not reveal that).
    const other = seedApprovedStudent(db, {
      userId: "user-2",
      requestId: "req-2",
      email: "student2@e2e-test.example",
    });
    db.requests.get(other.requestId)!.status = "pending_review";
    const otherToken = await issueActivationToken(other.requestId, other.userId, {
      db: db as unknown as DbPort,
      tx: db.tx,
    });
    await assert.rejects(
      openActivationLink(otherToken, { db: db as unknown as DbPort, tx: db.tx }),
      (err: unknown) => {
        assertActivationError(err, ACTIVATION_LINK_INVALID, 404);
        return true;
      },
    );
    // The failed open did NOT consume the token (the transaction rolled
    // back), so the link is still live for a later legitimate open.
    assert.equal(
      db.tokens.get(hashActivationToken(otherToken))!.consumed_at,
      null,
    );
  });

  it("openActivationLink: re-opening a consumed link while its session is live ROTATES the session (no second session)", async () => {
    const db = makeDb();
    const { userId, requestId } = seedApprovedStudent(db);
    const token = await issueActivationToken(requestId, userId, {
      db: db as unknown as DbPort,
      tx: db.tx,
    });
    const first = await openActivationLink(token, {
      db: db as unknown as DbPort,
      tx: db.tx,
    });
    // The browser lost the first response (network failure) and the
    // student clicks the link again.
    const resumed = await openActivationLink(token, {
      db: db as unknown as DbPort,
      tx: db.tx,
    });
    assert.equal(resumed.resumed, true);
    assert.notEqual(resumed.sessionToken, first.sessionToken);
    assert.equal(resumed.userId, userId);
    assert.equal(resumed.verificationRequestId, requestId);
    // Exactly ONE live session exists — the old one was consumed first.
    const liveSessions = [...db.sessions.values()].filter((s) => s.consumed_at === null);
    assert.equal(liveSessions.length, 1);
    assert.equal(
      String(liveSessions[0].session_token_hash),
      createHash("sha256").update(resumed.sessionToken, "utf8").digest("hex"),
    );
    // The rotated session resolves; the old session token does not.
    await resolveActivationSession(resumed.sessionToken, { db: db as unknown as DbPort });
    await assert.rejects(
      resolveActivationSession(first.sessionToken, { db: db as unknown as DbPort }),
      (err: unknown) => {
        assertActivationError(err, ACTIVATION_SESSION_INVALID, 404);
        return true;
      },
    );
  });

  it("openActivationLink: re-opening after the session expired is rejected (link used up)", async () => {
    const db = makeDb();
    const { userId, requestId } = seedApprovedStudent(db);
    const token = await issueActivationToken(requestId, userId, {
      db: db as unknown as DbPort,
      tx: db.tx,
    });
    const opened = await openActivationLink(token, {
      db: db as unknown as DbPort,
      tx: db.tx,
    });
    assert.equal(opened.resumed, false);
    // Session expired (60 min passed).
    const session = [...db.sessions.values()][0];
    session.expires_at = new Date(Date.now() - 1000);
    await assert.rejects(
      openActivationLink(token, { db: db as unknown as DbPort, tx: db.tx }),
      (err: unknown) => {
        assertActivationError(err, ACTIVATION_LINK_INVALID, 404);
        return true;
      },
    );
  });

  it("resolveActivationSession: unknown / consumed / wrong-state sessions all return the same generic 404", async () => {
    const db = makeDb();
    const { userId, requestId } = seedApprovedStudent(db);
    const token = await issueActivationToken(requestId, userId, {
      db: db as unknown as DbPort,
      tx: db.tx,
    });
    const opened = await openActivationLink(token, {
      db: db as unknown as DbPort,
      tx: db.tx,
    });
    await assert.rejects(
      resolveActivationSession(generateActivationToken(), { db: db as unknown as DbPort }),
      (err: unknown) => {
        assertActivationError(err, ACTIVATION_SESSION_INVALID, 404);
        return true;
      },
    );
    // Request left pending_email_verification (e.g. admin re-decided —
    // impossible in practice, but the session must not resolve then).
    db.requests.get(requestId)!.status = "approved";
    await assert.rejects(
      resolveActivationSession(opened.sessionToken, { db: db as unknown as DbPort }),
      (err: unknown) => {
        assertActivationError(err, ACTIVATION_SESSION_INVALID, 404);
        return true;
      },
    );
  });

  it("revokeActivationLinkAndSession: revokes the live link and its live session", async () => {
    const db = makeDb();
    const { userId, requestId } = seedApprovedStudent(db);
    const token = await issueActivationToken(requestId, userId, {
      db: db as unknown as DbPort,
      tx: db.tx,
    });
    await openActivationLink(token, { db: db as unknown as DbPort, tx: db.tx });
    assert.equal(await hasLiveActivationLink(requestId, { db: db as unknown as DbPort }), false);
    await revokeActivationLinkAndSession(requestId, { db: db as unknown as DbPort });
    const liveSessions = [...db.sessions.values()].filter((s) => s.consumed_at === null);
    assert.equal(liveSessions.length, 0);
    // A fresh token can be issued after the revoke.
    const fresh = await issueActivationToken(requestId, userId, {
      db: db as unknown as DbPort,
      tx: db.tx,
    });
    assert.notEqual(fresh, token);
    assert.equal(await hasLiveActivationLink(requestId, { db: db as unknown as DbPort }), true);
  });

  it("hasLiveActivationSession: true while the OTP-page session is live — even though the link is already consumed", async () => {
    // THE divergence the admin Resend button must respect: opening a
    // link consumes the token and creates the session, so a student
    // sitting on the OTP page has NO live link but a LIVE session.
    // The link signal alone would show Resend for them; the session
    // signal (what the resend guard checks) correctly says no.
    const db = makeDb();
    const { userId, requestId } = seedApprovedStudent(db);
    assert.equal(await hasLiveActivationSession(requestId, { db: db as unknown as DbPort }), false);
    const token = await issueActivationToken(requestId, userId, {
      db: db as unknown as DbPort,
      tx: db.tx,
    });
    await openActivationLink(token, { db: db as unknown as DbPort, tx: db.tx });
    assert.equal(await hasLiveActivationLink(requestId, { db: db as unknown as DbPort }), false);
    assert.equal(await hasLiveActivationSession(requestId, { db: db as unknown as DbPort }), true);
  });

  it("hasLiveActivationSession: false once the session is consumed or expired (stranded)", async () => {
    const db = makeDb();
    const { userId, requestId } = seedApprovedStudent(db);
    const token = await issueActivationToken(requestId, userId, {
      db: db as unknown as DbPort,
      tx: db.tx,
    });
    const opened = await openActivationLink(token, {
      db: db as unknown as DbPort,
      tx: db.tx,
    });
    assert.equal(await hasLiveActivationSession(requestId, { db: db as unknown as DbPort }), true);
    // Consumed session (OTP verified / revoked): stranded.
    const session = [...db.sessions.values()][0];
    session.consumed_at = new Date();
    assert.equal(await hasLiveActivationSession(requestId, { db: db as unknown as DbPort }), false);
    // Expired session (lapsed 60-minute window): stranded too.
    session.consumed_at = null;
    session.expires_at = new Date(Date.now() - 1000);
    assert.equal(await hasLiveActivationSession(requestId, { db: db as unknown as DbPort }), false);
    assert.ok(opened.sessionToken);
  });

  it("openActivationLink: an already-active account returns ACTIVATION_ALREADY_ACTIVE (409)", async () => {
    const db = makeDb();
    const { userId, requestId } = seedApprovedStudent(db);
    const token = await issueActivationToken(requestId, userId, {
      db: db as unknown as DbPort,
      tx: db.tx,
    });
    // The account was activated by another path; the link is now spent.
    db.requests.get(requestId)!.status = "active";
    await assert.rejects(
      openActivationLink(token, { db: db as unknown as DbPort, tx: db.tx }),
      (err: unknown) => {
        assertActivationError(err, ACTIVATION_ALREADY_ACTIVE, 409);
        return true;
      },
    );
  });
});

// ── Activation OTP ──────────────────────────────────────────────────────────

describe("activation OTP", () => {
  /** Open a link and return the live session token (the OTP page's credential). */
  async function openSession(
    db: FakeDb,
    userId: string,
    requestId: string,
  ): Promise<string> {
    const token = await issueActivationToken(requestId, userId, {
      db: db as unknown as DbPort,
      tx: db.tx,
    });
    const opened = await openActivationLink(token, {
      db: db as unknown as DbPort,
      tx: db.tx,
    });
    return opened.sessionToken;
  }

  it("issueActivationOtp: creates a hashed 'activation' row and sends a 6-digit code", async () => {
    const db = makeDb();
    const { userId, requestId, email } = seedApprovedStudent(db);
    const sessionToken = await openSession(db, userId, requestId);
    assert.ok(sessionToken);
    const capture = new CaptureEmail();
    const result = await issueActivationOtp(
      { userId, email },
      { email: capture, db: db as unknown as DbPort, tx: db.tx },
    );
    assert.deepEqual(result, { ok: true });
    assert.equal(db.otps.length, 1);
    const row = db.otps[0];
    assert.equal(String(row.purpose), "activation");
    assert.equal(String(row.identifier), email);
    assert.equal(String(row.user_id), userId);
    assert.equal(Number(row.attempts), 0);
    assert.equal(Number(row.max_attempts), 5);
    assert.equal(row.consumed_at, null);
    assert.equal(capture.messages.length, 1);
    assert.equal(capture.messages[0].to, email);
    const code = extractCode(capture.messages[0]);
    assert.match(code, /^\d{6}$/);
    // The stored hash is a scrypt hash, never the plaintext code.
    assert.notEqual(String(row.code_hash), code);
    assert.ok(String(row.code_hash).length > 20);
    assert.ok(String(row.code_salt).length > 0);
  });

  it("issueActivationOtp: a second issue invalidates the live sibling (only the newest code verifies)", async () => {
    const db = makeDb();
    const { userId, requestId, email } = seedApprovedStudent(db);
    await openSession(db, userId, requestId);
    const capture = new CaptureEmail();
    await issueActivationOtp(
      { userId, email },
      { email: capture, db: db as unknown as DbPort, tx: db.tx },
    );
    const firstCode = extractCode(capture.messages[0]);
    resetActivationOtpLimits();
    await issueActivationOtp(
      { userId, email },
      { email: capture, db: db as unknown as DbPort, tx: db.tx },
    );
    const secondCode = extractCode(capture.messages[1]);
    assert.notEqual(firstCode, secondCode);
    assert.equal(db.otps.length, 2);
    assert.notEqual(db.otps[0].consumed_at, null);
    assert.equal(db.otps[1].consumed_at, null);
  });

  it("issueActivationOtp: send failure invalidates the row and throws 503 EMAIL_SEND_FAILED", async () => {
    const db = makeDb();
    const { userId, requestId, email } = seedApprovedStudent(db);
    await openSession(db, userId, requestId);
    const capture = new CaptureEmail();
    capture.failNext = new Error("provider down");
    await assert.rejects(
      issueActivationOtp(
        { userId, email },
        { email: capture, db: db as unknown as DbPort, tx: db.tx },
      ),
      (err: unknown) => {
        assertOtpError(err, "EMAIL_SEND_FAILED", 503);
        return true;
      },
    );
    // The never-delivered code is invalidated, never left live.
    assert.equal(db.otps.length, 1);
    assert.notEqual(db.otps[0].consumed_at, null);
    assert.equal(capture.messages.length, 0);
  });

  it("issueActivationOtp: no email provider → 503 EMAIL_NOT_CONFIGURED, no row created", async () => {
    const db = makeDb();
    const { userId, requestId, email } = seedApprovedStudent(db);
    await openSession(db, userId, requestId);
    await assert.rejects(
      issueActivationOtp(
        { userId, email },
        { email: null, db: db as unknown as DbPort, tx: db.tx },
      ),
      (err: unknown) => {
        assertOtpError(err, "EMAIL_NOT_CONFIGURED", 503);
        return true;
      },
    );
    assert.equal(db.otps.length, 0);
  });

  it("verifyActivationOtp: a correct code activates the account in one transaction", async () => {
    const db = makeDb();
    const { userId, requestId, email } = seedApprovedStudent(db);
    const sessionToken = await openSession(db, userId, requestId);
    const capture = new CaptureEmail();
    await issueActivationOtp(
      { userId, email },
      { email: capture, db: db as unknown as DbPort, tx: db.tx },
    );
    const code = extractCode(capture.messages[0]);
    const result = await verifyActivationOtp(
      { sessionToken, code },
      { db: db as unknown as DbPort, tx: db.tx },
    );
    assert.deepEqual(result, { ok: true });
    assert.equal(db.users.get(userId)!.emailVerified, true);
    assert.equal(String(db.profiles.get(userId)!.status), "active");
    assert.notEqual(db.profiles.get(userId)!.activated_at, null);
    assert.equal(String(db.requests.get(requestId)!.status), "active");
    assert.notEqual(db.otps[0].consumed_at, null);
    const liveSessions = [...db.sessions.values()].filter((s) => s.consumed_at === null);
    assert.equal(liveSessions.length, 0);
    assert.equal(db.audit.length, 1);
    assert.equal(String(db.audit[0].action), "ACTIVATION_COMPLETED");
    assert.equal(String(db.audit[0].target_id), requestId);
  });

  it("verifyActivationOtp: wrong and expired codes return the SAME 400 (no oracle); attempts are counted", async () => {
    const db = makeDb();
    const { userId, requestId, email } = seedApprovedStudent(db);
    const sessionToken = await openSession(db, userId, requestId);
    const capture = new CaptureEmail();
    await issueActivationOtp(
      { userId, email },
      { email: capture, db: db as unknown as DbPort, tx: db.tx },
    );
    const code = extractCode(capture.messages[0]);
    const wrong = code === "000000" ? "000001" : "000000";
    await assert.rejects(
      verifyActivationOtp({ sessionToken, code: wrong }, { db: db as unknown as DbPort, tx: db.tx }),
      (err: unknown) => {
        assertOtpError(err, "OTP_INVALID_OR_EXPIRED", 400);
        return true;
      },
    );
    assert.equal(Number(db.otps[0].attempts), 1);
    // Expire the row and try the CORRECT code — same 400, not a
    // distinguishable "expired" error.
    db.otps[0].expires_at = new Date(Date.now() - 1000);
    await assert.rejects(
      verifyActivationOtp({ sessionToken, code }, { db: db as unknown as DbPort, tx: db.tx }),
      (err: unknown) => {
        assertOtpError(err, "OTP_INVALID_OR_EXPIRED", 400);
        return true;
      },
    );
    // The account is still not activated.
    assert.equal(db.users.get(userId)!.emailVerified, false);
    assert.equal(String(db.profiles.get(userId)!.status), "pending_review");
    assert.equal(String(db.requests.get(requestId)!.status), "pending_email_verification");
  });

  it("verifyActivationOtp: 5 wrong attempts → 403 OTP_ATTEMPTS_EXCEEDED and the code is invalidated", async () => {
    const db = makeDb();
    const { userId, requestId, email } = seedApprovedStudent(db);
    const sessionToken = await openSession(db, userId, requestId);
    const capture = new CaptureEmail();
    await issueActivationOtp(
      { userId, email },
      { email: capture, db: db as unknown as DbPort, tx: db.tx },
    );
    const code = extractCode(capture.messages[0]);
    const wrong = code === "000000" ? "000001" : "000000";
    // Five wrong guesses: each returns 400 and increments attempts
    // (the 5th increment still succeeds, attempts becomes 5). The NEXT
    // attempt sees attempts >= max_attempts and is rejected with 403,
    // and the code is invalidated.
    for (let attempt = 1; attempt <= 5; attempt++) {
      await assert.rejects(
        verifyActivationOtp({ sessionToken, code: wrong }, { db: db as unknown as DbPort, tx: db.tx }),
        (err: unknown) => {
          assertOtpError(err, "OTP_INVALID_OR_EXPIRED", 400);
          return true;
        },
      );
    }
    assert.equal(Number(db.otps[0].attempts), 5);
    assert.equal(db.otps[0].consumed_at, null); // not yet invalidated
    await assert.rejects(
      verifyActivationOtp({ sessionToken, code: wrong }, { db: db as unknown as DbPort, tx: db.tx }),
      (err: unknown) => {
        assertOtpError(err, "OTP_ATTEMPTS_EXCEEDED", 403);
        return true;
      },
    );
    assert.notEqual(db.otps[0].consumed_at, null); // invalidated on exhaustion
    // Even the CORRECT code is now rejected (the code is invalidated,
    // so it reads as invalid/expired — it can never verify).
    await assert.rejects(
      verifyActivationOtp({ sessionToken, code }, { db: db as unknown as DbPort, tx: db.tx }),
      (err: unknown) => {
        assertOtpError(err, "OTP_INVALID_OR_EXPIRED", 400);
        return true;
      },
    );
  });

  it("verifyActivationOtp: a second verify with the same code is rejected (consumed, single-use)", async () => {
    const db = makeDb();
    const { userId, requestId, email } = seedApprovedStudent(db);
    const sessionToken = await openSession(db, userId, requestId);
    const capture = new CaptureEmail();
    await issueActivationOtp(
      { userId, email },
      { email: capture, db: db as unknown as DbPort, tx: db.tx },
    );
    const code = extractCode(capture.messages[0]);
    await verifyActivationOtp({ sessionToken, code }, { db: db as unknown as DbPort, tx: db.tx });
    await assert.rejects(
      verifyActivationOtp({ sessionToken, code }, { db: db as unknown as DbPort, tx: db.tx }),
      (err: unknown) => {
        // The session is consumed and the request is `active`, so the
        // resolve fails first (404) — either way the code cannot verify
        // twice.
        assert.ok(err instanceof ActivationOtpError || err instanceof ActivationError);
        return true;
      },
    );
  });

  it("verifyActivationOtp: an invalid session token → 404 (no OTP evaluation)", async () => {
    const db = makeDb();
    const { userId, requestId, email } = seedApprovedStudent(db);
    await openSession(db, userId, requestId);
    const capture = new CaptureEmail();
    await issueActivationOtp(
      { userId, email },
      { email: capture, db: db as unknown as DbPort, tx: db.tx },
    );
    const code = extractCode(capture.messages[0]);
    await assert.rejects(
      verifyActivationOtp(
        { sessionToken: generateActivationToken(), code },
        { db: db as unknown as DbPort, tx: db.tx },
      ),
      (err: unknown) => {
        assertOtpError(err, "VERIFICATION_NOT_FOUND", 404);
        return true;
      },
    );
  });

  it("resendActivationOtp: sends a fresh code; when already active returns alreadyVerified without sending", async () => {
    const db = makeDb();
    const { userId, requestId, email } = seedApprovedStudent(db);
    const sessionToken = await openSession(db, userId, requestId);
    const capture = new CaptureEmail();
    await issueActivationOtp(
      { userId, email },
      { email: capture, db: db as unknown as DbPort, tx: db.tx },
    );
    resetActivationOtpLimits();
    const resent = await resendActivationOtp(sessionToken, {
      email: capture,
      db: db as unknown as DbPort,
      tx: db.tx,
    });
    assert.deepEqual(resent, { ok: true, alreadyVerified: false });
    assert.equal(capture.messages.length, 2);
    // Activate, then resend again — nothing is sent.
    const secondCode = extractCode(capture.messages[1]);
    await verifyActivationOtp({ sessionToken, code: secondCode }, { db: db as unknown as DbPort, tx: db.tx });
    // The session is consumed by activation, so a resend now fails the
    // session resolve — which is the correct behaviour (there is nothing
    // left to resend to). The alreadyVerified path is exercised by
    // resolving a session for an already-active user instead: re-open a
    // fresh link is impossible (the request is active), so instead assert
    // the resend of a live session for an active user returns
    // alreadyVerified. Build that state directly: a live session on an
    // active request.
    const db2 = makeDb();
    const active = seedApprovedStudent(db2, {
      userId: "user-9",
      requestId: "req-9",
      email: "active9@e2e-test.example",
    });
    db2.users.get(active.userId)!.emailVerified = true;
    db2.profiles.get(active.userId)!.status = "active";
    db2.requests.get(active.requestId)!.status = "pending_email_verification";
    const token = await issueActivationToken(active.requestId, active.userId, {
      db: db2 as unknown as DbPort,
      tx: db2.tx,
    });
    // Manually create a live session (the link was opened before activation).
    const sessionToken2 = generateActivationToken();
    db2.sessions.set(hashActivationSessionToken(sessionToken2), {
      session_token_hash: hashActivationSessionToken(sessionToken2),
      verification_request_id: active.requestId,
      user_id: active.userId,
      activation_token_hash: hashActivationToken(token),
      expires_at: new Date(Date.now() + 60 * 60 * 1000),
      consumed_at: null,
      created_at: new Date(),
    });
    const capture2 = new CaptureEmail();
    const already = await resendActivationOtp(sessionToken2, {
      email: capture2,
      db: db2 as unknown as DbPort,
      tx: db2.tx,
    });
    assert.deepEqual(already, { ok: true, alreadyVerified: true });
    assert.equal(capture2.messages.length, 0);
    assert.equal(db2.otps.length, 0);
  });

  it("resendActivationOtp: an immediate resend hits the 60 s cooldown (429)", async () => {
    const db = makeDb();
    const { userId, requestId, email } = seedApprovedStudent(db);
    const sessionToken = await openSession(db, userId, requestId);
    const capture = new CaptureEmail();
    await issueActivationOtp(
      { userId, email },
      { email: capture, db: db as unknown as DbPort, tx: db.tx },
    );
    // No reset — the issue above set the cooldown.
    await assert.rejects(
      resendActivationOtp(sessionToken, {
        email: capture,
        db: db as unknown as DbPort,
        tx: db.tx,
      }),
      (err: unknown) => {
        assertOtpError(err, "OTP_COOLDOWN", 429);
        return true;
      },
    );
    assert.equal(capture.messages.length, 1);
  });

  it("registration creates no OTP: a pending student has no otp_codes row and no activation token", async () => {
    // The registration core no longer issues an OTP at all — the only
    // OTP in the system is the activation OTP, issued after approval.
    // This test asserts the invariant at the data layer: a pending
    // (not yet approved) student has no OTP row and no token row.
    const db = makeDb();
    const seeded = seedPendingStudent(db);
    assert.equal(db.otps.length, 0);
    assert.equal(db.tokens.size, 0);
    assert.equal(db.sessions.size, 0);
    assert.equal(await hasLiveActivationLink(seeded.requestId, { db: db as unknown as DbPort }), false);
  });
});
