/**
 * Activation email-OTP issuing (server-only) — shared OTP machinery.
 *
 * STUDENT activation was REMOVED by the owner correction of 2026-11-30:
 * an approved student now logs in directly — there is no student
 * activation link, session, or OTP any more, so the student
 * `verifyActivationOtp` / `resendActivationOtp` functions that used to
 * live in this file are DELETED (they resolved student activation
 * sessions from `./activation.server.ts`, also deleted). What remains
 * is the GENERIC activation-code issuer (`issueActivationOtp`), which
 * the FACULTY activation flow still needs
 * (`src/lib/faculty/activation.server.ts` + `activation.functions.ts`
 * import it; the faculty flow verifies the code itself with its own
 * HMAC session). Do not re-add student activation logic here.
 *
 * `issueActivationOtp` mirrors the (deleted) signup-OTP flow and
 * reuses its exact patterns:
 * - 6-digit code (`generateOtpCode`), 10-min TTL, 5 attempts, scrypt hash
 *   via the shared `../otp.server` helpers (`hashOtpCode`), atomic
 *   attempt counting (`incrementOtpAttemptAtomic` — used by the faculty
 *   verifier, imported there), `timingSafeEqual` comparison,
 *   consume-on-success + sibling invalidation.
 * - The code is sent DIRECTLY via the email adapter after the OTP row
 *   commits (not via the outbox) — same as password-reset. On send
 *   failure the just-created row is invalidated and a 503
 *   `EMAIL_SEND_FAILED` is thrown, so a committed-but-unsent code can
 *   never be guessed later.
 * - Abuse controls, same as password-reset / signup OTP: 60 s/email
 *   resend cooldown (in-process) + 5/email/hr (DB-backed count of
 *   `otp_codes` rows — survives restarts) + 20/IP/hr (in-process). The
 *   in-process maps reset on restart and are single-instance only (same
 *   caveat as password-reset's `RATE_LIMIT_NOTE`).
 * - Purpose `'activation'` (migration 0013) — a distinct purpose so a
 *   signup / password-reset code can never verify an activation and vice
 *   versa. The `otp_codes` purpose value and the `activation` purpose
 *   CHECK value are retained (no destructive migration).
 */
import { randomUUID } from "node:crypto";
import {
  generateOtpCode,
  OTP_CODE_TTL_MINUTES,
  OTP_COOLDOWN_SECONDS,
  OTP_MAX_ATTEMPTS,
  OTP_MAX_CODES_PER_EMAIL_PER_HOUR,
  OTP_MAX_REQUESTS_PER_IP_PER_HOUR,
} from "../auth/password-reset.server.ts";
import { hashOtpCode } from "../otp.server.ts";
import { withTransaction, type DbPort } from "./register.server.ts";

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

/** The `otp_codes.purpose` value for this flow (migration 0013). */
export const ACTIVATION_OTP_PURPOSE = "activation";

export class ActivationOtpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "ActivationOtpError";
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
    throw new ActivationOtpError(
      "OTP_COOLDOWN",
      429,
      "An activation code was just sent — please wait a minute before requesting another",
    );
  }
  if (ip) {
    const windowStart = nowMs - 60 * 60 * 1000;
    const hits = (ipRequests.get(ip) ?? []).filter((t) => t > windowStart);
    if (hits.length >= OTP_MAX_REQUESTS_PER_IP_PER_HOUR) {
      throw new ActivationOtpError(
        "OTP_RATE_LIMITED",
        429,
        "Too many activation requests from this address — please try again later",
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

// ── Issue ───────────────────────────────────────────────────────────────────

export type IssueActivationOtpResult = { ok: true };

/**
 * Create one activation OTP row and send the code DIRECTLY (after the row
 * commits — never via the outbox), mirroring `issueSignupOtp` /
 * `requestReset`.
 *
 * - No email provider -> honest 503 `EMAIL_NOT_CONFIGURED`, before any
 *   rate-limit state is recorded (a failed call must not burn the
 *   caller's cooldown).
 * - 60 s/email cooldown + 5/email/hr DB-backed cap + 20/IP/hr.
 * - Any live sibling activation OTP for the email is invalidated first,
 *   so only the newest code can verify.
 * - Send failure -> the just-created row is invalidated (best-effort)
 *   and 503 `EMAIL_SEND_FAILED` is thrown; a committed-but-unsent code
 *   is never left live.
 */
export async function issueActivationOtp(
  input: { userId: string; email: string },
  opts: {
    ip?: string;
    email?: EmailAdapter | null;
    db?: DbPort;
    /** Injectable transaction runner (tests). Defaults to `withTransaction`. */
    tx?: (fn: (db: DbPort) => Promise<void>) => Promise<void>;
  } = {},
): Promise<IssueActivationOtpResult> {
  const email = input.email.trim().toLowerCase();
  const userId = input.userId;
  const nowMs = Date.now();
  // Provider check BEFORE the rate limits: a request that then fails
  // with 503 EMAIL_NOT_CONFIGURED must not burn the caller's cooldown.
  const emailPort = opts.email !== undefined ? opts.email : await loadEmail();
  if (!emailPort) {
    throw new ActivationOtpError(
      EMAIL_NOT_CONFIGURED,
      503,
      "Email delivery is not configured yet, so an activation code cannot be sent",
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
      where identifier = $1 and purpose = 'activation'
        and created_at > now() - interval '1 hour'`,
    [email],
  );
  if (
    Number((sentLastHour[0] as Record<string, unknown> | undefined)?.n ?? 0) >=
    OTP_MAX_CODES_PER_EMAIL_PER_HOUR
  ) {
    throw new ActivationOtpError(
      "OTP_RATE_LIMITED",
      429,
      "Too many activation codes for this email — please try again later",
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
        where identifier = $1 and purpose = 'activation' and consumed_at is null`,
      [email],
    );
    await tx.query(
      `insert into otp_codes
         (id, user_id, identifier, channel, purpose, code_hash, code_salt,
          expires_at, attempts, max_attempts, consumed_at, created_at)
       values ($1, $2, $3, 'email', 'activation', $4, $5, $6, 0, $7, null, now())`,
      [otpId, userId, email, hashed.codeHash, hashed.codeSalt, expiresAt, OTP_MAX_ATTEMPTS],
    );
  });
  // The code is sent only here, after the row is committed. Never log it.
  try {
    await emailPort.send({
      to: email,
      subject: "Your UniConnect activation code",
      text:
        `Your UniConnect activation code is ${code}. ` +
        `It expires in ${OTP_CODE_TTL_MINUTES} minutes. ` +
        `If you did not request this, ignore this email.`,
    });
  } catch (err) {
    console.error(
      `[activation] activation OTP send failed for user ${userId}: ${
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
    throw new ActivationOtpError(
      EMAIL_SEND_FAILED,
      503,
      "The activation code could not be sent. Please try again.",
    );
  }
  return { ok: true };
}
