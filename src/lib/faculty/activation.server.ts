/**
 * Faculty email activation (server-only, Phase 2 Stage B).
 *
 * Reuses the Phase 1 student activation flow's shape and machinery:
 * admin approves a faculty registration -> a 7-day activation LINK is
 * emailed -> opening it creates a 60-minute activation SESSION and
 * issues a 6-digit OTP -> the OTP on `/activate` activates the account
 * (`"emailVerified" = true`) -> the faculty member can sign in.
 *
 * What is REUSED from Phase 1 (no duplication):
 * - the two-token shape and lifetimes (`ACTIVATION_LINK_TTL_DAYS`,
 *   `ACTIVATION_SESSION_TTL_MINUTES` from `../registration/
 *   activation.server.ts`);
 * - the OTP machinery (`issueActivationOtp` + `evaluateOtpAttempt` +
 *   `incrementOtpAttemptAtomic`, `otp_codes` purpose `'activation'`,
 *   scrypt hash, 5 attempts, 10-minute TTL, consume-on-success);
 * - the direct-after-commit email pattern (approval commits first,
 *   the email is sent after, failure is recorded + audited, resend is
 *   offered) — see `sendFacultyActivationEmail`.
 *
 * What is DIFFERENT, and why: the LINK + SESSION tokens are signed
 * stateless tokens (`./activation-tokens.ts`), NOT rows in
 * `activation_tokens` / `activation_sessions` — those tables FK to
 * `verification_requests`, and a faculty member has no verification
 * request (creating one would pollute the student Applications queue;
 * no new migration may be added in this pass). See the header of
 * `./activation-tokens.ts` for the exact differences (link re-open
 * re-issues the OTP; no server-side one-live-session guarantee).
 *
 * What activation does NOT do: it never sets `emailVerified` without
 * OTP proof, never touches `student_profiles` or
 * `verification_requests`, and never creates a faculty profile — the
 * profile must already be APPROVED (checked on open AND inside the
 * activation transaction, so a suspension after the link was issued
 * blocks activation).
 */
import {
  ACTIVATION_LINK_TTL_DAYS,
  ACTIVATION_SESSION_TTL_MINUTES,
} from "../registration/activation.server.ts";
import {
  OTP_INVALID_OR_EXPIRED,
  OTP_ATTEMPTS_EXCEEDED,
  VERIFICATION_NOT_FOUND,
  issueActivationOtp,
  type ActivationOtpError,
} from "../registration/activation-otp.server.ts";
import {
  evaluateOtpAttempt,
  OTP_MAX_ATTEMPTS,
  type OtpRow,
} from "../auth/password-reset.server.ts";
import { incrementOtpAttemptAtomic } from "../otp.server.ts";
import { withTransaction, type DbPort } from "../registration/register.server.ts";
import {
  loadFacultyActivationSecret,
  mintFacultyActivationToken,
  verifyFacultyActivationToken,
  type FacultyTokenPayload,
} from "./activation-tokens.ts";
import type { Deps } from "./services/context.ts";

export const FACULTY_ACTIVATION_LINK_INVALID = "ACTIVATION_LINK_INVALID";
export const FACULTY_ACTIVATION_SESSION_INVALID = "ACTIVATION_SESSION_INVALID";
export const FACULTY_ACTIVATION_ALREADY_ACTIVE = "ACTIVATION_ALREADY_ACTIVE";
export const FACULTY_ACTIVATION_UNAVAILABLE = "FACULTY_ACTIVATION_UNAVAILABLE";

export const FACULTY_ACTIVATION_LINK_TTL_MS =
  ACTIVATION_LINK_TTL_DAYS * 24 * 60 * 60 * 1000;
export const FACULTY_ACTIVATION_SESSION_TTL_MS =
  ACTIVATION_SESSION_TTL_MINUTES * 60 * 1000;

export class FacultyActivationError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "FacultyActivationError";
    this.code = code;
    this.status = status;
  }
}

function invalidLink(): FacultyActivationError {
  return new FacultyActivationError(
    FACULTY_ACTIVATION_LINK_INVALID,
    404,
    "This activation link is invalid or has expired.",
  );
}

function invalidSession(): FacultyActivationError {
  return new FacultyActivationError(
    FACULTY_ACTIVATION_SESSION_INVALID,
    404,
    "This activation session is invalid or has expired.",
  );
}

