/**
 * Password-reset OTP flow (server-only).
 *
 * `requestReset(email)` / `verifyAndReset(email, code, newPassword)` implement
 * the email-OTP reset against the shared `otp_codes` table:
 *   otp_codes(id, user_id nullable, identifier, channel, purpose, code_hash,
 *   code_salt, expires_at, attempts, max_attempts, consumed_at, created_at)
 *
 * OTP HASHING (shared contract): node:crypto `scrypt` ONLY — salt
 * `randomBytes(16)`, scrypt with N=16384, r=8, p=1, 64-byte key — via the
 * shared `../otp.server` helpers (`hashOtpCode` / `verifyOtpCode`).
 * The hash goes in `code_hash` and the salt in `code_salt` (separate columns,
 * per `migrations/0002_registration.sql` and the OTP stream). Verification
 * re-derives with the stored salt and compares with `timingSafeEqual`.
 * Plaintext codes are NEVER stored or logged.
 *
 * ANTI-ENUMERATION: `requestReset` always returns the same generic 200
 * message whether the email exists or not. The one honest exception is a
 * missing email provider: 503 `EMAIL_NOT_CONFIGURED` — never fake "sent".
 * `verifyAndReset` returns the SAME 400 `OTP_INVALID_OR_EXPIRED` for a wrong
 * code and an expired/missing code, so wrong vs expired is indistinguishable.
 *
 * RATE LIMITS (implemented here)
 * - 60 s cooldown per email (in-process map).
 * - Max 5 codes / email / hour (counted from `otp_codes` rows — survives
 *   restarts; the in-process cooldown does NOT).
 * - Max 20 requests / IP / hour (in-process map).
 * The in-process maps reset on process restart and are NOT shared across
 * instances. That is acceptable for a single-instance deployment; a
 * DB-backed rate-limit table is the documented production hardening
 * follow-up (see `RATE_LIMIT_NOTE` below) if UniConnect ever runs more than
 * one instance.
 *
 * RESET SEMANTICS: a successful reset consumes the code, invalidates all
 * sibling reset OTPs for the email, updates the Better Auth credential
 * `account` password (hashed with Better Auth's own `hashPassword`, scrypt —
 * see `register.server.ts`), and revokes ALL sessions for the user (deletes
 * `session` rows). It NEVER auto-signs-in: no session is created.
 */
import { randomInt, randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { hashOtpCode, incrementOtpAttemptAtomic, verifyOtpCode } from "../otp.server.ts";
import { withTransaction, type DbPort } from "../registration/register.server.ts";
import { MAX_PASSWORD_LENGTH } from "../registration/registration-inputs.ts";

export type { DbPort } from "../registration/register.server.ts";
/** Shared OTP hashing (scrypt, salt + hash in separate columns) — re-exported for tests. */
export { hashOtpCode, verifyOtpCode } from "../otp.server.ts";

export const OTP_CODE_TTL_MINUTES = 10;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_COOLDOWN_SECONDS = 60;
export const OTP_MAX_CODES_PER_EMAIL_PER_HOUR = 5;
export const OTP_MAX_REQUESTS_PER_IP_PER_HOUR = 20;

export const EMAIL_NOT_CONFIGURED = "EMAIL_NOT_CONFIGURED";
export const EMAIL_SEND_FAILED = "EMAIL_SEND_FAILED";
export const OTP_INVALID_OR_EXPIRED = "OTP_INVALID_OR_EXPIRED";
export const OTP_ATTEMPTS_EXCEEDED = "OTP_ATTEMPTS_EXCEEDED";

export const GENERIC_RESET_MESSAGE =
  "If an account exists for this email, a password reset code has been sent.";

/**
 * Production hardening note: the per-IP counter and the per-email cooldown
 * below live in process memory (they reset on restart and do not share across
 * instances). The per-email hourly cap is DB-backed via `otp_codes` counts
 * and DOES survive restarts. If UniConnect ever runs multi-instance, move
 * the cooldown + IP counters into a `rate_limits` table (or the existing
 * `otp_codes`/`audit_logs` tables) — the function signatures already take
 * the values they need, so only the storage changes.
 */
export const RATE_LIMIT_NOTE =
  "In-process cooldown/IP maps reset on restart and are single-instance only; " +
  "the per-email hourly cap is DB-backed via otp_codes counts.";

export class PasswordResetError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "PasswordResetError";
    this.code = code;
    this.status = status;
  }
}

