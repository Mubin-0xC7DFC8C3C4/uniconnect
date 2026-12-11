/**
 * Student self-deletion cycle ledger (Part 2, owner directive
 * 2026-12-12 ~01:11 +06; migration 0047).
 *
 * A student may delete their own account and sign up again, up to 5
 * times; the 6th sign-up attempt requires admin approval (an admin
 * grant of one extra cycle). This module is the exact mirror of the
 * re-registration ledger (`./reregistration-ledger.server.ts`, P-10 /
 * 0029) — same shape, same rules, one deliberate difference in
 * keying:
 *
 * - KEYING: by NORMALIZED EMAIL + NORMALIZED STUDENT ID, not by
 *   `user_id`. Anonymization keeps the old `"user"` row under a
 *   placeholder email and the next registration creates a NEW user
 *   row, so a `user_id`-keyed counter would not survive the deletion
 *   and the limit would be meaningless. `email_normalized` is
 *   `lower(trim(email))`; `student_id_normalized` is
 *   `normalizeStudentId` (uppercase, trim, strip dashes/spaces — the
 *   same function the 0040 index mirrors).
 * - Cycle 0 does not exist: the first deletion writes cycle 1.
 * - Consumption point: DELETION. The ledger row is written in the
 *   deletion transaction, so a completed deletion has consumed its
 *   cycle and a failed deletion has not.
 * - Cap enforcement: a fresh registration submit is refused with 409
 *   `SELF_DELETION_LIMIT_REACHED` when the pair has completed MORE
 *   than 5 cycles (see `isFreshRegistrationBlockedBySelfDeletion`).
 *   The count is deliberately asymmetric with the deletion gate:
 *   the cycle is consumed AT DELETION, but the re-registration it
 *   enables happens AFTER — so the 5th re-registration arrives
 *   when `cyclesUsed` is already 5 and must still be allowed. The
 *   deletion gate (refuse when `cyclesRemaining <= 0`) prevents a
 *   6th deletion; the registration gate (refuse when `cyclesUsed >
 *   5 + grants`) is the backstop that prevents a 6th re-registration
 *   if a 6th cycle was ever recorded through another path. The
 *   specific message is returned (unlike the rejection cap's
 *   SEC-29 generic mapping): the generic alternative
 *   (`DUPLICATE_REGISTRATION`) would be factually false — neither
 *   the email nor the student ID is taken after anonymization — and
 *   would leave the legitimate student with no path forward. The
 *   leak is limited to confirming that this email+ID pair has 5
 *   prior deletions.
 * - Admin grant of one additional cycle: an audited admin action
 *   (`self_deletion.grant_extra_cycle`) inserts a grant row
 *   (`cycle_no` NULL, `granted_by` set) that raises that pair's cap
 *   by 1. There is no self-service extra cycle.
 * - INTERACTION WITH THE 3-ATTEMPT REJECTION CAP (P-10 / 0029):
 *   the two ledgers live on MUTUALLY EXCLUSIVE submit paths, so
 *   neither globally precedes the other — the path decides. An email
 *   hitting a LIVE `"user"` row takes the re-registration path and
 *   the rejection ledger (`user_id`-keyed, 3 attempts) applies. A
 *   free email (post-deletion, the old row's email is now the
 *   placeholder) takes the fresh path and THIS ledger (email+ID
 *   keyed, 5 cycles) applies. A fresh post-deletion registration
 *   creates a new user row, so its rejection ledger restarts at 0/3
 *   — a student who deleted 5 times and re-registers fresh gets a
 *   full 3 rejection attempts on the new row, and the deletion
 *   counter (5/5) and the rejection counter (0/3) are independent.
 *   Only an `active` student profile may self-delete;
 *   pending/rejected applicants have no active account to delete
 *   and their path is re-registration; suspended students are
 *   refused with "contact the admin".
 * - Concurrency: two simultaneous deletions for the same pair claim
 *   the same `cycle_no`; the partial unique index on
 *   `(email_normalized, student_id_normalized, cycle_no)` refuses
 *   the second (23505), and the deletion maps it to a retryable
 *   conflict.
 *
 * The ledger is append-only: rows are never updated and never
 * deleted. Preserved academic records are untouched by it.
 */
import { randomUUID } from "node:crypto";

/** The owner-decided cap: 5 self-deletions per email + student ID. */
export const SELF_DELETION_MAX_CYCLES = 5;

