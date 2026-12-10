/**
 * Faculty re-registration after rejection (Phase 2F: A13).
 *
 * Mirrors the student OTP-gated re-registration (migration 0021,
 * `./reregistration-otp.server.ts`) without copying it blindly — the
 * flows genuinely differ in exactly two places (eligibility state and
 * the submit), and share everything else:
 *
 * - OTP gate: a 6-digit code, 10-min TTL, 5 attempts, scrypt hash via
 *   the shared `../otp.server` helpers, atomic attempt counting,
 *   consume-on-success + sibling invalidation, 60 s/email resend
 *   cooldown + 5/email/hr (DB-backed) + 20/IP/hr (in-process).
 * - Token: 32 random bytes, base64url (43 chars); only its SHA-256
 *   hash is stored (`reregistration_tokens`, migration 0021); 30-min
 *   expiry; single-use; consumed atomically in the submit
 *   transaction, so a failed submit does not burn it.
 * - NO NEW MIGRATION: the OTP reuses purpose `'reregistration'`
 *   (already admitted by the 0021 `otp_codes_purpose_check`) and the
 *   token reuses the generic `reregistration_tokens` table (its
 *   columns are role-agnostic: token_hash, user_id, identifier,
 *   expires_at). The purpose is shared with the student flow — the
 *   cross-talk is bounded: a code proves inbox ownership for one
 *   email only, and each verify re-checks ITS OWN profile state
 *   (faculty REJECTED vs student rejected) before minting a token,
 *   so a faculty-issued code can never mint a student token unless
 *   the same user ALSO holds a rejected student profile, in which
 *   case the caller could have requested a student code for the same
 *   inbox anyway. No privilege is gained by crossing the flows.
 *
 * ELIGIBILITY (the trigger, §6.5 of the Phase 1 final update): the
 * email belongs to a user whose faculty profiles are ALL `REJECTED`
 * (at least one exists — a second rejection after a re-registration
 * follows the same path again), who has NO student profile and NO
 * admin role. Every other duplicate — active / pending / suspended
 * faculty, any student, any admin, unknown email — gets the SAME
 * generic 409 as any other taken email, and the OTP request gets the
 * SAME generic 200 message, so the caller cannot learn which case
 * applied (SEC-29, same as the student flow).
 *
 * WHAT IS CREATED: the SAME `"user"` row is reused (its `email`
 * UNIQUE is what reserves the address). A NEW `fac_faculty_profiles`
 * row is created in `PENDING` (the old REJECTED row is preserved
 * untouched, with its full `fac_approval_history` — the audit trail
 * of the rejection stays queryable), plus a new history row
 * (`NULL → PENDING, 'Re-registered'`). The credential password is
 * replaced with the newly submitted one (silently reusing the old,
 * possibly forgotten password would be a UX and security trap).
 * Sessions are revoked; live `activation` OTPs for the user/email
 * are consumed (a stale activation code must never activate the NEW
 * application). An audit row `FACULTY_REREGISTERED` records the
 * previous profile id. The new application goes through the normal
 * approval flow (incl. the A3 host upsert on approve).
 *
 * WHAT DOES NOT CARRY OVER: no host `faculty_profiles` row (a
 * rejected applicant never had one), no assignments (assignment
 * requires APPROVED), no activation state (`emailVerified` is reset
 * to false — a fresh approval sends a fresh 7-day link + OTP
 * exactly as for a first-time applicant).
 *
 * ── STOP — SCHEMA BLOCKER FOR THE SUBMIT (Phase 2F, 2026-12-08) ──
 * The submit half of this flow is NOT implemented in this stage,
 * deliberately: `fac_faculty_profiles.user_id` carries a UNIQUE
 * constraint (`fac_faculty_profiles_user_id_key`, migration 0015),
 * verified empirically against PGLite with all migrations applied
 * (a second row for the same user is refused with 23505). The
 * A13-specified submit — a NEW PENDING row on the SAME user row
 * with the old REJECTED row preserved — is therefore impossible
 * against the current schema. No migration was improvised (per the
 * Phase 2F brief). What is needed, for owner authorization, is a
 * migration that drops that UNIQUE and replaces it with a partial
 * unique index admitting at most one LIVE application per user,
 * e.g. `create unique index … on fac_faculty_profiles (user_id)
 * where approval_status in ('PENDING','APPROVED','SUSPENDED')`
 * (REJECTED rows accumulate as history), plus a live-row rule for
 * the read paths that assume one row per user (`getMyProfile`,
 * `registerFaculty`'s duplicate check). Until that migration is
 * authorized and applied, the OTP gate below is complete and
 * tested, but no new faculty application can be submitted — the
 * Faculty tab keeps its current duplicate-409 behaviour, and the
 * rejection email (no link, by owner-specified contract) is
 * unchanged. The submit design is recorded in the Phase 2F report
 * (`hidden_files/phase2f-*.md`); do not wire a submit path until
 * the migration lands.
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
import { generateReregistrationToken } from "../registration/reregistration-otp.server.ts";
import {
  hashReregistrationToken,
  withTransaction,
  type DbPort,
} from "../registration/register.server.ts";

export type { DbPort } from "../registration/register.server.ts";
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
export const REREGISTRATION_TOKEN_TTL_MINUTES = 30;

/**
 * SEC-29 generic message: the ONLY thing the request step ever tells
 * an anonymous caller — never whether the email is rejected, registered
 * at all, or in any other state. Same wording as the student flow
 * (a rejected application of either role).
 */