// ── Pure OTP helpers (unit-tested) ──────────────────────────────────────────
// Hashing/verification live in the shared `../otp.server` module (scrypt
// N=16384 r=8 p=1, random 16-byte salt, `timingSafeEqual`; salt and hash are
// stored in the SEPARATE `code_salt` / `code_hash` columns — see the report
// note on the contract's "salt:hash" wording vs the 0002 schema).

/** Generate a 6-digit numeric code (100000–999999 inclusive). */
export function generateOtpCode(): string {
  return String(randomInt(100000, 1000000));
}

export type OtpRow = {
  id: string;
  code_hash: string;
  code_salt: string | null;
  expires_at: Date | string;
  attempts: number;
  max_attempts: number;
  consumed_at: Date | string | null;
};

/** True when the OTP row is still usable (not consumed, not expired). */
export function isOtpLive(row: OtpRow, now: Date = new Date()): boolean {
  if (row.consumed_at !== null) return false;
  const expires = row.expires_at instanceof Date ? row.expires_at : new Date(row.expires_at);
  return expires.getTime() > now.getTime();
}

export type OtpAttemptOutcome = "match" | "mismatch" | "invalid_or_expired" | "exhausted";

/**
 * Pure classification of one verification attempt against the latest OTP row
 * (no DB, no side effects — the caller applies the outcome). Order matters:
 * missing/expired -> invalid; attempts exhausted -> exhausted; then the
 * constant-time code comparison.
 */
export async function evaluateOtpAttempt(
  row: OtpRow | null,
  code: string,
  now: Date = new Date(),
): Promise<OtpAttemptOutcome> {
  if (!row || !isOtpLive(row, now)) return "invalid_or_expired";
  if (row.attempts >= row.max_attempts) return "exhausted";
  const ok = await verifyOtpCode(code, row.code_hash, row.code_salt ?? "");
  return ok ? "match" : "mismatch";
}

// ── Rate limits (in-process; see RATE_LIMIT_NOTE) ───────────────────────────

const emailCooldown = new Map<string, number>();
const ipRequests = new Map<string, number[]>();

/** For tests: clear the in-process rate-limit state. */
export function __resetRateLimitsForTests(): void {
  emailCooldown.clear();
  ipRequests.clear();
}

function checkRateLimits(email: string, ip: string | undefined, nowMs: number): void {
  const last = emailCooldown.get(email);
  if (last !== undefined && nowMs - last < OTP_COOLDOWN_SECONDS * 1000) {
    throw new PasswordResetError(
      "OTP_COOLDOWN",
      429,
      "A reset code was just sent — please wait a minute before requesting another",
    );
  }
  if (ip) {
    const windowStart = nowMs - 60 * 60 * 1000;
    const hits = (ipRequests.get(ip) ?? []).filter((t) => t > windowStart);
    if (hits.length >= OTP_MAX_REQUESTS_PER_IP_PER_HOUR) {
      throw new PasswordResetError(
        "OTP_RATE_LIMITED",
        429,
        "Too many reset requests from this address — please try again later",
      );
    }
    hits.push(nowMs);
    ipRequests.set(ip, hits);
  }
  emailCooldown.set(email, nowMs);
}

// ── Email provider seam (owned by the email stream) ─────────────────────────

import type { EmailAdapter } from "../email.server.ts";
export type { EmailAdapter as EmailPort } from "../email.server.ts";
import { getEmail } from "../email.server.ts";

/**
 * Load the email provider via `getEmail()` from `../email.server`.
 * `getEmail()` THROWS when unconfigured — that is caught here and reported
 * as `null`, so callers fail closed with 503 `EMAIL_NOT_CONFIGURED` instead
 * of pretending the code was sent. (The log-only dev adapter counts as
 * configured in non-production; it never delivers a real code — see the
 * email stream's docs.)
 */
export async function loadEmail(): Promise<import("../email.server.ts").EmailAdapter | null> {
  try {
    return getEmail();
  } catch {
    return null;
  }
}

// ── Reset flow ──────────────────────────────────────────────────────────────

export type RequestResetResult = { message: string };

/**
 * Request a password-reset code.
 *
 * Always returns the generic 200 message whether the email exists or not —
 * EXCEPT when no email provider is configured, which is an honest 503
 * `EMAIL_NOT_CONFIGURED` (never fake "sent"). Only users WITH a local
 * (credential) password get a code; OAuth-only accounts get nothing (and the
 * caller cannot tell the difference).
 */
