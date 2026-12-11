/**
 * Re-registration attempt ledger (P-10 / 0029, AUD-D7).
 *
 * The 2026-12-08 audit proposed counting rejections to enforce the
 * 3-attempt cap; the owner reconciliation (2026-12-10) found that
 * formula unsafe as written — it counted at rejection time rather
 * than submit time, had no provenance, no reset semantics, and no
 * admin-review mechanism. This module replaces it with an explicit
 * ledger (`re_registration_attempts`, migration 0029):
 *
 * - Attempt 0 is the original registration (no ledger row).
 * - A rejected applicant may submit up to 3 NEW attempts. The
 *   attempt number is assigned IN THE SUBMIT TRANSACTION
 *   (`attempt_no = max existing + 1`), so the count is provenance:
 *   written at submit time, never derived later.
 * - Consumption point: SUBMIT. An application that is still pending
 *   has consumed its attempt.
 * - Cap enforcement: submit is refused with 409
 *   `RE_REGISTRATION_LIMIT_REACHED` when `attempt_no` would exceed
 *   3 + granted extra attempts. Since the owner decision 2026-12-11
 *   ~15:42 (plain-form re-registration) the caller in
 *   `register.server.ts` maps that refusal to the generic
 *   `DUPLICATE_REGISTRATION` when no valid re-registration token was
 *   consumed — the cap message ("contact the admin") would otherwise
 *   confirm to an anonymous caller that the email belongs to a
 *   rejected applicant who exhausted their attempts (SEC-29). With a
 *   valid token the specific cap error is returned as before: a valid
 *   token already proves the caller owns a rejected application's
 *   inbox. A failed (cap-refused) submit rolls the transaction back,
 *   so the token stays usable for a retry after an admin grant.
 * - Admin grant of one additional attempt: an audited admin action
 *   (`re_registration.grant_extra_attempt`) inserts a grant row
 *   (`attempt_no` NULL, `granted_by` set) that raises that user's cap
 *   by 1. There is no self-service extra attempt.
 * - Logins do not count (owner decision). Only submissions count.
 * - Scope of the cap: one cap per user (keyed to the `"user"` row /
 *   email). A different email is a different user row and therefore a
 *   different cap (AUD-D7 sub-question 4, open — the ledger keys to
 *   `user_id` as specified in the P-10 plan).
 * - Concurrency: two simultaneous submits for the same user claim
 *   the same `attempt_no`; the partial unique index on
 *   `(user_id, applicant_kind, attempt_no)` refuses the second
 *   (23505), and the submit maps it to the generic duplicate
 *   (SEC-29), exactly like the student-ID race.
 *
 * The ledger is append-only: rows are never updated and never
 * deleted. Preserved academic records are untouched by it.
 */
import { randomUUID } from "node:crypto";

export type ApplicantKind = "student" | "faculty";

/** The owner-decided cap: 3 new attempts after the original registration. */
export const RE_REGISTRATION_MAX_ATTEMPTS = 3;

export const RE_REGISTRATION_LIMIT_REACHED = "RE_REGISTRATION_LIMIT_REACHED";

export class ReRegistrationError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "ReRegistrationError";
    this.code = code;
    this.status = status;
  }
}

/** Minimal query port, same shape as `register.server.ts` DbPort. */
export type LedgerDbPort = {
  query: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
};

