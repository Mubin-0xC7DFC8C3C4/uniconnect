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
 * ── SUBMIT (P-10 / 0029, final completion 2026-12-11) ──
 * Migration 0029 landed: the UNIQUE is dropped and the partial
 * unique index `uq_fac_faculty_profiles_live_user` admits at most
 * one LIVE application per user, so the submit below is now
 * possible. `submitFacultyReregistration` consumes the token minted
 * by `verifyFacultyReregistrationOtp` and creates the NEW PENDING
 * row on the SAME user row (old REJECTED row preserved, full
 * `fac_approval_history` kept), records the ledger attempt in the
 * same transaction (P-10 cap: 3 new attempts, consumed at submit),
 * and enforces the cap + the M-18 pending-deletion guard. The
 * previous "SCHEMA BLOCKER" test in
 * `faculty-reregistration.test.ts` was replaced by submit tests when
 * 0029 landed (a named, owner-authorized behaviour change).
 */
import { randomBytes, randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import {
  assignReRegistrationAttempt,
  RE_REGISTRATION_LIMIT_REACHED,
  ReRegistrationError,
} from "../registration/reregistration-ledger.server.ts";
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
  consumeReregistrationToken,
  hashReregistrationToken,
  withTransaction,
  type DbPort,
} from "../registration/register.server.ts";
import { FACULTY_SHORT_FORM_RE } from "./services/linking.ts";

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
/** Generic duplicate (SEC-29): same code/status/message as any other taken email. */
export const FACULTY_DUPLICATE_REGISTRATION = "DUPLICATE_REGISTRATION";
export const FACULTY_DUPLICATE_REGISTRATION_MESSAGE =
  "An account with this email already exists";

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
    `select user_id from admin_roles where user_id = $1 and role = 'platform_admin' limit 1`,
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


// ── Submit ──────────────────────────────────────────────────────────────────

export type SubmitFacultyReregistrationInput = {
  email: string;
  /** Single-use token from `verifyFacultyReregistrationOtp`. */
  token: string;
  fullName: string;
  designation: string;
  department: string;
  phone?: string | null;
  password: string;
  /** Applicant-supplied routine short form (Part 2, migration 0043); null/absent when not supplied. */
  shortForm?: string | null;
};

export type SubmitFacultyReregistrationResult = {
  profileId: string;
  userId: string;
  approvalStatus: "PENDING";
  /** Ledger attempt number (1–3, or higher after an admin grant). */
  attemptNo: number;
  attemptsRemaining: number;
};

const FACULTY_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function duplicate(): FacultyReregistrationError {
  // SEC-29: the submit failure for a non-eligible email, a missing /
  // invalid / expired / wrong-user token, or a concurrent submit is
  // the EXACT generic duplicate — never confirming the email is
  // rejected, never naming the violated constraint.
  return new FacultyReregistrationError(
    FACULTY_DUPLICATE_REGISTRATION,
    409,
    FACULTY_DUPLICATE_REGISTRATION_MESSAGE,
  );
}

/**
 * Submit a faculty re-registration (P-10 / 0029).
 *
 * Requires migration 0029 (the UNIQUE on
 * `fac_faculty_profiles.user_id` is dropped; the partial unique index
 * admits one live row per user). Everything runs in ONE transaction:
 * user row locked `FOR UPDATE`, eligibility re-checked (all faculty
 * profiles REJECTED, no student profile, no admin role), token
 * consumed atomically (a missing/invalid/expired/used/wrong-user
 * token → generic 409), ledger attempt assigned (cap → 409
 * `RE_REGISTRATION_LIMIT_REACHED` with the "contact the admin"
 * message — raised only after the token proved inbox ownership, so
 * it leaks nothing new; the failed submit rolls the token consume
 * back, so the token stays usable after an admin grant), pending
 * deletion-request guard (M-18: a deletion request must be decided
 * before any re-approval path), then the new PENDING profile row +
 * history row, credential password replaced, `emailVerified` reset
 * to false, sessions revoked, live activation OTPs consumed, and
 * audit `FACULTY_REREGISTERED` with the previous profile id +
 * attempt number.
 *
 * What does NOT carry over (same as the student flow): no host
 * `faculty_profiles` row (a rejected applicant never had one), no
 * assignments, no activation state. The new application goes through
 * the normal approval flow.
 */