export async function requestReset(
  rawEmail: string,
  opts: {
    ip?: string;
    email?: EmailAdapter | null;
    db?: DbPort;
    /** Injectable transaction runner (tests). Defaults to `withTransaction`. */
    tx?: (fn: (db: DbPort) => Promise<void>) => Promise<void>;
  } = {},
): Promise<RequestResetResult> {
  const email = rawEmail.trim().toLowerCase();
  const nowMs = Date.now();
  // Provider check BEFORE the rate limits (Wave 1 fix 10): the old order
  // recorded the 60 s cooldown first, so a request that then failed with
  // 503 EMAIL_NOT_CONFIGURED still burned the caller's cooldown — the
  // next attempt inside the window got a misleading 429 instead of the
  // honest 503. The cooldown is only recorded once delivery is possible.
  const emailPort = opts.email !== undefined ? opts.email : await loadEmail();
  if (!emailPort) {
    throw new PasswordResetError(
      EMAIL_NOT_CONFIGURED,
      503,
      "Email delivery is not configured yet, so a reset code cannot be sent",
    );
  }
  checkRateLimits(email, opts.ip, nowMs);
  const db =
    opts.db ??
    (await (async (): Promise<DbPort> => {
      const { getSql } = await import("../db.ts");
      const sql = await getSql();
      return { query: async (text, params = []) => sql.query(text, params) };
    })());

  // DB-backed hourly cap (survives restarts, unlike the in-process maps).
  const sentLastHour = await db.query(
    `select count(*)::int as n from otp_codes
      where identifier = $1 and purpose = 'password_reset'
        and created_at > now() - interval '1 hour'`,
    [email],
  );
  if (Number((sentLastHour[0] as Record<string, unknown> | undefined)?.n ?? 0) >= OTP_MAX_CODES_PER_EMAIL_PER_HOUR) {
    throw new PasswordResetError(
      "OTP_RATE_LIMITED",
      429,
      "Too many reset codes for this email — please try again later",
    );
  }

  const users = await db.query(
    `select u.id as id from "user" u
      join "account" a on a."userId" = u.id and a."providerId" = 'credential'
      where lower(u.email) = $1 limit 1`,
    [email],
  );
  if (users.length === 0) {
    // Anti-enumeration: same generic message, no code created, no email sent.
    return { message: GENERIC_RESET_MESSAGE };
  }
  const userId = String((users[0] as Record<string, unknown>).id);
  const code = generateOtpCode();
  const hashed = await hashOtpCode(code);
  const otpId = randomUUID();
  const expiresAt = new Date(nowMs + OTP_CODE_TTL_MINUTES * 60 * 1000).toISOString();
  const runTx = opts.tx ?? withTransaction;
  await runTx(async (tx) => {
    await tx.query(
      `update otp_codes set consumed_at = now()
        where identifier = $1 and purpose = 'password_reset' and consumed_at is null`,
      [email],
    );
    await tx.query(
      `insert into otp_codes
         (id, user_id, identifier, channel, purpose, code_hash, code_salt,
          expires_at, attempts, max_attempts, consumed_at, created_at)
       values ($1, $2, $3, 'email', 'password_reset', $4, $5, $6, 0, $7, null, now())`,
      [otpId, userId, email, hashed.codeHash, hashed.codeSalt, expiresAt, OTP_MAX_ATTEMPTS],
    );
  });
  // The code is sent only here, after the row is committed. Never log it.
  try {
    await emailPort.send({
      to: email,
      subject: "UniConnect password reset code",
      text:
        `Your UniConnect password reset code is ${code}. ` +
        `It expires in ${OTP_CODE_TTL_MINUTES} minutes. ` +
        `If you did not request this, ignore this email.`,
    });
  } catch {
    // The code was never delivered: invalidate the just-created row so a
    // live, never-delivered code cannot be guessed later, and report the
    // failure honestly as 503 EMAIL_SEND_FAILED instead of a raw 500
    // (Wave 1 fix 8). The invalidation is best-effort — if it fails, the
    // 503 below is still the correct response (the row expires in 10 min).
    try {
      await db.query(
        `update otp_codes set consumed_at = now() where id = $1 and consumed_at is null`,
        [otpId],
      );
    } catch {
      // Best-effort only; never mask the send failure.
    }
    throw new PasswordResetError(
      EMAIL_SEND_FAILED,
      503,
      "The reset code could not be sent. Please try again.",
    );
  }
  return { message: GENERIC_RESET_MESSAGE };
}

export type VerifyAndResetResult = { ok: true };

/**
 * Verify a reset code and set the new password.
 *
 * - No / expired code, or a wrong code: same 400 `OTP_INVALID_OR_EXPIRED`.
 *   A wrong code increments `attempts` by 1.
 * - Attempts exhausted: 403 `OTP_ATTEMPTS_EXCEEDED`, and the code is
 *   invalidated.
 * - On match: the code is consumed, the new password (min 8 chars, validated
 *   BEFORE the code is consumed so a short password does not burn a valid
 *   code) is set on the Better Auth credential account, all sibling reset
 *   OTPs are invalidated, and ALL sessions for the user are revoked.
 *   Never auto-signs-in — no session is created.
 */
