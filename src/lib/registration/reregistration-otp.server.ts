/**
 * Re-registration email-OTP flow (server-only) — OTP-gated re-registration.
 *
 * OWNER DECISION H1 (2026-12-02): a rejected applicant may no longer
 * re-register with just email + student ID. Proof of inbox ownership is
 * required BEFORE any password replacement or new application is created:
 * - `requestReregistrationOtp(email)` sends a 6-digit code to the
 *   rejected account's email (only when the account exists AND its
 *   profile is 'rejected' AND its latest request is 'rejected' — any
 *   other case gets the SAME generic message, no code, no email).
 * - `verifyReregistrationOtp(email, code)` verifies the code and, on a
 *   match, issues a short-lived single-use re-registration TOKEN
 *   (30 minutes). The token is the credential the full re-registration
 *   submit must present (`registerStudent` consumes it atomically in
 *   the re-registration transaction — see `consumeReregistrationToken`
 *   in `./register.server.ts`).
 *
 * Reuses the shared OTP machinery exactly like password-reset /
 * activation OTP:
 * - 6-digit code (`generateOtpCode`), 10-min TTL, 5 attempts, scrypt
 *   hash via the shared `../otp.server` helpers (`hashOtpCode` /
 *   `evaluateOtpAttempt`), atomic attempt counting
 *   (`incrementOtpAttemptAtomic`), `timingSafeEqual` comparison,
 *   consume-on-success + sibling invalidation.
 * - The code is sent DIRECTLY via the email adapter after the OTP row
 *   commits (not via the outbox) — same as password-reset. On send
 *   failure the just-created row is invalidated and a 503
 *   `EMAIL_SEND_FAILED` is thrown, so a committed-but-unsent code can
 *   never be guessed later.
 * - Abuse controls, same as password-reset / activation OTP: 60 s/email
 *   resend cooldown (in-process) + 5/email/hr (DB-backed count of
 *   `otp_codes` rows — survives restarts) + 20/IP/hr (in-process). The
 *   in-process maps reset on restart and are single-instance only (same
 *   caveat as password-reset's `RATE_LIMIT_NOTE`).
 * - Purpose `'reregistration'` (migration 0021) — a distinct purpose so
 *   a password-reset / activation code can never verify a
 *   re-registration and vice versa.
 *
 * TOKENS: a token is 32 random bytes, base64url (43 chars — same shape
 * as an activation token). Only its SHA-256 hash is stored
 * (`reregistration_tokens.token_hash`, migration 0021); the plaintext
 * is returned once and never stored or logged. A token is bound to one
 * user + email, expires 30 minutes after issue, and is consumed (never
 * deleted) when a re-registration uses it. At most one unconsumed token
 * exists per user (partial unique index); verifying a second code
 * consumes the old token first, in the same transaction.
 *
 * ANTI-ENUMERATION (SEC-29): `requestReregistrationOtp` returns the SAME
 * generic 200 message whether the email is rejected, pending, active,
 * or does not exist at all — the caller cannot tell which. The one
 * honest exception is a missing email provider: 503
 * `EMAIL_NOT_CONFIGURED` — never fake "sent". `verifyReregistrationOtp`
 * returns the SAME 400 `OTP_INVALID_OR_EXPIRED` for a wrong code and an
 * expired/missing code, so wrong vs expired is indistinguishable. A
 * re-registration submit without a valid token gets the SAME generic
 * 409 `DUPLICATE_REGISTRATION` as any other taken email (enforced in
 * `registerStudent`, not here).
 */
import { randomBytes, randomUUID } from "node:crypto";
import {
  evaluateOtpAttempt,
  generateOtpCode,
  OTP_CODE_TTL_MINUTES,
  OTP_COOLDOWN_SECONDS,
  OTP_MAX_ATTEMPTS,
  OTP_MAX_CODES_PER_EMAIL_PER_HOUR,
  OTP_MAX_REQUESTS_PER_IP_PER_HOUR,
  type OtpRow,
} from "../auth/password-reset.server.ts";
import { hashOtpCode, incrementOtpAttemptAtomic } from "../otp.server.ts";
import {
  hashReregistrationToken,
  withTransaction,
  type DbPort,
} from "./register.server.ts";

export type { DbPort } from "./register.server.ts";
/** Re-exported so tests + wrappers share one source of truth for the limits. */
export {
  OTP_CODE_TTL_MINUTES,
  OTP_MAX_ATTEMPTS,
  OTP_COOLDOWN_SECONDS,
  OTP_MAX_CODES_PER_EMAIL_PER_HOUR,
  OTP_MAX_REQUESTS_PER_IP_PER_HOUR,
} from "../auth/password-reset.server.ts";