/** Host email adapter type (for OTP issue — the host `getEmail()` adapter, not the module one). */
import type { EmailAdapter as HostEmailAdapter } from "../email.server.ts";

export type FacultyActivationOpts = {
  db?: DbPort;
  tx?: <T>(fn: (db: DbPort) => Promise<T>) => Promise<T>;
  /** Host email adapter for OTP issue. `undefined` loads it via `getEmail()`; `null` fails closed as unconfigured. */
  email?: HostEmailAdapter | null;
  /**
   * Signing secret. `undefined` loads it from the environment
   * (`loadFacultyActivationSecret`); `null` means unavailable (fail
   * closed with 503 `FACULTY_ACTIVATION_UNAVAILABLE`).
   */
  secret?: string | null;
  /** Client IP, passed through to the OTP rate limits. */
  ip?: string;
};

async function defaultDb(): Promise<DbPort> {
  const { getSql } = await import("../db.ts");
  const sql = await getSql();
  return { query: async (text, params = []) => sql.query(text, params) };
}

async function resolveDb(opts: FacultyActivationOpts): Promise<DbPort> {
  return opts.db ?? (await defaultDb());
}

function resolveSecret(opts: FacultyActivationOpts): string | null {
  if (opts.secret !== undefined) return opts.secret;
  return loadFacultyActivationSecret();
}

function resolveTx(opts: FacultyActivationOpts): <T>(fn: (db: DbPort) => Promise<T>) => Promise<T> {
  return opts.tx ?? withTransaction;
}

type FacultyProfileRow = {
  id: string;
  user_id: string;
  approval_status: string;
};

async function loadApprovedProfile(
  db: DbPort,
  profileId: string,
): Promise<FacultyProfileRow | null> {
  const rows = (await db.query(
    `select id, user_id, approval_status from fac_faculty_profiles where id = $1 limit 1`,
    [profileId],
  )) as unknown as FacultyProfileRow[];
  const row = rows[0] ?? null;
  if (!row || row.approval_status !== "APPROVED") return null;
  return row;
}

async function loadUserEmail(
  db: DbPort,
  userId: string,
): Promise<{ email: string; emailVerified: boolean } | null> {
  const rows = (await db.query(
    `select email, "emailVerified" as email_verified from "user" where id = $1 limit 1`,
    [userId],
  )) as unknown as { email: string; email_verified: boolean }[];
  const row = rows[0] ?? null;
  if (!row) return null;
  return { email: String(row.email ?? ""), emailVerified: row.email_verified === true };
}

export type OpenFacultyActivationLinkResult = {
  /** Plaintext SESSION token (once) — the OTP page stores it in localStorage. */
  sessionToken: string;
  userId: string;
  /** The faculty member's registered email (the OTP is issued to it). */
  email: string;
  profileId: string;
  /** Stateless links are never consumed, so a re-open is never a "resume" — always false. */
  resumed: false;
};

/**
 * Open a faculty activation LINK (the `?token=` from the approval
 * email). Verifies the signature + expiry, requires an APPROVED
 * faculty profile and an unverified email, and mints a 60-minute
 * SESSION token. The OTP itself is issued by the caller (the server
 * function) after this returns, so a mail failure never affects the
 * session. Unknown / expired / tampered / wrong-kind links, and links
 * for non-approved profiles, all return the SAME generic 404 — the
 * caller cannot tell whether the token ever existed. An
 * already-activated account returns 409 `ACTIVATION_ALREADY_ACTIVE`.
 */
export async function openFacultyActivationLink(
  linkToken: string,
  opts: FacultyActivationOpts = {},
): Promise<OpenFacultyActivationLinkResult> {
  const secret = resolveSecret(opts);
  if (!secret) {
    throw new FacultyActivationError(
      FACULTY_ACTIVATION_UNAVAILABLE,
      503,
      "Faculty activation is not configured yet, so this link cannot be opened",
    );
  }
  const payload = verifyFacultyActivationToken(secret, linkToken, "link");
  if (!payload) throw invalidLink();
  const db = await resolveDb(opts);
  const profile = await loadApprovedProfile(db, payload.p);
  if (!profile || String(profile.user_id) !== String(payload.u)) throw invalidLink();
  const user = await loadUserEmail(db, payload.u);
  if (!user || !user.email) throw invalidLink();
  if (user.emailVerified) {
    throw new FacultyActivationError(
      FACULTY_ACTIVATION_ALREADY_ACTIVE,
      409,
      "Your account is already activated. Please log in.",
    );
  }
  const sessionToken = mintFacultyActivationToken(
    secret,
    "session",
    profile.id,
    String(profile.user_id),
    FACULTY_ACTIVATION_SESSION_TTL_MS,
  );
  return {
    sessionToken,
    userId: String(profile.user_id),
    email: user.email,
    profileId: profile.id,
    resumed: false,
  };
}