export const SELF_DELETION_LIMIT_REACHED = "SELF_DELETION_LIMIT_REACHED";

/** Exact message for the 6th sign-up attempt (tells the student to contact the admin). */
export const SELF_DELETION_LIMIT_MESSAGE =
  "You have used all 5 self-deletion re-registrations for this email and student ID. Please contact the admin.";

export class SelfDeletionError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "SelfDeletionError";
    this.code = code;
    this.status = status;
  }
}

/** Minimal query port, same shape as `register.server.ts` DbPort. */
export type SelfDeletionLedgerDbPort = {
  query: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
};

function toInt(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/**
 * How many cycles (and grants) an email + student ID pair has
 * consumed, on any connection (plain or transactional). Grants raise
 * the cap by one each; cycles consume it.
 *
 * `opts.previousUserId` (usage reads only): also count rows whose
 * `previous_user_id` is this user. After a deletion the profile's
 * email + student ID are the anonymized placeholder/tombstone, so
 * the pair lookup alone would miss the cycle just recorded — the
 * `previous_user_id` branch is what keeps the count visible on the
 * deleted profile. A row can never be counted twice: the OR counts
 * each row once, and a row's pair and its `previous_user_id` belong
 * to different accounts (the pair is the pre-deletion identity, the
 * previous user id is the deleted row itself).
 */
export async function getSelfDeletionUsage(
  db: SelfDeletionLedgerDbPort,
  emailNormalized: string,
  studentIdNormalized: string,
  opts: { previousUserId?: string } = {},
): Promise<{ cyclesUsed: number; extraGranted: number; cyclesRemaining: number }> {
  const previousUserId = opts.previousUserId?.trim() || null;
  const rows = previousUserId
    ? await db.query(
        `select
           count(*) filter (where cycle_no is not null)::int as cycles,
           count(*) filter (where cycle_no is null)::int as grants
         from student_self_deletion_cycles
         where (email_normalized = $1 and student_id_normalized = $2)
            or previous_user_id = $3`,
        [emailNormalized, studentIdNormalized, previousUserId],
      )
    : await db.query(
        `select
           count(*) filter (where cycle_no is not null)::int as cycles,
           count(*) filter (where cycle_no is null)::int as grants
         from student_self_deletion_cycles
         where email_normalized = $1 and student_id_normalized = $2`,
        [emailNormalized, studentIdNormalized],
      );
  const cyclesUsed = toInt(rows[0]?.cycles);
  const extraGranted = toInt(rows[0]?.grants);
  const cyclesRemaining = Math.max(
    0,
    SELF_DELETION_MAX_CYCLES + extraGranted - cyclesUsed,
  );
  return { cyclesUsed, extraGranted, cyclesRemaining };
}

/**
 * Whether a fresh registration submit for this pair must be refused
 * — the 6th sign-up attempt (admin approval required).
 *
 * The cycle is consumed AT DELETION, but the re-registration it
 * enables happens AFTER, so the 5th re-registration arrives when
 * `cyclesUsed` is already 5 and must still be allowed: refuse only
 * when MORE than 5 + granted cycles are recorded. (The deletion
 * gate in `recordSelfDeletionCycle` is the stricter one — it refuses
 * when `cyclesRemaining <= 0`, i.e. `cyclesUsed >= 5 + grants` —
 * because starting a 6th cycle is what must be prevented; this
 * function is the backstop for a 6th cycle recorded through another
 * path.)
 */
export function isFreshRegistrationBlockedBySelfDeletion(usage: {
  cyclesUsed: number;
  extraGranted: number;
}): boolean {
  return usage.cyclesUsed > SELF_DELETION_MAX_CYCLES + usage.extraGranted;
}

/**
 * Record the next cycle number, inside the caller's deletion
 * transaction. The caller must already have established eligibility
 * (active student profile).
 *
 * Throws `SelfDeletionError` 409 `SELF_DELETION_LIMIT_REACHED` when
 * the cap is reached — a student who already deleted 5 times cannot
 * delete again until an admin grants an extra cycle. The caller maps
 * a 23505 on the unique index (concurrent deletion) to a retryable
 * conflict.
 */
export async function recordSelfDeletionCycle(
  db: SelfDeletionLedgerDbPort,
  args: {
    emailNormalized: string;
    studentIdNormalized: string;
    previousUserId: string;
  },
): Promise<{ cycleNo: number; cyclesRemaining: number }> {
  const usage = await getSelfDeletionUsage(db, args.emailNormalized, args.studentIdNormalized);
  if (usage.cyclesRemaining <= 0) {
    throw new SelfDeletionError(
      SELF_DELETION_LIMIT_REACHED,
      409,
      SELF_DELETION_LIMIT_MESSAGE,
    );
  }
  const cycleNo = usage.cyclesUsed + 1;
  await db.query(
    `insert into student_self_deletion_cycles
       (id, email_normalized, student_id_normalized, previous_user_id, cycle_no, created_at)
     values ($1, $2, $3, $4, $5, now())`,
    [randomUUID(), args.emailNormalized, args.studentIdNormalized, args.previousUserId, cycleNo],
  );
  return {
    cycleNo,
    cyclesRemaining: usage.cyclesRemaining - 1,
  };
}

/**
 * Admin grant of ONE additional cycle (audited). The audit row is
 * written by the caller in the same transaction when a `tx` is
 * supplied; this function only inserts the grant row. Callers that
 * run it outside a transaction must write the audit row themselves
 * immediately afterwards — see `grantExtraSelfDeletionCycle`.
 */
export async function insertSelfDeletionGrant(
  db: SelfDeletionLedgerDbPort,
  args: {
    emailNormalized: string;
    studentIdNormalized: string;
    grantedBy: string;
    reason: string;
  },
): Promise<void> {
  await db.query(
    `insert into student_self_deletion_cycles
       (id, email_normalized, student_id_normalized, cycle_no, granted_by, granted_reason, created_at)
     values ($1, $2, $3, null, $4, $5, now())`,
    [randomUUID(), args.emailNormalized, args.studentIdNormalized, args.grantedBy, args.reason],
  );
}

/**
 * Platform-admin-only grant of one extra self-deletion cycle.
 * `deps.tx` runs the grant insert + audit row in one transaction;
 * without it the two writes run sequentially on `deps.db` (same
 * posture as the rest of the admin actions that take a plain db).
 * The pair need not currently be cap-blocked — a grant may be
 * issued in advance — but the reason is required, and the grant is
 * never anonymous: `granted_by` is the admin's user id.
 */
export async function grantExtraSelfDeletionCycle(
  adminUserId: string,
  args: { emailNormalized: string; studentIdNormalized: string; reason: string },
  deps: {
    db: SelfDeletionLedgerDbPort;
    isAdmin?: (userId: string) => Promise<boolean>;
    tx?: (fn: (db: SelfDeletionLedgerDbPort) => Promise<void>) => Promise<void>;
  },
): Promise<{ cyclesRemaining: number }> {
  const trimmedReason = args.reason.trim();
  if (!trimmedReason) {
    throw new SelfDeletionError(
      "REASON_REQUIRED",
      400,
      "A reason is required to grant an extra self-deletion cycle.",
    );
  }
  const email = args.emailNormalized.trim().toLowerCase();
  const studentId = args.studentIdNormalized.trim().toUpperCase();
  if (!email || !studentId) {
    throw new SelfDeletionError(
      "INVALID_INPUT",
      400,
      "An email and a student ID are required to grant an extra self-deletion cycle.",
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
    throw new SelfDeletionError(
      "FORBIDDEN",
      403,
      "Only the platform admin can grant an extra self-deletion cycle.",
    );
  }
  const run = deps.tx ?? (async (fn: (db: SelfDeletionLedgerDbPort) => Promise<void>) => fn(deps.db));
  await run(async (txDb) => {
    await insertSelfDeletionGrant(txDb, {
      emailNormalized: email,
      studentIdNormalized: studentId,
      grantedBy: adminUserId,
      reason: trimmedReason,
    });
    await txDb.query(
      `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       values ($1, 'self_deletion.grant_extra_cycle', null, 'self_deletion_cycle', $2, $3::jsonb, now())`,
      [
        adminUserId,
        `${email}|${studentId}`,
        JSON.stringify({
          emailNormalized: email,
          studentIdNormalized: studentId,
          reason: trimmedReason,
        }),
      ],
    );
  });
  return getSelfDeletionUsage(deps.db, email, studentId).then((u) => ({
    cyclesRemaining: u.cyclesRemaining,
  }));
}
