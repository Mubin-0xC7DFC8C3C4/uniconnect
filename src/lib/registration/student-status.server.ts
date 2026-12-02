/**
 * Live student-status check (SEC-33, server-only).
 *
 * Student server functions must not trust the profile status snapshotted
 * anywhere else: a suspended student keeps a valid session until it
 * expires, and the route gates (`src/lib/auth/session-gate.ts`) only
 * redirect page navigation — a direct server-function call would still
 * reach the implementation. `requireActiveStudent` reads the CURRENT
 * `student_profiles.status` from the database on every call and throws
 * 403 unless it is exactly `active`.
 *
 * RESTORED 2026-11-30 (security review, H2): the check used to refuse
 * only `suspended` and was never called from any student server
 * function, so a stale session (e.g. after rejection, before its
 * revocation lands, or after any missed revocation) could call student
 * RPCs. It now refuses every non-`active` status — `pending_review`,
 * `rejected`, `suspended` — and is wired into the student impls
 * (`getMyRoutineImpl`, `getMyResultsImpl`, `listNotifications`,
 * `markNotificationRead`). A missing profile row still does NOT block:
 * faculty (who have no student profile) read notifications through the
 * same inbox functions, and a missing row is a data inconsistency, not
 * a status — the route gate + sign-in denial cover those cases.
 *
 * SCOPE — what this covers, and what it deliberately does not:
 * - Covered: the student data impls above.
 * - NOT covered: the verification-status reads (`./verification-status.
 *   server.ts`, by token or session). Those are read-only lookups of the
 *   caller's OWN status, and the verification page renders its
 *   "account suspended" notice from them — blocking the read would hide
 *   the very state the student needs to see.
 * - The status only ever becomes `suspended` through the admin suspend
 *   operation (`@/lib/admin/suspend.server.ts`); nothing else in the
 *   codebase writes it.
 */
import type { DbPort } from "./register.server.ts";
export type { DbPort } from "./register.server.ts";

/** 403 — the student's profile is `suspended`. */
export const ACCOUNT_SUSPENDED = "ACCOUNT_SUSPENDED";
export const ACCOUNT_SUSPENDED_MESSAGE =
  "This account is suspended. Please contact the university admin.";

/** 403 — the student's profile exists but is not `active` (pending/rejected). */
export const ACCOUNT_NOT_ACTIVE = "ACCOUNT_NOT_ACTIVE";
export const ACCOUNT_NOT_ACTIVE_MESSAGE =
  "This account is not active yet. Please complete verification or contact the university admin.";

export class StudentSuspendedError extends Error {
  readonly status = 403;
  readonly code = ACCOUNT_SUSPENDED;
  constructor() {
    super(ACCOUNT_SUSPENDED_MESSAGE);
    this.name = "StudentSuspendedError";
  }
}

export class StudentNotActiveError extends Error {
  readonly status = 403;
  readonly code = ACCOUNT_NOT_ACTIVE;
  constructor() {
    super(ACCOUNT_NOT_ACTIVE_MESSAGE);
    this.name = "StudentNotActiveError";
  }
}

/**
 * Throw 403 unless the student's CURRENT profile status is exactly
 * `active`: `suspended` throws `StudentSuspendedError`
 * (`ACCOUNT_SUSPENDED`); any other non-`active` status throws
 * `StudentNotActiveError` (`ACCOUNT_NOT_ACTIVE`). A missing profile row
 * (or a row with no status value) does not block — see the header.
 * `db` is the caller's port — inside a transaction, pass the
 * transaction's port so the read sees the same snapshot as the
 * surrounding guards.
 */
export async function requireActiveStudent(
  userId: string,
  db: DbPort,
): Promise<void> {
  const rows = await db.query(
    `select status from student_profiles where user_id = $1 limit 1`,
    [userId],
  );
  if (rows.length === 0) return;
  const status = rows[0].status;
  if (status == null) return;
  if (String(status) === "suspended") {
    throw new StudentSuspendedError();
  }
  if (String(status) !== "active") {
    throw new StudentNotActiveError();
  }
}