export type ResolvedFacultyActivationSession = {
  userId: string;
  email: string;
  profileId: string;
  session: FacultyTokenPayload;
};

/**
 * Resolve a faculty activation SESSION token (the OTP page's
 * credential) to its faculty member. The session must verify (kind +
 * signature + expiry) and the profile must still be APPROVED.
 * Unknown / expired / tampered sessions (and any other state) return
 * the SAME generic 404 as an unknown link — no oracle for guessing.
 * Email-verified state is NOT checked here: the resend path needs to
 * distinguish "already active" (no code sent) from "invalid session".
 */
export async function resolveFacultyActivationSession(
  sessionToken: string,
  opts: FacultyActivationOpts = {},
): Promise<ResolvedFacultyActivationSession> {
  const secret = resolveSecret(opts);
  if (!secret) {
    throw new FacultyActivationError(
      FACULTY_ACTIVATION_UNAVAILABLE,
      503,
      "Faculty activation is not configured yet",
    );
  }
  const payload = verifyFacultyActivationToken(secret, sessionToken, "session");
  if (!payload) throw invalidSession();
  const db = await resolveDb(opts);
  const profile = await loadApprovedProfile(db, payload.p);
  if (!profile || String(profile.user_id) !== String(payload.u)) throw invalidSession();
  const user = await loadUserEmail(db, payload.u);
  if (!user || !user.email) throw invalidSession();
  return {
    userId: String(profile.user_id),
    email: user.email,
    profileId: profile.id,
    session: payload,
  };
}

export type VerifyFacultyActivationOtpResult = { ok: true };

/**
 * Verify a faculty activation code (by SESSION token) and activate the
 * account. Mirrors `verifyActivationOtp` (student) exactly, except the
 * activation step sets only `"emailVerified" = true` on the user row
 * (guarded) and re-checks the profile is still APPROVED — there is no
 * `student_profiles` / `verification_requests` row for a faculty
 * member. On match, in ONE transaction: the code is consumed, all
 * sibling activation OTPs for the user are invalidated, the email is
 * verified, and an audit row is written. A second verify with the same
 * code is rejected (the code is consumed). Wrong / expired codes
 * return the same 400; attempts are counted atomically, exhaustion is
 * 403.
 */