export const EMAIL_NOT_CONFIGURED = "EMAIL_NOT_CONFIGURED";
export const EMAIL_SEND_FAILED = "EMAIL_SEND_FAILED";
export const OTP_INVALID_OR_EXPIRED = "OTP_INVALID_OR_EXPIRED";
export const OTP_ATTEMPTS_EXCEEDED = "OTP_ATTEMPTS_EXCEEDED";

/** The `otp_codes.purpose` value for this flow (migration 0021). */
export const REREGISTRATION_OTP_PURPOSE = "reregistration";
/** Re-registration TOKEN lifetime: 30 minutes from issue. */
export const REREGISTRATION_TOKEN_TTL_MINUTES = 30;

/**
 * SEC-29 generic message: the ONLY thing the request step ever tells an
 * anonymous caller — never whether the email is rejected, registered at
 * all, or in any other state.
 */
export const REREGISTRATION_GENERIC_MESSAGE =
  "If this email has a rejected application, a code was sent.";

export class ReregistrationOtpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "ReregistrationOtpError";
    this.code = code;
    this.status = status;
  }
}

// ── Rate limits (in-process; same caveat as password-reset) ─────────────────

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
    throw new ReregistrationOtpError(
      "OTP_COOLDOWN",
      429,
      "A verification code was just sent — please wait a minute before requesting another",
    );
  }
  if (ip) {
    const windowStart = nowMs - 60 * 60 * 1000;
    const hits = (ipRequests.get(ip) ?? []).filter((t) => t > windowStart);
    if (hits.length >= OTP_MAX_REQUESTS_PER_IP_PER_HOUR) {
      throw new ReregistrationOtpError(
        "OTP_RATE_LIMITED",
        429,
        "Too many verification requests from this address — please try again later",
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

/** Mint a re-registration token: 32 random bytes, base64url (43 chars). */
export function generateReregistrationToken(): string {
  return randomBytes(32).toString("base64url");
}

// ── Request ─────────────────────────────────────────────────────────────────

export type RequestReregistrationOtpResult = { message: string };

/**
 * Request a re-registration verification code.
 *
 * Always returns the generic 200 message whether the email is rejected
 * or not — EXCEPT when no email provider is configured, which is an
 * honest 503 `EMAIL_NOT_CONFIGURED` (never fake "sent"). A code is
 * created + sent ONLY when the account exists AND its profile is
 * 'rejected' AND its latest verification request is 'rejected'
 * (both must hold — same rule `registerStudent` enforces for the
 * re-registration itself). Every other case — unknown email, pending /
 * approved / active / suspended account, profile-rejected but latest
 * request not rejected — gets the generic message with no row and no
 * email, so an anonymous prober cannot learn anything about the email.
 */
export async function requestReregistrationOtp(
  rawEmail: string,
  opts: {
    ip?: string;
    email?: EmailAdapter | null;
    db?: DbPort;
    /** Injectable transaction runner (tests). Defaults to `withTransaction`. */
    tx?: (fn: (db: DbPort) => Promise<void>) => Promise<void>;
  } = {},
): Promise<RequestReregistrationOtpResult> {
  const email = rawEmail.trim().toLowerCase();
  const nowMs = Date.now();
  // Provider check BEFORE the rate limits (same order as password-reset):
  // a request that then fails with 503 EMAIL_NOT_CONFIGURED must not
  // burn the caller's cooldown.
  const emailPort = opts.email !== undefined ? opts.email : await loadEmail();
  if (!emailPort) {
    throw new ReregistrationOtpError(
      EMAIL_NOT_CONFIGURED,
      503,
      "Email delivery is not configured yet, so a verification code cannot be sent",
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
      where identifier = $1 and purpose = 'reregistration'
        and created_at > now() - interval '1 hour'`,
    [email],
  );
  if (
    Number((sentLastHour[0] as Record<string, unknown> | undefined)?.n ?? 0) >=
    OTP_MAX_CODES_PER_EMAIL_PER_HOUR
  ) {
    throw new ReregistrationOtpError(
      "OTP_RATE_LIMITED",
      429,
      "Too many verification codes for this email — please try again later",
    );
  }

  // Rejected-state check (both halves, same rule as registerStudent):
  // profile 'rejected' AND latest request 'rejected'. Anything else is
  // the generic message — no code, no email, no oracle.
  const users = await db.query(
    `select u.id as id from "user" u
      join student_profiles sp on sp.user_id = u.id and sp.status = 'rejected'
      where lower(u.email) = $1 limit 1`,
    [email],
  );
  if (users.length === 0) {
    return { message: REREGISTRATION_GENERIC_MESSAGE };
  }
  const userId = String((users[0] as Record<string, unknown>).id);
  const requests = await db.query(
    `select status from verification_requests
      where user_id = $1 order by submitted_at desc limit 1`,
    [userId],
  );
  const latestStatus =
    requests.length > 0 ? String((requests[0] as Record<string, unknown>).status) : null;
  if (latestStatus !== "rejected") {
    return { message: REREGISTRATION_GENERIC_MESSAGE };
  }

  const code = generateOtpCode();
  const hashed = await hashOtpCode(code);
  const otpId = randomUUID();
  const expiresAt = new Date(nowMs + OTP_CODE_TTL_MINUTES * 60 * 1000).toISOString();
  const runTx = opts.tx ?? withTransaction;
  await runTx(async (tx) => {
    await tx.query(
      `update otp_codes set consumed_at = now()
        where identifier = $1 and purpose = 'reregistration' and consumed_at is null`,
      [email],
    );
    await tx.query(
      `insert into otp_codes
         (id, user_id, identifier, channel, purpose, code_hash, code_salt,
          expires_at, attempts, max_attempts, consumed_at, created_at)
       values ($1, $2, $3, 'email', 'reregistration', $4, $5, $6, 0, $7, null, now())`,
      [otpId, userId, email, hashed.codeHash, hashed.codeSalt, expiresAt, OTP_MAX_ATTEMPTS],
    );
  });
  // The code is sent only here, after the row is committed. Never log it.
  try {
    await emailPort.send({
      to: email,
      subject: "Your UniConnect re-registration code",
      text:
        `Your UniConnect re-registration code is ${code}. ` +
        `It expires in ${OTP_CODE_TTL_MINUTES} minutes. ` +
        `Enter it on the registration page to verify this email address ` +
        `and submit a new application. ` +
        `If you did not request this, ignore this email.`,
    });
  } catch {
    // The code was never delivered: invalidate the just-created row so a
    // live, never-delivered code cannot be guessed later, and report the
    // failure honestly as 503 EMAIL_SEND_FAILED instead of a raw 500.
    // The invalidation is best-effort — if it fails, the 503 below is
    // still the correct response (the row expires in 10 min).
    try {
      await db.query(
        `update otp_codes set consumed_at = now() where id = $1 and consumed_at is null`,
        [otpId],
      );
    } catch {
      // Best-effort only; never mask the send failure.
    }
    throw new ReregistrationOtpError(
      EMAIL_SEND_FAILED,
      503,
      "The verification code could not be sent. Please try again.",
    );
  }
  return { message: REREGISTRATION_GENERIC_MESSAGE };
}

// ── Verify ──────────────────────────────────────────────────────────────────

export type VerifyReregistrationOtpResult = {
  ok: true;
  /**
   * Plaintext re-registration TOKEN (once) — the caller must hand it to
   * the re-registration submit and never store or log it. Only its
   * SHA-256 hash is persisted. Valid 30 minutes, single-use.
   */
  token: string;
};

/**
 * Verify a re-registration code and issue the re-registration token.
 *
 * - No / expired code, or a wrong code: same 400 `OTP_INVALID_OR_EXPIRED`.
 *   A wrong code increments `attempts` by 1 (atomic — the increment
 *   commits immediately, outside the minting transaction, so it is never
 *   lost to a rollback; same pattern as activation OTP).
 * - Attempts exhausted: 403 `OTP_ATTEMPTS_EXCEEDED`, and the code is
 *   invalidated.
 * - On match, in ONE transaction: the code is consumed (a concurrent
 *   second verify with the same code loses the atomic consume and gets
 *   the generic 400), all sibling re-registration OTPs for the email are
 *   invalidated, the account is re-checked to still be rejected
 *   (profile 'rejected' AND latest request 'rejected' — a re-registration
 *   since the code was issued must not mint a second token), any live
 *   re-registration token for the user is consumed, and a fresh token
 *   (30-min expiry, hash only at rest) is inserted. The plaintext token
 *   is returned once.
 */
export async function verifyReregistrationOtp(
  rawEmail: string,
  code: string,
  opts: {
    db?: DbPort;
    tx?: (fn: (db: DbPort) => Promise<VerifyReregistrationOtpResult>) => Promise<VerifyReregistrationOtpResult>;
  } = {},
): Promise<VerifyReregistrationOtpResult> {
  const email = rawEmail.trim().toLowerCase();
  const db =
    opts.db ??
    (await (async (): Promise<DbPort> => {
      const { getSql } = await import("../db.ts");
      const sql = await getSql();
      return { query: async (text, params = []) => sql.query(text, params) };
    })());
  // Read + evaluate + count the attempt on the PLAIN connection, NOT
  // inside the minting transaction. The mismatch/exhausted paths throw,
  // and `withTransaction` rolls a transaction back on throw — so an
  // increment done inside the transaction would be silently lost and
  // the code could never be exhausted (same reason as activation OTP).
  const rows = await db.query(
    `select id, code_hash, code_salt, expires_at, attempts, max_attempts,
            consumed_at, user_id
       from otp_codes
      where identifier = $1 and purpose = 'reregistration'
      order by created_at desc limit 1`,
    [email],
  );
  const row = (rows[0] as unknown as (OtpRow & { user_id?: unknown }) | undefined) ?? null;
  const outcome = await evaluateOtpAttempt(row, code);
  if (outcome === "invalid_or_expired") {
    throw new ReregistrationOtpError(
      OTP_INVALID_OR_EXPIRED,
      400,
      "The verification code is invalid or has expired",
    );
  }
  if (outcome === "exhausted") {
    if (row) {
      await db.query(
        `update otp_codes set consumed_at = now() where id = $1 and consumed_at is null`,
        [row.id],
      );
    }
    throw new ReregistrationOtpError(
      OTP_ATTEMPTS_EXCEEDED,
      403,
      "Too many incorrect attempts — request a new verification code",
    );
  }
  if (outcome === "mismatch") {
    if (row) {
      // Atomic increment — same TOCTOU guard as password-reset (S-16):
      // `null` means a concurrent guess exhausted the code first.
      const incremented = await incrementOtpAttemptAtomic(db, row.id);
      if (incremented === null) {
        await db.query(
          `update otp_codes set consumed_at = now() where id = $1 and consumed_at is null`,
          [row.id],
        );
        throw new ReregistrationOtpError(
          OTP_ATTEMPTS_EXCEEDED,
          403,
          "Too many incorrect attempts — request a new verification code",
        );
      }
    }
    throw new ReregistrationOtpError(
      OTP_INVALID_OR_EXPIRED,
      400,
      "The verification code is invalid or has expired",
    );
  }
  // Match — proof. Mint the token in ONE transaction: consume the code
  // (guarded — a concurrent verify loses here), re-check the account is
  // still rejected, consume any live token for the user, insert the new
  // hashed token. A 23505 on the one-live-token index (a concurrent
  // verify won the race after the consume) maps to the generic 400.
  const userId = String(row!.user_id ?? "");
  if (!userId) {
    throw new ReregistrationOtpError(
      OTP_INVALID_OR_EXPIRED,
      400,
      "The verification code is invalid or has expired",
    );
  }
  const token = generateReregistrationToken();
  const tokenHash = hashReregistrationToken(token);
  const tokenExpiresAt = new Date(
    Date.now() + REREGISTRATION_TOKEN_TTL_MINUTES * 60 * 1000,
  ).toISOString();
  const run = opts.tx ?? withTransaction;
  try {
    return await run(async (tx) => {
      const consumed = await tx.query(
        `update otp_codes set consumed_at = now()
          where id = $1 and consumed_at is null returning id`,
        [row!.id],
      );
      if (consumed.length === 0) {
        // A concurrent verify consumed this code first.
        throw new ReregistrationOtpError(
          OTP_INVALID_OR_EXPIRED,
          400,
          "The verification code is invalid or has expired",
        );
      }
      await tx.query(
        `update otp_codes set consumed_at = now()
          where identifier = $1 and purpose = 'reregistration' and consumed_at is null`,
        [email],
      );
      // Still rejected? A re-registration since the code was issued
      // must not mint a second token for an already re-opened account.
      const profileRows = await tx.query(
        `select status from student_profiles where user_id = $1 limit 1`,
        [userId],
      );
      const requestRows = await tx.query(
        `select status from verification_requests
          where user_id = $1 order by submitted_at desc limit 1`,
        [userId],
      );
      const profileStatus =
        profileRows[0] ? String((profileRows[0] as Record<string, unknown>).status) : null;
      const latestStatus =
        requestRows[0] ? String((requestRows[0] as Record<string, unknown>).status) : null;
      if (profileStatus !== "rejected" || latestStatus !== "rejected") {
        throw new ReregistrationOtpError(
          OTP_INVALID_OR_EXPIRED,
          400,
          "The verification code is invalid or has expired",
        );
      }
      await tx.query(
        `update reregistration_tokens set consumed_at = now()
          where user_id = $1 and consumed_at is null`,
        [userId],
      );
      await tx.query(
        `insert into reregistration_tokens (token_hash, user_id, identifier, expires_at)
         values ($1, $2, $3, $4)`,
        [tokenHash, userId, email, tokenExpiresAt],
      );
      return { ok: true as const, token };
    });
  } catch (err) {
    if (
      err instanceof ReregistrationOtpError &&
      err.code === OTP_INVALID_OR_EXPIRED
    ) {
      throw err;
    }
    // Race backstop: a concurrent verify minted a token first and this
    // insert collided on the one-live-token index. The caller cannot
    // tell a race from an invalid code — same generic 400.
    if (err instanceof Error && /duplicate key|unique/i.test(err.message)) {
      throw new ReregistrationOtpError(
        OTP_INVALID_OR_EXPIRED,
        400,
        "The verification code is invalid or has expired",
      );
    }
    throw err;
  }
}
