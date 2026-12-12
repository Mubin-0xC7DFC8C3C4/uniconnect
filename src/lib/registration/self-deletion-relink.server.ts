/**
 * Re-linking preserved academic records after self-deletion +
 * re-registration (Part F, owner directive 2026-12-12; follows
 * migration 0047, no new migration needed).
 *
 * Self-deletion anonymizes the old `"user"` / `student_profiles`
 * rows in place and PRESERVES enrollments, result_records and
 * cgpa_records attached to the OLD user_id. Re-registration creates
 * a NEW user row, so without this step the returning student would
 * see none of their history.
 *
 * WHEN: only inside the activation transaction
 * (`verifyActivationOtp`), after the guarded profile/request
 * transitions to `active`. That point is reachable only after BOTH
 * proofs of identity have completed: admin ID review (approval
 * minted the activation link) and email ownership (the OTP just
 * verified). Nothing is linked at registration or approval time, so
 * a pending/rejected applicant never gains the preserved records.
 *
 * WHO: the deleted account(s) are located from the self-deletion
 * ledger (`student_self_deletion_cycles`, 0047) by the exact
 * normalized email + normalized student ID pair, via
 * `previous_user_id` — the deleted profile itself only carries
 * placeholders (tombstoned student_id, `deleted+…@invalid.local`
 * email), so the ledger is the only reliable pointer. The new
 * account's OTP-proven `"user".email` must equal its profile
 * `personal_email`, and the pair must match a ledger cycle row
 * (grant rows never link). A mismatched email OR student ID finds
 * no cycle row and links nothing. As a backstop the previous
 * account must still be in its anonymized state (profile status
 * 'deleted', placeholder email) — records are never pulled from a
 * live account.
 *
 * WHAT: enrollments, result_records and cgpa_records move
 * old → new by updating `student_user_id` only; every other column
 * (grades, publication state, enrollment status, timestamps other
 * than `updated_at`) is untouched. Result rows additionally must
 * carry a `student_id_raw` that normalizes to the same student ID,
 * so a record attached to the old account under a different roll
 * number is never moved.
 *
 * CONFLICTS: if the new account already holds a row with the same
 * identity key — enrollment (course_offering_id), result
 * (course, semester, session, status, attempt_no; NULLS NOT
 * DISTINCT, mirroring `result_records_identity_key`), CGPA
 * (session, semester) — the preserved row is LEFT on the old
 * account (parked for admin resolution) and counted as skipped.
 * Nothing is ever overwritten or deleted, and a conflict never
 * blocks activation: the new account's own row is already the
 * visible one.
 *
 * IDEMPOTENCY: moved rows no longer sit under the old user_id, so
 * a second run moves nothing; the audit row is written only when
 * something moved, or when rows were skipped and no earlier
 * re-link audit exists for the new account. Multiple prior cycles
 * (delete → return → delete → return) are processed oldest-first;
 * later cycles' rows that collide with already-moved rows are
 * skipped as conflicts.
 *
 * AUDIT: one `student.self_deletion.records_relinked` row in the
 * same transaction, metadata = ids + cycle numbers + counts only
 * (Q-005: no name, email or student ID in audit metadata). If this
 * step throws, the whole activation transaction rolls back and the
 * OTP remains usable for a retry.
 */
import type { DbPort } from "./register.server.ts";
import { normalizeStudentId } from "./normalize-student-id.ts";

export const SELF_DELETION_RECORDS_RELINKED_ACTION =
  "student.self_deletion.records_relinked";

export interface SelfDeletionRelinkResult {
  /** Deleted account ids whose preserved records were considered. */
  previousUserIds: string[];
  enrollmentsRelinked: number;
  enrollmentsSkipped: number;
  resultsRelinked: number;
  resultsSkipped: number;
  cgpaRelinked: number;
  cgpaSkipped: number;
}

const EMPTY: SelfDeletionRelinkResult = {
  previousUserIds: [],
  enrollmentsRelinked: 0,
  enrollmentsSkipped: 0,
  resultsRelinked: 0,
  resultsSkipped: 0,
  cgpaRelinked: 0,
  cgpaSkipped: 0,
};

function asStr(value: unknown): string {
  return value === null || value === undefined ? "" : String(value);
}

async function countRemaining(
  tx: DbPort,
  table: "enrollments" | "result_records" | "cgpa_records",
  previousUserId: string,
): Promise<number> {
  const rows = await tx.query(
    `select count(*)::int as n from ${table} where student_user_id = $1`,
    [previousUserId],
  );
  return Number(rows[0]?.n ?? 0);
}

/**
 * Move preserved academic records from the deleted account(s) for
 * this email + student ID pair to `newUserId`. Must be called
 * inside a transaction (`tx`) — the caller owns commit/rollback.
 * The new profile must already be `active` (activation just
 * completed); otherwise this is a no-op.
 */