export async function verifyFacultyActivationOtp(
  input: { sessionToken: string; code: string },
  opts: FacultyActivationOpts = {},
): Promise<VerifyFacultyActivationOtpResult> {
  const db = await resolveDb(opts);
  let resolved: ResolvedFacultyActivationSession;
  try {
    resolved = await resolveFacultyActivationSession(input.sessionToken, opts);
  } catch (err) {
    if (err instanceof FacultyActivationError && err.code === FACULTY_ACTIVATION_SESSION_INVALID) {
      throw new FacultyActivationError(
        VERIFICATION_NOT_FOUND,
        404,
        "This activation session is invalid or has expired.",
      );
    }
    throw err;
  }
  const userId = resolved.userId;
  const profileId = resolved.profileId;
  // Read + evaluate + count the attempt on the PLAIN connection, NOT
  // inside the activation transaction (same reason as the student
  // flow: the increment must commit immediately, or a thrown 400
  // would roll it back and the code could never be exhausted).
  const rows = (await db.query(
    `select id, code_hash, code_salt, expires_at, attempts, max_attempts,
            consumed_at, user_id
       from otp_codes
      where user_id = $1 and purpose = 'activation'
      order by created_at desc limit 1`,
    [userId],
  )) as unknown as (OtpRow & { user_id?: unknown })[];
  const row = rows[0] ?? null;
  const outcome = await evaluateOtpAttempt(row, input.code);
  if (outcome === "invalid_or_expired") {
    throw new FacultyActivationError(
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
    throw new FacultyActivationError(
      OTP_ATTEMPTS_EXCEEDED,
      403,
      "Too many incorrect attempts — request a new activation code",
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
        throw new FacultyActivationError(
          OTP_ATTEMPTS_EXCEEDED,
          403,
          "Too many incorrect attempts — request a new activation code",
        );
      }
    }
    throw new FacultyActivationError(
      OTP_INVALID_OR_EXPIRED,
      400,
      "The activation code is invalid or has expired",
    );
  }
  // Match — proof. Consume the code, invalidate siblings, and ONLY now
  // verify the email (all guarded, all in this one transaction). A
  // concurrent second correct guess loses here: the emailVerified
  // guard returns 0 rows and the transaction rolls back.
  const run = resolveTx(opts);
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
    const verified = await tx.query(
      `update "user" set "emailVerified" = true, "updatedAt" = now()
        where id = $1 and "emailVerified" = false returning id`,
      [userId],
    );
    if (verified.length === 0) {
      throw new FacultyActivationError(
        "ACTIVATION_FAILED",
        409,
        "This account could not be activated in its current state.",
      );
    }
    const profile = await tx.query(
      `select approval_status from fac_faculty_profiles where id = $1 limit 1`,
      [profileId],
    );
    if (String((profile[0] as Record<string, unknown> | undefined)?.approval_status ?? "") !== "APPROVED") {
      throw new FacultyActivationError(
        "ACTIVATION_FAILED",
        409,
        "This account could not be activated in its current state.",
      );
    }
    const now = new Date().toISOString();
    await tx.query(
      `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       values ($1, 'FACULTY_ACTIVATED', $1, 'faculty_profile', $2, $3::jsonb, $4)`,
      [userId, profileId, JSON.stringify({ profileId }), now],
    );
    return { ok: true as const };
  });
}

export type ResendFacultyActivationOtpResult = {
  ok: true;
  /** True when the account is already active — no code was sent. */
  alreadyVerified: boolean;
};

/**
 * Resend a faculty activation code for an activation SESSION token.
 * When the account is already active there is nothing to send:
 * returns `alreadyVerified: true` without creating a row or sending
 * mail. Otherwise issues a fresh code (same cooldown / hourly-cap /
 * per-IP limits as the student flow, via `issueActivationOtp`). The
 * session must be live and the profile still APPROVED — otherwise the
 * generic 404.
 */
export async function resendFacultyActivationOtp(
  sessionToken: string,
  opts: FacultyActivationOpts = {},
): Promise<ResendFacultyActivationOtpResult> {
  const db = await resolveDb(opts);
  let resolved: ResolvedFacultyActivationSession;
  try {
    resolved = await resolveFacultyActivationSession(sessionToken, opts);
  } catch (err) {
    if (err instanceof FacultyActivationError && err.code === FACULTY_ACTIVATION_SESSION_INVALID) {
      throw new FacultyActivationError(
        VERIFICATION_NOT_FOUND,
        404,
        "This activation session is invalid or has expired.",
      );
    }
    throw err;
  }
  const user = await loadUserEmail(db, resolved.userId);
  if (user?.emailVerified === true) {
    return { ok: true, alreadyVerified: true };
  }
  await issueActivationOtp(
    { userId: resolved.userId, email: resolved.email },
    { ip: opts.ip, email: opts.email, db, tx: opts.tx },
  );
  return { ok: true, alreadyVerified: false };
}

// ── Approval / resend email (module Deps) ───────────────────────────────────

export type SendFacultyActivationEmailResult = {
  emailSent: boolean;
  /** True when no email was needed: the faculty member can already sign in. */
  alreadyActive?: boolean;
  /** Human-readable reason when the email was not sent (never contains a token). */
  error?: string;
};

