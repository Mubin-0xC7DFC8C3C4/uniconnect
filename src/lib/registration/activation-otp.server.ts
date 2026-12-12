/**
 * Activation email-OTP flow (server-only) — OTP-on-approval.
 *
 * RESTORED 2026-11-30 (owner brief): the student `verifyActivationOtp`
 * / `resendActivationOtp` functions in this file were restored,
 * superseding the 2026-11-30 12:11 owner correction that deleted them
 * (leaving only the generic `issueActivationOtp` for faculty).
 *
 * Registration-workflow redesign (owner brief 2026-11-29): the OTP is
 * issued ONLY after an admin approves the application and the student
 * opens the activation link (which creates a 60-minute activation
 * session — see `./activation.server.ts`). There is NO OTP at
 * registration. The OTP page's credential is the SESSION token, not the
 * link token and not a signed-in session (the student cannot sign in
 * until the account is active).
 *
 * Mirrors the (deleted) signup-OTP flow and reuses its exact patterns:
 * - 6-digit code (`generateOtpCode`), 10-min TTL, 5 attempts, scrypt hash
 *   via the shared `../otp.server` helpers (`hashOtpCode` /
 *   `evaluateOtpAttempt`), atomic attempt counting
 *   (`incrementOtpAttemptAtomic`), `timingSafeEqual` comparison,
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
 *   versa.
 *
 * ANTI-ENUMERATION: `verifyActivationOtp` returns the SAME 400
 * `OTP_INVALID_OR_EXPIRED` for a wrong code and an expired/missing code.
 * Activation (`"emailVerified" = true` + profile `active` + request
 * `active` + `activated_at`) happens ONLY on proof (a correct code),
 * in ONE transaction — never otherwise. That same transaction also
 * re-links preserved academic records from a prior self-deleted
 * account with the same email + student ID (Part F — see
 * `./self-deletion-relink.server.ts`; a no-op for everyone else)
 * and auto-links pending result records uploaded before the
 * student registered (see `../results/auto-link.server.ts`).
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
import { relinkPreservedRecordsAfterSelfDeletion } from "./self-deletion-relink.server.ts";
import { linkPendingResultsForStudent } from "../results/auto-link.server.ts";
import {
  ACTIVATION_SESSION_INVALID,
  ActivationError,
  consumeActivationSession,
  hashActivationSessionToken,
  resolveActivationSession,
} from "./activation.server.ts";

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

export type ResendActivationOtpResult = {
  ok: true;
  /** True when the account is already active — no code was sent. */
  alreadyVerified: boolean;
};

/**
 * Resend an activation code for an activation SESSION token. When the
 * account is already active there is nothing to send: returns
 * `alreadyVerified: true` without creating a row or sending mail.
 * Otherwise issues a fresh code (same cooldown / hourly cap / IP limit
 * as `issueActivationOtp`). The session must be live and the request
 * must be `pending_email_verification` — otherwise the generic 404.
 */
export async function resendActivationOtp(
  sessionToken: string,
  opts: {
    ip?: string;
    email?: EmailAdapter | null;
    db?: DbPort;
    tx?: (fn: (db: DbPort) => Promise<void>) => Promise<void>;
  } = {},
): Promise<ResendActivationOtpResult> {
  const db =
    opts.db ??
    (await (async (): Promise<DbPort> => {
      const { getSql } = await import("../db.ts");
      const sql = await getSql();
      return { query: async (text, params = []) => sql.query(text, params) };
    })());
  let resolved;
  try {
    resolved = await resolveActivationSession(sessionToken, { db });
  } catch (err) {
    if (err instanceof ActivationError && err.code === ACTIVATION_SESSION_INVALID) {
      throw new ActivationOtpError(
        VERIFICATION_NOT_FOUND,
        404,
        "This activation session is invalid or has expired.",
      );
    }
    throw err;
  }
  // Already active (email verified) -> nothing to send. The profile
  // being 'active' is the source of truth; emailVerified is checked on
  // the user row as well (both are set together on activation).
  const userRows = await db.query(
    `select u."emailVerified" as email_verified, sp.status as profile_status
       from "user" u left join student_profiles sp on sp.user_id = u.id
      where u.id = $1 limit 1`,
    [resolved.userId],
  );
  const userRow = userRows[0] as Record<string, unknown> | undefined;
  if (
    userRow?.email_verified === true ||
    String(userRow?.profile_status ?? "") === "active"
  ) {
    return { ok: true, alreadyVerified: true };
  }
  await issueActivationOtp(
    { userId: resolved.userId, email: resolved.email },
    { ip: opts.ip, email: opts.email, db, tx: opts.tx },
  );
  return { ok: true, alreadyVerified: false };
}

// ── Verify ──────────────────────────────────────────────────────────────────

export type VerifyActivationOtpResult = { ok: true };

/**
 * Verify an activation code (by SESSION token) and activate the account.
 *
 * - The session must be live and the request `pending_email_verification`
 *   (resolved first); otherwise the generic 404.
 * - No / expired code, or a wrong code: same 400 `OTP_INVALID_OR_EXPIRED`.
 *   A wrong code increments `attempts` by 1 (atomic).
 * - Attempts exhausted: 403 `OTP_ATTEMPTS_EXCEEDED`, and the code is
 *   invalidated.
 * - On match, in ONE transaction: the code is consumed, all sibling
 *   activation OTPs for the user are invalidated, `"emailVerified"` is
 *   set to true, `student_profiles.status` becomes `active` (guarded —
 *   must currently be `pending_review`) with `activated_at = now()`,
 *   `verification_requests.status` becomes `active` (guarded — must
 *   currently be `pending_email_verification`), the activation session
 *   is consumed, and an audit row is written. A second verify with the
 *   same code is rejected (the code is consumed; the request is no
 *   longer `pending_email_verification`).
 */
