/**
 * Admin suspend operation (SEC-33, server-only).
 *
 * Suspends an ACTIVE student: flips `student_profiles.status` to
 * `suspended`, writes an audit row and revokes the student's sessions,
 * in ONE statement (one CTE = one transaction, the same pattern
 * `decideApplicationImpl` in `./review.server.ts` uses — the status
 * guard in the UPDATE makes a concurrent second suspend a no-op that
 * is reported as `ALREADY_SUSPENDED`).
 *
 * Only an `active` student can be suspended: a pending applicant is
 * handled by rejecting their application, and a rejected applicant is
 * already out. There is deliberately NO unsuspend operation in this
 * module — re-activation is a separate owner decision (which statuses
 * it may restore, and whether it needs a fresh verification request),
 * not a silent inverse of this function.
 *
 * AUTH: the caller must hold an `admin_roles` row — the check reads the
 * role from the database, never from a client flag (same rule as
 * `requireAdmin` in `./review.server.ts`). A `university_moderator`
 * may only suspend students of their own university; a
 * `platform_admin` is unscoped. A suspended student is refused by the
 * live check (`requireActiveStudent` in
 * `@/lib/registration/student-status.server.ts`) on every student
 * server function call — the check refuses any non-`active` profile
 * and is wired into `getMyRoutineImpl`, `getMyResultsImpl` and the
 * notifications inbox functions — until their session expires; and
 * their sessions are revoked here, so the refusal is immediate.
 *
 * No email is sent: there is no suspension email template, and the
 * admin contacts the student out of band. No status token is revoked:
 * an active student has no live token (tokens die on terminal delivery
 * or at decision time).
 *
 * TESTABILITY: this module takes an injectable `{ db }` port (same
 * pattern as `./verification-status.server.ts`) and imports only
 * relative modules, so the `node:test` suite drives it with fakes and
 * never needs a live DB. `review.server.ts` cannot be imported under
 * plain `node --test` (it imports the `@/lib` alias), so the admin-role
 * read is mirrored here from `requireAdmin` — same SQL, same
 * `isAdminRole` / `isValidAdminScope` validation — rather than imported
 * from it. The two must stay in sync; the test pins the SQL text.
 *
 * SCHEMA (verified against `migrations/0002_registration.sql`):
 * - student_profiles(user_id, status, university, ...); status CHECK is
 *   ('pending_review','active','rejected','suspended').
 * - admin_roles(user_id, role, university, granted_by, granted_at).
 * - audit_logs(id, actor_user_id, action, target_user_id, target_type,
 *   target_id, metadata jsonb, ip_address, user_agent, created_at) —
 *   target_type is free text (no CHECK), so 'student_profile' is legal.
 * - "session"(id, "userId", ...) — Better Auth session table.
 */
import type { DbPort } from "../registration/register.server.ts";
export type { DbPort } from "../registration/register.server.ts";
import { isAdminRole, isValidAdminScope, type AdminRole } from "./review-decisions.ts";

/** 403 — the caller is signed in but holds no admin role. */
export class AdminForbiddenError extends Error {
  readonly status = 403;
  constructor() {
    super("Forbidden: an admin role is required.");
    this.name = "AdminForbiddenError";
  }
}

export type SuspendStudentInput = {
  /** The student to suspend (their `user_id`, never a request id). */
  userId: string;
  /** Optional reason, stored in the audit row (max 1000 chars). */
  reason?: string;
};

export type SuspendStudentResult = {
  userId: string;
  status: "suspended";
};

/** Max suspension-reason length, mirroring the decision-reason cap. */
export const MAX_SUSPEND_REASON_LENGTH = 1000;

async function resolveDb(deps: { db?: DbPort }): Promise<DbPort> {
  if (deps.db) return deps.db;
  const { getSql } = await import("../db.ts");
  const sql = await getSql();
  return {
    query: async (text, params = []) => sql.query(text, params),
  };
}