export const FACULTY_REREGISTRATION_GENERIC_MESSAGE =
  "If this email has a rejected application, a code was sent.";

export class FacultyReregistrationError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "FacultyReregistrationError";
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
    throw new FacultyReregistrationError(
      "OTP_COOLDOWN",
      429,
      "A verification code was just sent — please wait a minute before requesting another",
    );
  }
  if (ip) {
    const windowStart = nowMs - 60 * 60 * 1000;
    const hits = (ipRequests.get(ip) ?? []).filter((t) => t > windowStart);
    if (hits.length >= OTP_MAX_REQUESTS_PER_IP_PER_HOUR) {
      throw new FacultyReregistrationError(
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
 * `getEmail()` THROWS when unconfigured — that is caught here and
 * reported as `null`, so callers fail closed with 503
 * `EMAIL_NOT_CONFIGURED` instead of pretending the code was sent.
 */
export async function loadEmail(): Promise<import("../email.server.ts").EmailAdapter | null> {
  try {
    return getEmail();
  } catch {
    return null;
  }
}

/**
 * Faculty re-registration eligibility, on ANY connection (plain or
 * transactional). True only when the user holds at least one faculty
 * profile, EVERY faculty profile is REJECTED, and the user has no
 * student profile and no admin role. A second rejection after a
 * re-registration still qualifies (all rows REJECTED); a PENDING /
 * APPROVED / SUSPENDED row anywhere disqualifies.
 */
export async function isFacultyReRegistrationEligible(
  db: DbPort,
  userId: string,
): Promise<boolean> {
  const profiles = await db.query(
    `select approval_status from fac_faculty_profiles where user_id = $1`,
    [userId],
  );
  if (profiles.length === 0) return false;
  for (const p of profiles) {
    if (String((p as Record<string, unknown>).approval_status) !== "REJECTED") return false;
  }
  const students = await db.query(
    `select user_id from student_profiles where user_id = $1 limit 1`,
    [userId],
  );
  if (students.length > 0) return false;
  const admins = await db.query(
    `select user_id from admin_roles where user_id = $1 limit 1`,
    [userId],
  );
  if (admins.length > 0) return false;
  return true;
}

// ── Request ─────────────────────────────────────────────────────────────────

export type RequestFacultyReregistrationOtpResult = { message: string };

/**
 * Request a faculty re-registration verification code.
 *
 * Always returns the generic 200 message whether the email is
 * rejected-faculty or not — EXCEPT when no email provider is
 * configured, which is an honest 503 `EMAIL_NOT_CONFIGURED` (never
 * fake "sent"). A code is created + sent ONLY when the account is
 * eligible (see `isFacultyReRegistrationEligible`). Every other
 * case — unknown email, pending / approved / active / suspended
 * faculty, any student, any admin — gets the generic message with no
 * row and no email, so an anonymous prober cannot learn anything
 * about the email.
 */
export async function requestFacultyReregistrationOtp(
  rawEmail: string,
  opts: {
    ip?: string;
    email?: EmailAdapter | null;
    db?: DbPort;
    /** Injectable transaction runner (tests). Defaults to `withTransaction`. */
    tx?: (fn: (db: DbPort) => Promise<void>) => Promise<void>;
  } = {},
): Promise<RequestFacultyReregistrationOtpResult> {
  const email = rawEmail.trim().toLowerCase();
  const nowMs = Date.now();
  // Provider check BEFORE the rate limits (same order as the student
  // flow): a request that then fails with 503 EMAIL_NOT_CONFIGURED
  // must not burn the caller's cooldown.
  const emailPort = opts.email !== undefined ? opts.email : await loadEmail();
  if (!emailPort) {
    throw new FacultyReregistrationError(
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

  // DB-backed hourly cap (survives restarts, unlike the in-process
  // maps). Shared with the student flow — the purpose is shared, and
  // the cap is per email, not per role.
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
    throw new FacultyReregistrationError(
      "OTP_RATE_LIMITED",
      429,
      "Too many verification codes for this email — please try again later",
    );
  }

  // Eligibility (faculty REJECTED, no student profile, no admin role).
  // Anything else is the generic message — no code, no email, no oracle.
  const users = await db.query(
    `select id from "user" where lower(email) = $1 limit 1`,
    [email],
  );
  if (users.length === 0) {
    return { message: FACULTY_REREGISTRATION_GENERIC_MESSAGE };
  }
  const userId = String((users[0] as Record<string, unknown>).id);
  if (!(await isFacultyReRegistrationEligible(db, userId))) {
    return { message: FACULTY_REREGISTRATION_GENERIC_MESSAGE };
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
    // The code was never delivered: invalidate the just-created row so
    // a live, never-delivered code cannot be guessed later, and report
    // the failure honestly as 503 EMAIL_SEND_FAILED instead of a raw 500.
    try {
      await db.query(
        `update otp_codes set consumed_at = now() where id = $1 and consumed_at is null`,
        [otpId],
      );
    } catch {
      // Best-effort only; never mask the send failure.
    }
    throw new FacultyReregistrationError(
      EMAIL_SEND_FAILED,
      503,
      "The verification code could not be sent. Please try again.",
    );
  }
  return { message: FACULTY_REREGISTRATION_GENERIC_MESSAGE };
}

// ── Verify ──────────────────────────────────────────────────────────────────

export type VerifyFacultyReregistrationOtpResult = {
  ok: true;
  /**
   * Plaintext re-registration TOKEN (once) — the caller must hand it
   * to the re-registration submit and never store or log it. Only its
   * SHA-256 hash is persisted. Valid 30 minutes, single-use.
   */
  token: string;
};

/**
 * Verify a faculty re-registration code and issue the token.
 *
 * Same mechanics as the student verify: no / expired code, or a wrong
 * code → same 400 `OTP_INVALID_OR_EXPIRED`; attempts exhausted → 403
 * `OTP_ATTEMPTS_EXCEEDED`; on match, in ONE transaction the code is
 * consumed, siblings invalidated, eligibility re-checked (a
 * re-registration since the code was issued must not mint a second
 * token), any live token for the user consumed, and a fresh hashed
 * token inserted. The token is minted into the same
 * `reregistration_tokens` table the student flow uses; the faculty
 * submit that will consume it is STOPPED on a schema blocker (see
 * the header) — until the migration lands, the token has no
 * consumer and the verify step is the end of the line.
 */
export async function verifyFacultyReregistrationOtp(
  rawEmail: string,
  code: string,
  opts: {
    db?: DbPort;
    tx?: (fn: (db: DbPort) => Promise<VerifyFacultyReregistrationOtpResult>) => Promise<VerifyFacultyReregistrationOtpResult>;
  } = {},
): Promise<VerifyFacultyReregistrationOtpResult> {
  const email = rawEmail.trim().toLowerCase();
  const db =
    opts.db ??
    (await (async (): Promise<DbPort> => {
      const { getSql } = await import("../db.ts");
      const sql = await getSql();
      return { query: async (text, params = []) => sql.query(text, params) };
    })());
  // Read + evaluate + count the attempt on the PLAIN connection, NOT
  // inside the minting transaction (same reason as the student flow:
  // the increment must commit immediately, or a thrown 400 would roll
  // it back and the code could never be exhausted).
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
    throw new FacultyReregistrationError(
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
    throw new FacultyReregistrationError(
      OTP_ATTEMPTS_EXCEEDED,
      403,
      "Too many incorrect attempts — request a new verification code",
    );
  }
  if (outcome === "mismatch") {
    if (row) {
      const incremented = await incrementOtpAttemptAtomic(db, row.id);
      if (incremented === null) {
        await db.query(
          `update otp_codes set consumed_at = now() where id = $1 and consumed_at is null`,
          [row.id],
        );
        throw new FacultyReregistrationError(
          OTP_ATTEMPTS_EXCEEDED,
          403,
          "Too many incorrect attempts — request a new verification code",
        );
      }
    }
    throw new FacultyReregistrationError(
      OTP_INVALID_OR_EXPIRED,
      400,
      "The verification code is invalid or has expired",
    );
  }
  // Match — proof. Mint the token in ONE transaction: consume the code
  // (guarded — a concurrent verify loses here), re-check eligibility,
  // consume any live token for the user, insert the new hashed token.
  // A 23505 on the one-live-token index maps to the generic 400.
  const userId = String(row!.user_id ?? "");
  if (!userId) {
    throw new FacultyReregistrationError(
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
        throw new FacultyReregistrationError(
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
      // Still eligible? A re-registration since the code was issued
      // must not mint a second token for an already re-opened account.
      if (!(await isFacultyReRegistrationEligible(tx, userId))) {
        throw new FacultyReregistrationError(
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
      err instanceof FacultyReregistrationError &&
      err.code === OTP_INVALID_OR_EXPIRED
    ) {
      throw err;
    }
    // Race backstop: a concurrent verify minted a token first and this
    // insert collided on the one-live-token index. The caller cannot
    // tell a race from an invalid code — same generic 400.
    if (err instanceof Error && /duplicate key|unique/i.test(err.message)) {
      throw new FacultyReregistrationError(
        OTP_INVALID_OR_EXPIRED,
        400,
        "The verification code is invalid or has expired",
      );
    }
    throw err;
  }
}

