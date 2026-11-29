/**
 * Registration email-OTP flow (server-only) — G1.
 *
 * There was NO registration email-OTP flow: `register.server.ts` inserts
 * `"emailVerified" = false` and nothing ever set it true, even though the
 * `otp_codes` purpose CHECK already includes `'signup_email'`
 * (`migrations/0002_registration.sql`). This module closes that gap.
 *
 * `issueSignupOtp({ userId, email })` / `verifySignupOtp({ userId, code })`
 * mirror the password-reset flow (`../auth/password-reset.server.ts`) and
 * reuse its exact patterns:
 * - 6-digit code (`generateOtpCode`), 10-min TTL, 5 attempts, scrypt hash
 *   via the shared `../otp.server` helpers (`hashOtpCode` /
 *   `verifyOtpCode` via `evaluateOtpAttempt`), atomic attempt counting
 *   (`incrementOtpAttemptAtomic`), `timingSafeEqual` comparison,
 *   consume-on-success + sibling invalidation.
 * - The code is sent DIRECTLY via the email adapter after the OTP row
 *   commits (not via the outbox) — same as password-reset. On send
 *   failure the just-created row is invalidated and a 503
 *   `EMAIL_SEND_FAILED` is thrown, so a committed-but-unsent code can
 *   never be guessed later.
 * - Abuse controls, same as password-reset: 60 s/email resend cooldown
 *   (in-process) + 5/email/hr (DB-backed count of `otp_codes` rows —
 *   survives restarts) + 20/IP/hr (in-process). The in-process maps
 *   reset on restart and are single-instance only (same caveat as
 *   password-reset's `RATE_LIMIT_NOTE`).
 *
 * ANTI-ENUMERATION: `verifySignupOtp` returns the SAME 400
 * `OTP_INVALID_OR_EXPIRED` for a wrong code and an expired/missing code.
 * Verification sets `"emailVerified" = true` ONLY on proof (a correct
 * code) — never otherwise. Registration calls `issueSignupOtp`
 * best-effort (see `registration.functions.ts`): email down never fails
 * a registration; the applicant stays unverified and can request a code
 * later from the verification page, which then fails honestly with 503.
 *
 * Better Auth `requireEmailVerification` is deliberately NOT flipped:
 * flipping it would lock pending users out of sign-in before they can
 * verify. Enforcement is narrower — see `verify-id.server.ts`:
 * automated activation (`auto_verified`) is blocked while the email is
 * unverified; a human admin decision is never blocked on it.
 */
import { randomUUID } from "node:crypto";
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
import { withTransaction, type DbPort } from "./register.server.ts";
import {
  hashStatusToken,
  isStatusTokenLive,
  type StatusTokenRow,
} from "./verification-status.server.ts";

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
export const VERIFICATION_NOT_FOUND = "VERIFICATION_NOT_FOUND";

/** The `otp_codes.purpose` value for this flow (already in the CHECK). */
export const SIGNUP_OTP_PURPOSE = "signup_email";