/**
 * Read the caller's admin role from the DB. Throws 403 when there is
 * none — mirrors `requireAdmin` in `./review.server.ts` (same SQL,
 * same validation; see the module header for why it is mirrored).
 */
async function requireAdminRole(
  db: DbPort,
  userId: string,
): Promise<{ role: AdminRole; university: string | null }> {
  const rows = await db.query(
    `select role, university from admin_roles where user_id = $1 limit 1`,
    [userId],
  );
  const row = rows[0];
  if (!row || !isAdminRole(row.role)) throw new AdminForbiddenError();
  const university = (row.university as string | null) ?? null;
  if (!isValidAdminScope(row.role, university)) throw new AdminForbiddenError();
  return { role: row.role, university };
}

/**
 * Suspend an active student.
 *
 * @throws `AdminForbiddenError` (403) when the caller holds no admin
 *   role, or a moderator suspends another university's student.
 * @throws `Error("STUDENT_NOT_FOUND: …")` when the target has no
 *   student profile.
 * @throws `Error("ALREADY_SUSPENDED: …")` when the target is already
 *   suspended (including a concurrent suspend that won the race).
 * @throws `Error("STUDENT_NOT_ACTIVE: …")` when the target is pending
 *   or rejected — suspend is for active students only.
 * @throws `Error("REASON_TOO_LONG: …")` when the reason exceeds 1000
 *   chars.
 */
export async function suspendStudentImpl(
  input: SuspendStudentInput,
  adminUserId: string,
  deps: { db?: DbPort } = {},
): Promise<SuspendStudentResult> {
  const db = await resolveDb(deps);
  const admin = await requireAdminRole(db, adminUserId);
  const reason = (input.reason ?? "").trim();
  if (reason.length > MAX_SUSPEND_REASON_LENGTH) {
    throw new Error(
      `REASON_TOO_LONG: Reason must be ${MAX_SUSPEND_REASON_LENGTH} characters or fewer.`,
    );
  }
  const targetRows = await db.query(
    `select user_id, status, university from student_profiles where user_id = $1 limit 1`,
    [input.userId],
  );
  const target = targetRows[0];
  if (!target) {
    throw new Error("STUDENT_NOT_FOUND: no student profile for this user.");
  }
  // Moderator scope is enforced here too — a moderator suspending
  // another university's student must fail even if they guessed the id.
  if (
    admin.role === "university_moderator" &&
    admin.university &&
    (target.university as string | null) !== admin.university
  ) {
    throw new AdminForbiddenError();
  }
  const currentStatus = String(target.status);
  if (currentStatus === "suspended") {
    throw new Error("ALREADY_SUSPENDED: this student is already suspended.");
  }
  if (currentStatus !== "active") {
    throw new Error(
      `STUDENT_NOT_ACTIVE: only an active student can be suspended (current status: ${currentStatus}).`,
    );
  }
  const metadata = JSON.stringify({
    reason: reason || null,
    previousStatus: currentStatus,
  });
  // ONE statement = ONE transaction: flip the profile (guarded so only
  // an `active` row moves), write the audit row, and revoke the
  // student's sessions — a suspended student keeps no live session.
  // The audit + session CTEs select from `suspended`, so they only
  // land if the flip commits, and a concurrent second suspend is a
  // no-op reported as ALREADY_SUSPENDED below.
  const suspended = await db.query(
    `with suspended as (
       update student_profiles
       set status = 'suspended', updated_at = now()
       where user_id = $1 and status = 'active'
       returning user_id, status
     ),
     audit as (
       insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       select $2, 'student.suspended', user_id, 'student_profile', user_id, $3::jsonb, now()
       from suspended
       returning id
     ),
     sessions_revoked as (
       delete from "session"
       where "userId" = (select user_id from suspended)
       returning "id"
     )
     select user_id, status from suspended`,
    [input.userId, adminUserId, metadata],
  );
  const done = suspended[0];
  if (!done) {
    throw new Error(
      "ALREADY_SUSPENDED: this student is already suspended (possibly by another admin).",
    );
  }
  return { userId: String(done.user_id), status: "suspended" };
}