/**
 * Mint a faculty activation LINK and email it directly (after the
 * approval transaction commits — never inside it, mirroring the
 * student decision path). The plaintext token is handed to the email
 * adapter exactly once and never stored or logged.
 *
 * - Called only for a first approval (`context: 'approval'`); a
 *   reinstatement sends nothing (A9: the welcome email goes out only
 *   on the first approval) — an approved-but-unverified faculty
 *   member is re-issued a link via `context: 'resend'`.
 * - Already-verified faculty: nothing to send, `{ emailSent: false,
 *   alreadyActive: true }` (not a failure).
 * - No signing secret: the approval still stands; the failure is
 *   audited (`FACULTY_APPROVAL_EMAIL_FAILED` /
 *   `FACULTY_ACTIVATION_LINK_RESEND_FAILED`) and `{ emailSent: false }`
 *   is returned, so the admin panel can offer a resend once the
 *   secret is configured. Never throws for a missing secret or a
 *   failed send — the decision must never be undone by email.
 */
export async function sendFacultyActivationEmail(
  deps: Deps,
  input: { profileId: string; userId: string; adminUserId: string },
  opts: { context?: "approval" | "resend"; secret?: string | null } = {},
): Promise<SendFacultyActivationEmailResult> {
  const context = opts.context ?? "approval";
  const sentAction =
    context === "resend" ? "FACULTY_ACTIVATION_LINK_RESENT" : "FACULTY_APPROVAL_EMAIL_SENT";
  const failedAction =
    context === "resend"
      ? "FACULTY_ACTIVATION_LINK_RESEND_FAILED"
      : "FACULTY_APPROVAL_EMAIL_FAILED";
  const audit = async (action: string, error?: string): Promise<void> => {
    await deps.audit.write({
      actorUserId: input.adminUserId,
      actorRole: "ADMIN",
      action,
      entityType: "faculty_profile",
      entityId: input.profileId,
      metadata: error ? { error } : {},
    });
  };

  const user = await deps.identity.getUserSummary(input.userId);
  if (!user) {
    await audit(failedAction, "Faculty user not found");
    return { emailSent: false, error: "Faculty account not found" };
  }
  const verifiedRow = (await deps.db.get(
    `SELECT "emailVerified" FROM "user" WHERE id = ?`,
    [input.userId],
  )) as unknown as { emailVerified?: boolean } | undefined;
  if (verifiedRow?.emailVerified === true) {
    return { emailSent: false, alreadyActive: true };
  }
  const secret =
    opts.secret !== undefined ? opts.secret : (deps.activationSecret ?? loadFacultyActivationSecret());
  if (!secret) {
    const error =
      "Faculty activation is not configured: set BETTER_AUTH_SECRET (or FACULTY_ACTIVATION_SECRET) so an activation link can be issued.";
    await audit(failedAction, error);
    return { emailSent: false, error };
  }
  const token = mintFacultyActivationToken(
    secret,
    "link",
    input.profileId,
    input.userId,
    FACULTY_ACTIVATION_LINK_TTL_MS,
  );
  const activationUrl = `${deps.config.appBaseUrl.replace(/\/$/, "")}/activate?token=${token}`;
  try {
    await deps.email.send({
      to: user.email,
      subject: "Your UniConnect faculty account has been approved",
      html: facultyActivationEmailHtml(user.fullName, activationUrl),
      text: facultyActivationEmailText(user.fullName, activationUrl),
    });
  } catch (err) {
    const error = err instanceof Error ? err.message : "Email send failed";
    await audit(failedAction, error);
    return { emailSent: false, error };
  }
  await audit(sentAction);
  return { emailSent: true };
}

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));

/** Approval email carrying the activation LINK (7-day expiry, OTP step). */
export function facultyActivationEmailHtml(name: string, activationUrl: string): string {
  const n = esc(name);
  const link = esc(activationUrl);
  return `<!doctype html><html><body style="margin:0;background:#f4f5f7;font-family:Segoe UI,Arial,sans-serif;color:#1c2430">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 12px">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:10px;overflow:hidden;border:1px solid #e3e6ea">
<tr><td style="background:#14365d;color:#ffffff;padding:22px 28px;font-size:20px;font-weight:600">UniConnect</td></tr>
<tr><td style="padding:28px"><h1 style="margin:0 0 12px;font-size:20px">Your faculty account is approved</h1>
<p style="margin:0 0 14px;line-height:1.55">Dear ${n},</p>
<p style="margin:0 0 14px;line-height:1.55">An administrator has reviewed and approved your faculty registration. Activate your account within 7 days using the link below — you will then receive a 6-digit code to enter before you can sign in.</p>
<p style="margin:24px 0"><a href="${link}" style="background:#14365d;color:#ffffff;text-decoration:none;padding:11px 22px;border-radius:6px;display:inline-block">Activate your faculty account</a></p>
<p style="margin:0 0 14px;line-height:1.55">If the link expires, contact the university administration for a new one.</p>
<p style="margin:0;color:#5b6675;font-size:13px">If you did not register for UniConnect, please ignore this message.</p></td></tr></table></td></tr></table></body></html>`;
}