export async function relinkPreservedRecordsAfterSelfDeletion(
  tx: DbPort,
  newUserId: string,
): Promise<SelfDeletionRelinkResult> {
  const identityRows = await tx.query(
    `select u.email as user_email, sp.personal_email as personal_email,
            sp.student_id as student_id, sp.status as status
       from "user" u
       join student_profiles sp on sp.user_id = u.id
      where u.id = $1
      limit 1
      for update of sp`,
    [newUserId],
  );
  const identity = identityRows[0];
  if (!identity || asStr(identity.status) !== "active") return { ...EMPTY };
  const emailNormalized = asStr(identity.user_email).trim().toLowerCase();
  const personalEmailNormalized = asStr(identity.personal_email).trim().toLowerCase();
  const studentIdNormalized = normalizeStudentId(asStr(identity.student_id));
  // The OTP proved ownership of "user".email; the ledger pair was
  // keyed by the profile's personal_email at deletion. Both must be
  // the same address, or the identity is not the verified owner.
  if (!emailNormalized || emailNormalized !== personalEmailNormalized || !studentIdNormalized) {
    return { ...EMPTY };
  }

  const cycleRows = await tx.query(
    `select c.previous_user_id as previous_user_id, c.cycle_no as cycle_no
       from student_self_deletion_cycles c
       join "user" ou on ou.id = c.previous_user_id
       join student_profiles op on op.user_id = c.previous_user_id
      where c.email_normalized = $1
        and c.student_id_normalized = $2
        and c.cycle_no is not null
        and c.previous_user_id is not null
        and c.previous_user_id <> $3
        and op.status = 'deleted'
        and ou.email like 'deleted+%@invalid.local'
      order by c.cycle_no asc
      for update of c`,
    [emailNormalized, studentIdNormalized, newUserId],
  );
  if (cycleRows.length === 0) return { ...EMPTY };

  const result: SelfDeletionRelinkResult = { ...EMPTY, previousUserIds: [] };
  const cycleNos: number[] = [];

  for (const cycle of cycleRows) {
    const previousUserId = asStr(cycle.previous_user_id);
    if (!previousUserId || result.previousUserIds.includes(previousUserId)) continue;
    result.previousUserIds.push(previousUserId);
    cycleNos.push(Number(cycle.cycle_no));

    const enrollments = await tx.query(
      `update enrollments e
          set student_user_id = $1, updated_at = now()
        where e.student_user_id = $2
          and not exists (
            select 1 from enrollments n
             where n.student_user_id = $1
               and n.course_offering_id = e.course_offering_id
          )
        returning e.id`,
      [newUserId, previousUserId],
    );
    result.enrollmentsRelinked += enrollments.length;
    result.enrollmentsSkipped += await countRemaining(tx, "enrollments", previousUserId);

    const results = await tx.query(
      `update result_records r
          set student_user_id = $1, updated_at = now()
        where r.student_user_id = $2
          and upper(regexp_replace(r.student_id_raw, '[[:space:]-]', '', 'g')) = $3
          and not exists (
            select 1 from result_records n
             where n.student_user_id = $1
               and n.course_id is not distinct from r.course_id
               and n.semester_id is not distinct from r.semester_id
               and n.academic_session_id is not distinct from r.academic_session_id
               and n.status = r.status
               and n.attempt_no = r.attempt_no
          )
        returning r.id`,
      [newUserId, previousUserId, studentIdNormalized],
    );
    result.resultsRelinked += results.length;
    result.resultsSkipped += await countRemaining(tx, "result_records", previousUserId);

    const cgpa = await tx.query(
      `update cgpa_records g
          set student_user_id = $1, updated_at = now()
        where g.student_user_id = $2
          and not exists (
            select 1 from cgpa_records n
             where n.student_user_id = $1
               and n.academic_session_id = g.academic_session_id
               and n.semester_id is not distinct from g.semester_id
          )
        returning g.id`,
      [newUserId, previousUserId],
    );
    result.cgpaRelinked += cgpa.length;
    result.cgpaSkipped += await countRemaining(tx, "cgpa_records", previousUserId);
  }

  const moved =
    result.enrollmentsRelinked + result.resultsRelinked + result.cgpaRelinked;
  const skipped =
    result.enrollmentsSkipped + result.resultsSkipped + result.cgpaSkipped;
  if (moved === 0 && skipped === 0) return result;
  if (moved === 0) {
    // Nothing moved, only conflicts parked: audit once, so an
    // idempotent re-run does not stack duplicate audit rows.
    const prior = await tx.query(
      `select id from audit_logs
        where action = $1 and target_user_id = $2 limit 1`,
      [SELF_DELETION_RECORDS_RELINKED_ACTION, newUserId],
    );
    if (prior.length > 0) return result;
  }

  await tx.query(
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
     values ($1, 'student.self_deletion.records_relinked', $1, 'user', $1, $2::jsonb, $3)`,
    [
      newUserId,
      JSON.stringify({
        // Q-005: ids + cycle numbers + counts only — no name,
        // email or student ID in audit metadata.
        previousUserIds: result.previousUserIds,
        cycleNos,
        enrollmentsRelinked: result.enrollmentsRelinked,
        enrollmentsSkipped: result.enrollmentsSkipped,
        resultsRelinked: result.resultsRelinked,
        resultsSkipped: result.resultsSkipped,
        cgpaRelinked: result.cgpaRelinked,
        cgpaSkipped: result.cgpaSkipped,
      }),
      new Date().toISOString(),
    ],
  );
  return result;
}
