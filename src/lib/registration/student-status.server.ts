/**
 * Live student-status check (SEC-33, server-only).
 *
 * Student server functions must not trust the profile status snapshotted
 * anywhere else: a suspended student keeps a valid session until it
 * expires, and the route gates (`src/lib/auth/session-gate.ts`) only
 * redirect page navigation — a direct server-function call would still
 * reach the implementation. `requireActiveStudent` reads the CURRENT
 * `student_profiles.status` from the database on every call and throws
 * 403 when it is `suspended`.
 *
 * SCOPE — what this covers, and what it deliberately does not:
 * - Covered: the student actions in this workflow — viewing their own
 *   ID images (`./student-images.server.ts`) and resubmitting a rejected
 *   application (`./resubmit.server.ts`). Document recovery already
 *   refuses suspended accounts in `guardRecoverableInTransaction`
 *   (`./document-recovery.server.ts` — 409 `RECOVERY_NOT_ALLOWED`),
 *   for both upload and retry, so it needs no second check here.
 * - NOT covered: the verification-status reads (`./verification-status.
 *   server.ts`, by token or session). Those are read-only lookups of the
 *   caller's OWN status, and the verification page renders its
 *   "account suspended" notice from them — blocking the read would hide
 *   the very state the student needs to see.
 * - The status only ever becomes `suspended` through the admin suspend
 *   operation (`@/lib/admin/suspend.server.ts`); nothing else in the
 *   codebase writes it.
 *
 * A missing profile row does NOT block: every registered student has one,
 * so a missing row is a data inconsistency, not a suspension — and the
 * recovery guard treats a null status the same way. Only an explicit
 * `suspended` value refuses.
 */
import type { DbPort } from "./register.server.ts";
export type { DbPort } from "./register.server.ts";

/** 403 — the student's profile is `suspended`. */
export const ACCOUNT_SUSPENDED = "ACCOUNT_SUSPENDED";
export const ACCOUNT_SUSPENDED_MESSAGE =
  "This account is suspended. Please contact the university admin.";

export class StudentSuspendedError extends Error {
  readonly status = 403;
  readonly code = ACCOUNT_SUSPENDED;
  constructor() {
    super(ACCOUNT_SUSPENDED_MESSAGE);
    this.name = "StudentSuspendedError";
  }
}

/**
 * Throw 403 `ACCOUNT_SUSPENDED` when the student's CURRENT profile
 * status is `suspended`; otherwise resolve. `db` is the caller's port —
 * inside a transaction, pass the transaction's port so the read sees
 * the same snapshot as the surrounding guards.
 */
export async function requireActiveStudent(
  userId: string,
  db: DbPort,
): Promise<void> {
  const rows = await db.query(
    `select status from student_profiles where user_id = $1 limit 1`,
    [userId],
  );
  if (rows.length > 0 && String(rows[0].status) === "suspended") {
    throw new StudentSuspendedError();
  }
}