export class SignupOtpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "SignupOtpError";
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
    throw new SignupOtpError(
      "OTP_COOLDOWN",
      429,
      "A verification code was just sent — please wait a minute before requesting another",
    );
  }
  if (ip) {
    const windowStart = nowMs - 60 * 60 * 1000;
    const hits = (ipRequests.get(ip) ?? []).filter((t) => t > windowStart);
    if (hits.length >= OTP_MAX_REQUESTS_PER_IP_PER_HOUR) {
      throw new SignupOtpError(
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
 * `getEmail()` THROWS when unconfigured — caught here and reported as
 * `null`, so callers fail closed with 503 `EMAIL_NOT_CONFIGURED` instead
 * of pretending the code was sent.
 */
export async function loadEmail(): Promise<import("../email.server.ts").EmailAdapter | null> {
  try {
    return getEmail();
  } catch {
    return null;
  }
}

// ── Identity resolution ─────────────────────────────────────────────────────

export type SignupOtpUser = {
  userId: string;
  email: string;
  emailVerified: boolean;
};

/**
 * Load a user row for the signup-OTP flow. Throws 404
 * `VERIFICATION_NOT_FOUND` when there is no such user — the same generic
 * code the status-token lookup uses, so a caller cannot tell whether the
 * user exists.
 */
export async function loadUserForSignupOtp(
  userId: string,
  deps: { db?: DbPort } = {},
): Promise<SignupOtpUser> {
  const db =
    deps.db ??
    (await (async (): Promise<DbPort> => {
      const { getSql } = await import("../db.ts");
      const sql = await getSql();
      return { query: async (text, params = []) => sql.query(text, params) };
    })());
  const rows = await db.query(
    `select id, email, "emailVerified" as email_verified from "user" where id = $1 limit 1`,
    [userId],
  );
  const row = rows[0] as Record<string, unknown> | undefined;
  if (!row) {
    throw new SignupOtpError(
      VERIFICATION_NOT_FOUND,
      404,
      "No verification request found for this user",
    );
  }
  return {
    userId: String(row.id),
    email: String(row.email),
    emailVerified: row.email_verified === true,
  };
}

/**
 * Resolve the signup-OTP user from a status token — the SAME token issued
 * at registration (SHA-256 hashed, scoped to one verification request,
 * 7-day expiry; see `./verification-status.server.ts`), exactly like the
 * document-recovery ByToken handlers resolve their target. Unknown /
 * expired / consumed token -> the SAME 404 `VERIFICATION_NOT_FOUND` as an
 * unknown application (no oracle for guessing). The token is NOT
 * consumed by this lookup — verifying an email is not a terminal status
 * delivery.
 */
export async function resolveUserByStatusToken(
  token: string,
  deps: { db?: DbPort } = {},
): Promise<SignupOtpUser> {
  const db =
    deps.db ??
    (await (async (): Promise<DbPort> => {
      const { getSql } = await import("../db.ts");
      const sql = await getSql();
      return { query: async (text, params = []) => sql.query(text, params) };
    })());
  const tokenHash = hashStatusToken(token);
  const tokenRows = (await db.query(
    `select token_hash, verification_request_id, expires_at, consumed_at
       from verification_status_tokens where token_hash = $1 limit 1`,
    [tokenHash],
  )) as unknown as StatusTokenRow[];
  const tokenRow = tokenRows[0] ?? null;
  if (!tokenRow || !isStatusTokenLive(tokenRow)) {
    throw new SignupOtpError(
      VERIFICATION_NOT_FOUND,
      404,
      "No verification request found for this application",
    );
  }
  const requestRows = await db.query(
    `select user_id from verification_requests where id = $1 limit 1`,
    [String(tokenRow.verification_request_id)],
  );
  const requestRow = requestRows[0] as Record<string, unknown> | undefined;
  if (!requestRow) {
    throw new SignupOtpError(
      VERIFICATION_NOT_FOUND,
      404,
      "No verification request found for this application",
    );
  }
  return loadUserForSignupOtp(String(requestRow.user_id), { db });
}

// ── Issue ───────────────────────────────────────────────────────────────────

export type IssueSignupOtpResult = { ok: true };

/**
 * Create one signup OTP row and send the code DIRECTLY (after the row
 * commits — never via the outbox), mirroring `requestReset`.
 *
 * - No email provider -> honest 503 `EMAIL_NOT_CONFIGURED`, before any
 *   rate-limit state is recorded (a failed call must not burn the
 *   caller's cooldown — Wave 1 fix 10 pattern from password-reset).
 * - 60 s/email cooldown + 5/email/hr DB-backed cap + 20/IP/hr.
 * - Any live sibling signup OTP for the email is invalidated first, so
 *   only the newest code can verify.
 * - Send failure -> the just-created row is invalidated (best-effort)
 *   and 503 `EMAIL_SEND_FAILED` is thrown; a committed-but-unsent code
 *   is never left live.
 */
export async function issueSignupOtp(
  input: { userId: string; email: string },
  opts: {
    ip?: string;
    email?: EmailAdapter | null;
    db?: DbPort;
    /** Injectable transaction runner (tests). Defaults to `withTransaction`. */
    tx?: (fn: (db: DbPort) => Promise<void>) => Promise<void>;
  } = {},
): Promise<IssueSignupOtpResult> {
  const email = input.email.trim().toLowerCase();
  const userId = input.userId;
  const nowMs = Date.now();
  // Provider check BEFORE the rate limits: a request that then fails
  // with 503 EMAIL_NOT_CONFIGURED must not burn the caller's cooldown.
  const emailPort = opts.email !== undefined ? opts.email : await loadEmail();
  if (!emailPort) {
    throw new SignupOtpError(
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
      where identifier = $1 and purpose = 'signup_email'
        and created_at > now() - interval '1 hour'`,
    [email],
  );
  if (
    Number((sentLastHour[0] as Record<string, unknown> | undefined)?.n ?? 0) >=
    OTP_MAX_CODES_PER_EMAIL_PER_HOUR
  ) {
    throw new SignupOtpError(
      "OTP_RATE_LIMITED",
      429,
      "Too many verification codes for this email — please try again later",
    );
  }

  const code = generateOtpCode();
  const hashed = await hashOtpCode(code);
  const otpId = randomUUID();
  const expiresAt = new Date(nowMs + OTP_CODE_TTL_MINUTES * 60 * 1000).toISOString();
  const runTx = opts.tx ?? withTransaction;
  await runTx(async (tx) => {
    await tx.query(
      `update otp_codes set consumed_at = now()
        where identifier = $1 and purpose = 'signup_email' and consumed_at is null`,
      [email],
    );
    await tx.query(
      `insert into otp_codes
         (id, user_id, identifier, channel, purpose, code_hash, code_salt,
          expires_at, attempts, max_attempts, consumed_at, created_at)
       values ($1, $2, $3, 'email', 'signup_email', $4, $5, $6, 0, $7, null, now())`,
      [otpId, userId, email, hashed.codeHash, hashed.codeSalt, expiresAt, OTP_MAX_ATTEMPTS],
    );
  });
  // The code is sent only here, after the row is committed. Never log it.
  try {
    await emailPort.send({
      to: email,
      subject: "UniConnect email verification code",
      text:
        `Your UniConnect email verification code is ${code}. ` +
        `It expires in ${OTP_CODE_TTL_MINUTES} minutes. ` +
        `If you did not register, ignore this email.`,
    });
  } catch (err) {
    // Log the underlying provider cause (HTTP status + sanitized
    // provider error) so a failed send is diagnosable from the server
    // logs — previously this catch swallowed the cause entirely, so a
    // live Brevo rejection surfaced only as a bare EMAIL_SEND_FAILED.
    // The adapter's error never contains the OTP code or credentials
    // (see sanitizeProviderErrorDetail in ../email.server.ts), and the
    // code itself is never logged here.
    console.error(
      `[registration] signup OTP send failed for user ${userId}: ${
        err instanceof Error ? err.message : "unknown error"
      }`,
    );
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
    throw new SignupOtpError(
      EMAIL_SEND_FAILED,
      503,
      "The verification code could not be sent. Please try again.",
    );
  }
  return { ok: true };
}

export type ResendSignupOtpResult = {
  ok: true;
  /** True when the email was already verified — no code was sent. */
  alreadyVerified: boolean;
};

/**
 * Resend a signup code for a user id. When the email is already
 * verified there is nothing to send: returns `alreadyVerified: true`
 * without creating a row or sending mail. Otherwise issues a fresh code
 * (same cooldown / hourly cap / IP limit as `issueSignupOtp`).
 */
export async function resendSignupOtp(
  userId: string,
  opts: {
    ip?: string;
    email?: EmailAdapter | null;
    db?: DbPort;
    tx?: (fn: (db: DbPort) => Promise<void>) => Promise<void>;
  } = {},
): Promise<ResendSignupOtpResult> {
  const db =
    opts.db ??
    (await (async (): Promise<DbPort> => {
      const { getSql } = await import("../db.ts");
      const sql = await getSql();
      return { query: async (text, params = []) => sql.query(text, params) };
    })());
  const user = await loadUserForSignupOtp(userId, { db });
  if (user.emailVerified) return { ok: true, alreadyVerified: true };
  await issueSignupOtp(
    { userId: user.userId, email: user.email },
    { ip: opts.ip, email: opts.email, db, tx: opts.tx },
  );
  return { ok: true, alreadyVerified: false };
}

// ── Verify ──────────────────────────────────────────────────────────────────

export type VerifySignupOtpResult = { ok: true };

/**
 * Verify a signup code and mark the email verified.
 *
 * - No / expired code, or a wrong code: same 400 `OTP_INVALID_OR_EXPIRED`.
 *   A wrong code increments `attempts` by 1 (atomic — see
 *   `incrementOtpAttemptAtomic`).
 * - Attempts exhausted: 403 `OTP_ATTEMPTS_EXCEEDED`, and the code is
 *   invalidated.
 * - On match: the code is consumed, all sibling signup OTPs for the user
 *   are invalidated, and `"emailVerified"` is set to true on the user
 *   row — ONLY on proof, never otherwise. The whole verify is one
 *   transaction (the caller-supplied runner, or `withTransaction`).
 */
export async function verifySignupOtp(
  input: { userId: string; code: string },
  opts: {
    db?: (fn: (db: DbPort) => Promise<VerifySignupOtpResult>) => Promise<VerifySignupOtpResult>;
  } = {},
): Promise<VerifySignupOtpResult> {
  const userId = input.userId;
  const run = opts.db ?? withTransaction;
  return run(async (db) => {
    const rows = await db.query(
      `select id, code_hash, code_salt, expires_at, attempts, max_attempts,
              consumed_at, user_id
         from otp_codes
        where user_id = $1 and purpose = 'signup_email'
        order by created_at desc limit 1`,
      [userId],
    );
    const row = (rows[0] as unknown as (OtpRow & { user_id?: unknown }) | undefined) ?? null;
    const outcome = await evaluateOtpAttempt(row, input.code);
    if (outcome === "invalid_or_expired") {
      throw new SignupOtpError(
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
      throw new SignupOtpError(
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
          throw new SignupOtpError(
            OTP_ATTEMPTS_EXCEEDED,
            403,
            "Too many incorrect attempts — request a new verification code",
          );
        }
      }
      throw new SignupOtpError(
        OTP_INVALID_OR_EXPIRED,
        400,
        "The verification code is invalid or has expired",
      );
    }
    // Match — proof. Consume the code, invalidate siblings, and ONLY now
    // mark the email verified.
    await db.query(
      `update otp_codes set consumed_at = now() where id = $1 and consumed_at is null`,
      [row!.id],
    );
    await db.query(
      `update otp_codes set consumed_at = now()
        where user_id = $1 and purpose = 'signup_email' and consumed_at is null`,
      [userId],
    );
    await db.query(
      `update "user" set "emailVerified" = true, "updatedAt" = now() where id = $1`,
      [userId],
    );
    return { ok: true as const };
  });
}