export async function submitFacultyReregistration(
  rawInput: SubmitFacultyReregistrationInput,
  opts: {
    db?: DbPort;
    tx?: (fn: (db: DbPort) => Promise<SubmitFacultyReregistrationResult>) => Promise<SubmitFacultyReregistrationResult>;
  } = {},
): Promise<SubmitFacultyReregistrationResult> {
  const email = rawInput.email.trim().toLowerCase();
  const fullName = rawInput.fullName.trim();
  const designation = rawInput.designation.trim();
  const department = rawInput.department.trim();
  const phone = (rawInput.phone ?? "").trim() || null;
  // Part 2 (migration 0043): the applicant's own routine short form.
  // Format-checked only — a clash is the approval's problem
  // (`resolveShortForm`), never a sign-up oracle (SEC-29).
  const shortFormRaw =
    typeof rawInput.shortForm === "string" ? rawInput.shortForm.trim() : "";
  const shortForm = shortFormRaw === "" ? null : shortFormRaw.toUpperCase();
  if (shortForm !== null && !FACULTY_SHORT_FORM_RE.test(shortForm)) {
    throw new FacultyReregistrationError(
      "INVALID_INPUT",
      400,
      "Short form must be 2–4 letters with an optional trailing digit (for example SAS)",
    );
  }
  if (!FACULTY_EMAIL_RE.test(email)) {
    throw new FacultyReregistrationError("INVALID_INPUT", 400, "Email address is not valid");
  }
  if (fullName.length < 2 || fullName.length > 120) {
    throw new FacultyReregistrationError("INVALID_INPUT", 400, "Full name must be 2–120 characters");
  }
  if (!designation || designation.length > 100) {
    throw new FacultyReregistrationError("INVALID_INPUT", 400, "Designation is required (max 100 characters)");
  }
  if (!department || department.length > 100) {
    throw new FacultyReregistrationError("INVALID_INPUT", 400, "Department is required (max 100 characters)");
  }
  if (phone !== null && phone.length > 30) {
    throw new FacultyReregistrationError("INVALID_INPUT", 400, "Phone must be at most 30 characters");
  }
  if (
    typeof rawInput.password !== "string" ||
    rawInput.password.length < 8 ||
    rawInput.password.length > 128
  ) {
    throw new FacultyReregistrationError(
      "INVALID_INPUT",
      400,
      "Password must be 8–128 characters",
    );
  }
  // Hash OUTSIDE the transaction: scrypt is CPU-heavy and must not
  // hold a pooled client while it runs (same trade as registerStudent).
  const passwordHash = await hashPassword(rawInput.password);
  const db =
    opts.db ??
    (await (async (): Promise<DbPort> => {
      const { getSql } = await import("../db.ts");
      const sql = await getSql();
      return { query: async (text, params = []) => sql.query(text, params) };
    })());
  const run = opts.tx ?? withTransaction;
  try {
    return await run(async (tx) => {
      const users = await tx.query(
        `select id from "user" where lower(email) = $1 limit 1 for update`,
        [email],
      );
      if (users.length === 0) throw duplicate();
      const userId = String((users[0] as Record<string, unknown>).id);
      // Eligibility re-checked in-transaction, under the lock: a
      // re-registration since the token was issued must not mint a
      // second live application.
      if (!(await isFacultyReRegistrationEligible(tx, userId))) throw duplicate();
      const tokenOk = await consumeReregistrationToken(tx, rawInput.token, userId);
      if (!tokenOk) throw duplicate();
      // M-18: a pending deletion request must be decided before any
      // re-approval path. (Unreachable for eligible users — a
      // deletion request requires APPROVED/SUSPENDED — but the guard
      // is cheap and must hold even if eligibility ever widens.)
      const pendingDeletion = await tx.query(
        `select id from faculty_deletion_requests where user_id = $1 and status = 'pending' limit 1`,
        [userId],
      );
      if (pendingDeletion.length > 0) {
        throw new FacultyReregistrationError(
          "DELETION_REQUEST_PENDING",
          409,
          "Your deletion request must be decided before you can re-register. Please contact the admin.",
        );
      }
      // P-10 cap: attempt assigned in this transaction, consumed at
      // submit. A cap refusal throws before any write below, and the
      // token consume rolls back with it.
      let attempt: { attemptNo: number; attemptsRemaining: number };
      try {
        attempt = await assignReRegistrationAttempt(tx, {
          userId,
          applicantKind: "faculty",
          verificationRequestId: null,
        });
      } catch (err) {
        if (err instanceof ReRegistrationError && err.code === RE_REGISTRATION_LIMIT_REACHED) {
          throw new FacultyReregistrationError(err.code, err.status, err.message);
        }
        throw err;
      }
      // The previous (REJECTED) profile id, for the audit row.
      const prevRows = await tx.query(
        `select id from fac_faculty_profiles where user_id = $1 order by created_at desc, id desc limit 1`,
        [userId],
      );
      const previousProfileId = String((prevRows[0] as Record<string, unknown> | undefined)?.id ?? "");
      const profileId = randomUUID();
      const now = new Date().toISOString();
      await tx.query(
        `insert into fac_faculty_profiles
           (id, user_id, designation, department, phone, short_form, approval_status, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, 'PENDING', $7, $7)`,
        [profileId, userId, designation, department, phone, shortForm, now],
      );
      await tx.query(
        `insert into fac_approval_history
           (id, faculty_profile_id, from_status, to_status, actor_user_id, reason, created_at)
         values ($1, $2, null, 'PENDING', $3, 'Re-registered', $4)`,
        [randomUUID(), profileId, userId, now],
      );
      // Ledger rows point at the application they are; a faculty
      // re-registration has no `verification_requests` row, so the
      // attempt row references the new profile instead via the audit
      // row below. (The ledger's verification_request_id stays NULL
      // for faculty attempts by design.)
      await tx.query(
        `update "user" set name = $2, "emailVerified" = false, "updatedAt" = $3 where id = $1`,
        [userId, fullName, now],
      );
      const accountRows = await tx.query(
        `update "account" set password = $2, "updatedAt" = $3
          where "userId" = $1 and "providerId" = 'credential' returning id`,
        [userId, passwordHash, now],
      );
      if (accountRows.length === 0) {
        await tx.query(
          `insert into "account" (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
           values ($1, $2, 'credential', $3, $4, $5, $5)`,
          [randomUUID(), userId, userId, passwordHash, now],
        );
      }
      await tx.query(`delete from "session" where "userId" = $1`, [userId]);
      await tx.query(
        `update otp_codes set consumed_at = now()
          where purpose = 'activation' and consumed_at is null
            and (user_id = $1 or identifier = $2)`,
        [userId, email],
      );
      await tx.query(
        `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
         values ($1, 'FACULTY_REREGISTERED', $1, 'faculty_profile', $2, $3::jsonb, $4)`,
        [
          userId,
          profileId,
          JSON.stringify({
            previousProfileId,
            attemptNo: attempt.attemptNo,
          }),
          now,
        ],
      );
      return {
        profileId,
        userId,
        approvalStatus: "PENDING" as const,
        attemptNo: attempt.attemptNo,
        attemptsRemaining: attempt.attemptsRemaining,
      };
    });
  } catch (err) {
    if (err instanceof FacultyReregistrationError) throw err;
    // Race backstop: a concurrent re-registration (ledger unique
    // index, live-row index, or token consume) collides — generic
    // duplicate, never the constraint name.
    if (err instanceof Error && /duplicate key|unique/i.test(err.message)) throw duplicate();
    throw err;
  }
}