export function facultyActivationEmailText(name: string, activationUrl: string): string {
  return (
    `Hello ${name}, your UniConnect faculty account has been approved. ` +
    `Activate it within 7 days using this link: ${activationUrl} — ` +
    `you will then receive a 6-digit code to enter before you can sign in. ` +
    `If the link expires, contact the university administration for a new one. ` +
    `If you did not register for UniConnect, please ignore this message.`
  );
}

// ── Rejection email (module Deps) ───────────────────────────────────────────

export type SendFacultyRejectionEmailResult = {
  emailSent: boolean;
  /** Human-readable reason when the email was not sent. */
  error?: string;
};

/**
 * Send the faculty REJECTION email directly (after the rejection
 * transaction commits — never inside it, mirroring the approval
 * activation email). The body is the exact owner-specified structure:
 * the review sentence, "Reason: <the admin's exact reason>", and the
 * re-register / contact-admin sentence — nothing else (no greeting,
 * no link, no sign-off). The reason is never invented here: the
 * caller (`decideFaculty`) validates it as required for REJECTED
 * before the decision commits, so this function always receives the
 * admin-entered reason.
 *
 * - Called only for a rejection (`decideFaculty` REJECTED). REJECTED
 *   has no outgoing transitions, so the post-commit send runs exactly
 *   once per rejection action.
 * - A send failure is audited (`FACULTY_REJECTION_EMAIL_FAILED`) and
 *   `{ emailSent: false }` is returned — the rejection itself still
 *   stands. Never throws for a missing user or a failed send.
 */
export async function sendFacultyRejectionEmail(
  deps: Deps,
  input: { profileId: string; userId: string; adminUserId: string; reason: string },
): Promise<SendFacultyRejectionEmailResult> {
  const audit = async (action: string, error?: string): Promise<void> => {
    await deps.audit.write({
      actorUserId: input.adminUserId,
      actorRole: "ADMIN",
      action,
      entityType: "faculty_profile",
      entityId: input.profileId,
      metadata: error ? { error } : {},
    });
  };

  const user = await deps.identity.getUserSummary(input.userId);
  if (!user) {
    await audit("FACULTY_REJECTION_EMAIL_FAILED", "Faculty user not found");
    return { emailSent: false, error: "Faculty account not found" };
  }
  try {
    await deps.email.send({
      to: user.email,
      subject: "Your UniConnect account application update",
      html: facultyRejectionEmailHtml(input.reason),
      text: facultyRejectionEmailText(input.reason),
    });
  } catch (err) {
    const error = err instanceof Error ? err.message : "Email send failed";
    await audit("FACULTY_REJECTION_EMAIL_FAILED", error);
    return { emailSent: false, error };
  }
  await audit("FACULTY_REJECTION_EMAIL_SENT");
  return { emailSent: true };
}

/** Rejection email body — exact owner-specified structure, reason HTML-escaped. */
export function facultyRejectionEmailHtml(reason: string): string {
  return (
    `<p>We reviewed your request for a faculty account on UniConnect, but we could not approve it due to the following reason:</p>` +
    `<p>Reason: ${esc(reason)}</p>` +
    `<p>You are welcome to register again with updated information, or reach out to the administrator if you need any help.</p>`
  );
}

/** Rejection email body — exact owner-specified structure, reason verbatim. */
export function facultyRejectionEmailText(reason: string): string {
  return (
    `We reviewed your request for a faculty account on UniConnect, but we could not approve it due to the following reason:\n\n` +
    `Reason: ${reason}\n\n` +
    `You are welcome to register again with updated information, or reach out to the administrator if you need any help.`
  );
}

// Re-exported so callers share one source of truth for the OTP limits.
export { OTP_MAX_ATTEMPTS };
export type { ActivationOtpError };