export async function verifyActivationOtp(
  input: { sessionToken: string; code: string },
  opts: {
    db?: DbPort;
    tx?: (fn: (db: DbPort) => Promise<VerifyActivationOtpResult>) => Promise<VerifyActivationOtpResult>;
  } = {},
): Promise<VerifyActivationOtpResult> {
  const db =
    opts.db ??
    (await (async (): Promise<DbPort> => {
      const { getSql } = await import("../db.ts");
      const sql = await getSql();
      return { query: async (text, params = []) => sql.query(text, params) };
    })());
  let resolved;
  try {
    resolved = await resolveActivationSession(input.sessionToken, { db });
  } catch (err) {
    if (err instanceof ActivationError && err.code === ACTIVATION_SESSION_INVALID) {
      throw new ActivationOtpError(
        VERIFICATION_NOT_FOUND,
        404,
        "This activation session is invalid or has expired.",
      );
    }
    throw err;
  }
  const userId = resolved.userId;
  const verificationRequestId = resolved.verificationRequestId;
  const sessionHash = hashActivationSessionToken(input.sessionToken);
  // Read + evaluate + count the attempt on the PLAIN connection, NOT
  // inside the activation transaction. The mismatch/exhausted paths
  // throw, and `withTransaction` rolls a transaction back on throw —
  // so an increment done inside the transaction would be silently
  // lost and the code could never be exhausted (unbounded guessing
  // within the 10-minute window). Password-reset does it the same way:
  // the increment commits immediately, then the 400 is thrown.
  const rows = await db.query(
    `select id, code_hash, code_salt, expires_at, attempts, max_attempts,
            consumed_at, user_id
       from otp_codes
      where user_id = $1 and purpose = 'activation'
      order by created_at desc limit 1`,
    [userId],
  );
  const row = (rows[0] as unknown as (OtpRow & { user_id?: unknown }) | undefined) ?? null;
  const outcome = await evaluateOtpAttempt(row, input.code);
  if (outcome === "invalid_or_expired") {
    throw new ActivationOtpError(
      OTP_INVALID_OR_EXPIRED,
      400,
      "The activation code is invalid or has expired",
    );
  }
  if (outcome === "exhausted") {
    if (row) {
      await db.query(
        `update otp_codes set consumed_at = now() where id = $1 and consumed_at is null`,
        [row.id],
      );
    }
    throw new ActivationOtpError(
      OTP_ATTEMPTS_EXCEEDED,
      403,
      "Too many incorrect attempts — request a new activation code",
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
        throw new ActivationOtpError(
          OTP_ATTEMPTS_EXCEEDED,
          403,
          "Too many incorrect attempts — request a new activation code",
        );
      }
    }
    throw new ActivationOtpError(
      OTP_INVALID_OR_EXPIRED,
      400,
      "The activation code is invalid or has expired",
    );
  }
  // Match — proof. Consume the code, invalidate siblings, and ONLY now
  // activate the account (all guarded, all in this one transaction).
  // A concurrent second correct guess loses here: the profile/request
  // guards return 0 rows and the transaction rolls back.
  const run = opts.tx ?? withTransaction;
  return run(async (tx) => {
    await tx.query(
      `update otp_codes set consumed_at = now() where id = $1 and consumed_at is null`,
      [row!.id],
    );
    await tx.query(
      `update otp_codes set consumed_at = now()
        where user_id = $1 and purpose = 'activation' and consumed_at is null`,
      [userId],
    );
    await tx.query(
      `update "user" set "emailVerified" = true, "updatedAt" = now() where id = $1 and "emailVerified" = false`,
      [userId],
    );
    const profile = await tx.query(
      `update student_profiles
          set status = 'active', activated_at = now(), updated_at = now()
        where user_id = $1 and status = 'pending_review' returning user_id`,
      [userId],
    );
    if (profile.length === 0) {
      throw new ActivationOtpError(
        "ACTIVATION_FAILED",
        409,
        "This account could not be activated in its current state.",
      );
    }
    const request = await tx.query(
      `update verification_requests set status = 'active'
        where id = $1 and status = 'pending_email_verification' returning id`,
      [verificationRequestId],
    );
    if (request.length === 0) {
      throw new ActivationOtpError(
        "ACTIVATION_FAILED",
        409,
        "This account could not be activated in its current state.",
      );
    }
    await consumeActivationSession(tx, sessionHash);
    // Part F: both identity proofs are now complete (admin ID
    // review approved this request; the OTP proved email
    // ownership), so preserved records from a prior self-deleted
    // account with the same email + student ID move to this
    // account in this same transaction. A failure here rolls the
    // whole activation back; the OTP stays usable for a retry.
    await relinkPreservedRecordsAfterSelfDeletion(tx, userId);
    // Result auto-link (owner directive 2026-12-12): pending
    // `unknown_student` result records carrying this student's ID
    // (uploaded before they registered) link now that the profile
    // is active — publishing immediately when their upload is
    // already published. Same transaction: a failure rolls the
    // activation back and the OTP stays usable for a retry.
    await linkPendingResultsForStudent(tx, userId);
    const now = new Date().toISOString();
    await tx.query(
      `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       values ($1, 'ACTIVATION_COMPLETED', $1, 'verification_request', $2, $3::jsonb, $4)`,
      [
        userId,
        verificationRequestId,
        JSON.stringify({ verificationRequestId }),
        now,
      ],
    );
    return { ok: true as const };
  });
}