export async function verifyAndReset(
  rawEmail: string,
  code: string,
  newPassword: string,
  opts: { db?: (fn: (db: DbPort) => Promise<VerifyAndResetResult>) => Promise<VerifyAndResetResult> } = {},
): Promise<VerifyAndResetResult> {
  const email = rawEmail.trim().toLowerCase();
  if (typeof newPassword !== "string" || newPassword.length < 8) {
    throw new PasswordResetError(
      "PASSWORD_TOO_SHORT",
      400,
      "Password must be at least 8 characters",
    );
  }
  // Max length mirrors MAX_PASSWORD_LENGTH enforced in
  // `normalizeVerifyResetInput` (registration-inputs.ts) — checked here
  // BEFORE the code is consumed, so an over-long password does not burn
  // a valid code (S-12, coordinator 2026-11-28).
  if (newPassword.length > MAX_PASSWORD_LENGTH) {
    throw new PasswordResetError(
      "PASSWORD_TOO_LONG",
      400,
      "Password must be at most 128 characters",
    );
  }
  const run = opts.db ?? withTransaction;
  return run(async (db) => {
    const rows = await db.query(
      `select id, code_hash, code_salt, expires_at, attempts, max_attempts,
              consumed_at, user_id
         from otp_codes
        where identifier = $1 and purpose = 'password_reset'
        order by created_at desc limit 1`,
      [email],
    );
    const row = (rows[0] as unknown as (OtpRow & { user_id?: unknown }) | undefined) ?? null;
    const outcome = await evaluateOtpAttempt(row, code);
    if (outcome === "invalid_or_expired") {
      throw new PasswordResetError(
        OTP_INVALID_OR_EXPIRED,
        400,
        "The reset code is invalid or has expired",
      );
    }
    if (outcome === "exhausted") {
      if (row) {
        await db.query(
          `update otp_codes set consumed_at = now() where id = $1 and consumed_at is null`,
          [row.id],
        );
      }
      throw new PasswordResetError(
        OTP_ATTEMPTS_EXCEEDED,
        403,
        "Too many incorrect attempts — request a new reset code",
      );
    }
    if (outcome === "mismatch") {
      if (row) {
        // Stream D (S-16): atomic increment — `UPDATE … WHERE attempts <
        // max_attempts RETURNING attempts`. Two concurrent wrong guesses
        // can no longer both pass a stale `attempts = 4` read: Postgres
        // serialises the updates on the row lock, the second one matches
        // 0 rows, and `null` here means a concurrent guess exhausted the
        // code first — consume it and report exhaustion, never a 6th guess.
        const incremented = await incrementOtpAttemptAtomic(db, row.id);
        if (incremented === null) {
          await db.query(
            `update otp_codes set consumed_at = now() where id = $1 and consumed_at is null`,
            [row.id],
          );
          throw new PasswordResetError(
            OTP_ATTEMPTS_EXCEEDED,
            403,
            "Too many incorrect attempts — request a new reset code",
          );
        }
      }
      throw new PasswordResetError(
        OTP_INVALID_OR_EXPIRED,
        400,
        "The reset code is invalid or has expired",
      );
    }
    // Match.
    const userId = String(row!.user_id ?? "");
    if (!userId) {
      throw new PasswordResetError(
        OTP_INVALID_OR_EXPIRED,
        400,
        "The reset code is invalid or has expired",
      );
    }
    await db.query(
      `update otp_codes set consumed_at = now() where id = $1 and consumed_at is null`,
      [row!.id],
    );
    const accounts = await db.query(
      `select id from "account" where "userId" = $1 and "providerId" = 'credential' limit 1`,
      [userId],
    );
    if (accounts.length === 0) {
      throw new PasswordResetError(
        "NO_LOCAL_PASSWORD",
        400,
        "This account does not use a password — sign in with your provider instead",
      );
    }
    const passwordHash = await hashPassword(newPassword);
    await db.query(
      `update "account" set password = $1, "updatedAt" = now()
        where "userId" = $2 and "providerId" = 'credential'`,
      [passwordHash, userId],
    );
    await db.query(
      `update otp_codes set consumed_at = now()
        where identifier = $1 and purpose = 'password_reset' and consumed_at is null`,
      [email],
    );
    await db.query(`delete from "session" where "userId" = $1`, [userId]);
    return { ok: true as const };
  });
}