function toInt(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/**
 * How many attempts (and grants) a user has consumed, on any
 * connection (plain or transactional). Grants raise the cap by one
 * each; attempts consume it.
 */
export async function getReRegistrationUsage(
  db: LedgerDbPort,
  userId: string,
  applicantKind: ApplicantKind,
): Promise<{ attemptsUsed: number; extraGranted: number; attemptsRemaining: number }> {
  const rows = await db.query(
    `select
       count(*) filter (where attempt_no is not null)::int as attempts,
       count(*) filter (where attempt_no is null)::int as grants
     from re_registration_attempts
     where user_id = $1 and applicant_kind = $2`,
    [userId, applicantKind],
  );
  const attemptsUsed = toInt(rows[0]?.attempts);
  const extraGranted = toInt(rows[0]?.grants);
  const attemptsRemaining = Math.max(
    0,
    RE_REGISTRATION_MAX_ATTEMPTS + extraGranted - attemptsUsed,
  );
  return { attemptsUsed, extraGranted, attemptsRemaining };
}

/**
 * Assign the next attempt number and record it, inside the caller's
 * submit transaction. The caller must already have established
 * eligibility (rejected application + valid re-registration token).
 *
 * Throws `ReRegistrationError` 409 `RE_REGISTRATION_LIMIT_REACHED`
 * when the cap is reached. The caller maps a 23505 on the unique
 * index (concurrent submit) to its generic duplicate response.
 */
export async function assignReRegistrationAttempt(
  db: LedgerDbPort,
  args: {
    userId: string;
    applicantKind: ApplicantKind;
    /**
     * The new `verification_requests` row this attempt is. NULL for
     * faculty attempts — faculty re-registration has no
     * `verification_requests` row; the attempt is tied to the new
     * faculty profile via the `FACULTY_REREGISTERED` audit row.
     */
    verificationRequestId: string | null;
  },
): Promise<{ attemptNo: number; attemptsRemaining: number }> {
  const usage = await getReRegistrationUsage(db, args.userId, args.applicantKind);
  if (usage.attemptsRemaining <= 0) {
    throw new ReRegistrationError(
      RE_REGISTRATION_LIMIT_REACHED,
      409,
      "You have used all re-registration attempts for this application. Please contact the admin.",
    );
  }
  const attemptNo = usage.attemptsUsed + 1;
  await db.query(
    `insert into re_registration_attempts
       (id, user_id, applicant_kind, attempt_no, verification_request_id, created_at)
     values ($1, $2, $3, $4, $5, now())`,
    [randomUUID(), args.userId, args.applicantKind, attemptNo, args.verificationRequestId],
  );
  return {
    attemptNo,
    attemptsRemaining: usage.attemptsRemaining - 1,
  };
}

/**
 * Admin grant of ONE additional attempt (audited). The audit row is
 * written by the caller in the same transaction when a `tx` is
 * supplied; this function only inserts the grant row. Callers that
 * run it outside a transaction must write the audit row themselves
 * immediately afterwards — see `grantExtraReRegistrationAttempt`.
 */
export async function insertReRegistrationGrant(
  db: LedgerDbPort,
  args: { userId: string; applicantKind: ApplicantKind; grantedBy: string; reason: string },
): Promise<void> {
  await db.query(
    `insert into re_registration_attempts
       (id, user_id, applicant_kind, attempt_no, verification_request_id, granted_by, granted_reason, created_at)
     values ($1, $2, $3, null, null, $4, $5, now())`,
    [randomUUID(), args.userId, args.applicantKind, args.grantedBy, args.reason],
  );
}

/**
 * Platform-admin-only grant of one extra re-registration attempt.
 * `deps.tx` runs the grant insert + audit row in one transaction;
 * without it the two writes run sequentially on `deps.db` (same
 * posture as the rest of the admin actions that take a plain db).
 * The granted user need not currently be cap-blocked — a grant may be
 * issued in advance — but the reason is required, and the grant is
 * never anonymous: `granted_by` is the admin's user id.
 */
export async function grantExtraReRegistrationAttempt(
  adminUserId: string,
  args: { userId: string; applicantKind: ApplicantKind; reason: string },
  deps: {
    db: LedgerDbPort;
    isAdmin?: (userId: string) => Promise<boolean>;
    tx?: (fn: (db: LedgerDbPort) => Promise<void>) => Promise<void>;
  },
): Promise<{ attemptsRemaining: number }> {
  const trimmedReason = args.reason.trim();
  if (!trimmedReason) {
    throw new ReRegistrationError(
      "REASON_REQUIRED",
      400,
      "A reason is required to grant an extra re-registration attempt.",
    );
  }
  const isAdmin =
    deps.isAdmin ??
    (async (userId: string) => {
      const rows = await deps.db.query(
        `select user_id from admin_roles where user_id = $1 and role = 'platform_admin' limit 1`,
        [userId],
      );
      return rows.length > 0;
    });
  if (!(await isAdmin(adminUserId))) {
    throw new ReRegistrationError(
      "FORBIDDEN",
      403,
      "Only the platform admin can grant an extra re-registration attempt.",
    );
  }
  const run = deps.tx ?? (async (fn: (db: LedgerDbPort) => Promise<void>) => fn(deps.db));
  await run(async (txDb) => {
    await insertReRegistrationGrant(txDb, {
      userId: args.userId,
      applicantKind: args.applicantKind,
      grantedBy: adminUserId,
      reason: trimmedReason,
    });
    await txDb.query(
      `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       values ($1, 're_registration.grant_extra_attempt', $2, 'user', $2, $3::jsonb, now())`,
      [
        adminUserId,
        args.userId,
        JSON.stringify({
          applicantKind: args.applicantKind,
          reason: trimmedReason,
        }),
      ],
    );
  });
  return getReRegistrationUsage(deps.db, args.userId, args.applicantKind).then((u) => ({
    attemptsRemaining: u.attemptsRemaining,
  }));
}
