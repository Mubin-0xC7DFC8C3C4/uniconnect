/**
 * Enrollment writer (Phase 2a: A6).
 *
 * Enrollments are the AUTHORITATIVE source of academic identity (A5):
 * routine, results, attendance rosters and notifications all read
 * them. This module is the only writer besides the approval
 * transaction in `./review.server.ts` (which inlines the same insert
 * as a CTE so the enrollment lands atomically with the decision —
 * a separate call there would be a second transaction and could not
 * share the decision's atomicity).
 *
 * The writer uses only relative imports so `node:test` can import it
 * directly (same rule as the registration core). Callers authorize:
 * `createEnrollmentImpl` requires an admin role; the pure `create*`
 * helpers take a `DbPort` and assume the caller already checked.
 *
 * Rules:
 * - An enrollment is one (student, offering) row. The offering
 *   determines the batch + section (copied onto the row for the
 *   batch/section roster queries); the caller never supplies a
 *   batch/section that disagrees with the offering.
 * - `createEnrollmentsForBatchSection` enrols the student in EVERY
 *   offering of that batch + section in the resolved session — the
 *   ACTIVE session by default, or (owner flow: department + batch +
 *   section auto-determines the routine, no manual enrolment) the
 *   session carrying the current routine version for that batch +
 *   section, else the latest non-closed session with offerings for
 *   it, else the active session; the seeded routine session is
 *   `draft` until both routine and result publish, so enrolment must
 *   not wait for `active`. A batch + section takes its courses
 *   together, and the attendance roster is batch + section-wide (§2
 *   of the Phase 1 final update). When no session resolves, or no
 *   offering exists for the batch + section, nothing is invented:
 *   the result reports zero created and the caller flags "enrolment
 *   pending" (D-10 default).
 * - `ensureSelfEnrollment` is the self-service form of the same
 *   resolution, called when an active student loads their dashboard
 *   or completion status: already-enrolled students are skipped,
 *   unresolved / missing selections are swallowed (logged), and an
 *   `enrollment.auto_resolved` audit row is written only when rows
 *   were actually created.
 * - Re-running is safe: the `(student_user_id, course_offering_id)`
 *   unique index is the backstop (`ON CONFLICT DO NOTHING`), so an
 *   already-enrolled student is a no-op, not an error.
 * - Profile status is NOT required to be `active` here: the approval
 *   transaction creates the enrollment while the profile is still
 *   `pending_review` (activation comes later). Routine / results /
 *   attendance still gate on `active` at read time, so an enrollment
 *   before activation is harmless.
 * - Nothing is ever deleted by this module. Dropping a student is a
 *   separate admin action (out of scope for Phase 2a).
 */
import { randomUUID } from "node:crypto";
import { getSql } from "../db.ts";
import { readOrResolveAcademicSelection } from "../registration/academic-options.server.ts";
import { RegistrationError, type DbPort } from "../registration/register.server.ts";
import { isAdminRole, type AdminRole } from "./review-decisions.ts";

export class EnrollmentError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "EnrollmentError";
    this.code = code;
    this.status = status;
  }
}

/** Read the caller's admin role from the DB. Throws 403 when there is none. */
export async function requireEnrollmentAdmin(
  userId: string,
): Promise<{ role: AdminRole; university: string | null }> {
  const sql = await getSql();
  return requireEnrollmentAdminOn(
    { query: async (text, params = []) => sql.query(text, params) },
    userId,
  );
}

/** `requireEnrollmentAdmin` on an injected port (tests / impls that already hold one). */
export async function requireEnrollmentAdminOn(
  db: DbPort,
  userId: string,
): Promise<{ role: AdminRole; university: string | null }> {
  const rows = await db.query(
    `select role, university from admin_roles where user_id = $1 limit 1`,
    [userId],
  );
  const row = (rows[0] ?? null) as unknown as {
    role: string;
    university: string | null;
  } | null;
  if (!row || !isAdminRole(row.role)) {
    throw new EnrollmentError("FORBIDDEN", 403, "Forbidden: an admin role is required.");
  }
  return { role: row.role, university: row.university ?? null };
}


/** Typed read over the non-generic `DbPort.query` (register.server.ts:223). */
async function queryRows<T extends Record<string, unknown>>(
  port: DbPort,
  text: string,
  params: unknown[] = [],
): Promise<T[]> {
  return (await port.query(text, params)) as T[];
}

export interface CreateEnrollmentInput {
  studentUserId: string;
  courseOfferingId: string;
}

export interface CreateEnrollmentResult {
  enrollmentId: string | null;
  /** True when the row already existed (idempotent re-run). */
  alreadyEnrolled: boolean;
  batchId: string;
  sectionId: string;
}

/**
 * Enrol one student in one offering. The batch + section are copied
 * from the offering row — never taken from the caller.
 */
export async function createEnrollment(
  db: DbPort,
  input: CreateEnrollmentInput,
): Promise<CreateEnrollmentResult> {
  const offerings = await queryRows<{
    id: string;
    batch_id: string;
    section_id: string;
  }>(db,
    `select id, batch_id, section_id from course_offerings where id = $1 limit 1`,
    [input.courseOfferingId],
  );
  const offering = offerings[0];
  if (!offering) {
    throw new EnrollmentError(
      "NOT_FOUND",
      404,
      "Course offering not found.",
    );
  }
  const students = await queryRows<{ user_id: string }>(db,
    `select user_id from student_profiles where user_id = $1 limit 1`,
    [input.studentUserId],
  );
  if (students.length === 0) {
    throw new EnrollmentError("NOT_FOUND", 404, "Student not found.");
  }
  const rows = await queryRows<{ id: string }>(db,
    `insert into enrollments (id, student_user_id, course_offering_id, batch_id, section_id)
     values ($1, $2, $3, $4, $5)
     on conflict (student_user_id, course_offering_id) do nothing
     returning id`,
    [
      randomUUID(),
      input.studentUserId,
      input.courseOfferingId,
      offering.batch_id,
      offering.section_id,
    ],
  );
  if (rows.length === 0) {
    const existing = await queryRows<{ id: string }>(db,
      `select id from enrollments where student_user_id = $1 and course_offering_id = $2 limit 1`,
      [input.studentUserId, input.courseOfferingId],
    );
    return {
      enrollmentId: existing[0] ? String(existing[0].id) : null,
      alreadyEnrolled: true,
      batchId: String(offering.batch_id),
      sectionId: String(offering.section_id),
    };
  }
  return {
    enrollmentId: String(rows[0].id),
    alreadyEnrolled: false,
    batchId: String(offering.batch_id),
    sectionId: String(offering.section_id),
  };
}

export interface CreateEnrollmentsForBatchSectionInput {
  studentUserId: string;
  batchId: string;
  sectionId: string;
  /**
   * Which session's offerings to enrol into.
   *
   * - `"active"` (default, the historical behaviour): the ACTIVE
   *   session only. The approval transaction's post-decision path
   *   keeps this, so approval semantics do not change.
   * - `"current_routine_or_latest"`: the session that carries the
   *   CURRENT published routine version for this batch + section,
   *   else the latest non-closed session that has offerings for this
   *   batch + section, else the active session. This is the owner
   *   flow (department + batch + section auto-determines the
   *   routine): the seeded routine session stays `draft` until BOTH
   *   routine and result are published, so enrolment must not wait
   *   for `active` or the student would have no routine. Used by
   *   `ensureSelfEnrollment`, the admin manual resolve, and the
   *   student's own completion submit.
   */
  sessionSelection?: "active" | "current_routine_or_latest";
}

export interface CreateEnrollmentsForBatchSectionResult {
  /** Offering ids newly enrolled in (already-enrolled offerings are not listed). */
  createdOfferingIds: string[];
  /** Offering ids the student was already enrolled in. */
  alreadyEnrolledOfferingIds: string[];
  /**
   * True when no session could be resolved at all (in `"active"` mode:
   * no ACTIVE academic session; in `"current_routine_or_latest"` mode:
   * no current-routine session, no non-closed session with offerings
   * for the batch + section, and no active session), so no offering
   * could be resolved.
   */
  noActiveSession: boolean;
  /** The session the offerings were taken from (null when none resolved). */
  sessionId: string | null;
  /** That session's status (`draft` / `upcoming` / `active`), when resolved. */
  sessionStatus: string | null;
}

/**
 * Resolve the session to enrol a batch + section into, per
 * `sessionSelection` above. Returns null when nothing resolves —
 * never invents a session.
 */
async function resolveEnrollmentSession(
  db: DbPort,
  input: CreateEnrollmentsForBatchSectionInput,
): Promise<{ id: string; status: string } | null> {
  if (input.sessionSelection === "current_routine_or_latest") {
    // 1. The session with the current routine version for this
    //    batch + section (entries linked by 0026 version id, or by
    //    the shared upload when the version link is NULL — the same
    //    fallback the faculty routine read uses), provided that
    //    session actually has schedulable offerings to enrol into.
    const routineSessions = await queryRows<{ id: string; status: string }>(db,
      `select sess.id, sess.status
         from routine_versions rv
         join academic_sessions sess on sess.id = rv.academic_session_id
        where rv.is_current
          and exists (
            select 1 from routine_entries re
             where (re.routine_version_id = rv.id
                    or (re.routine_version_id is null
                        and re.routine_upload_id = rv.routine_upload_id))
               and re.batch_id = $1 and re.section_id = $2
               and re.match_status <> 'removed'
          )
          and exists (
            select 1 from course_offerings o
             where o.academic_session_id = sess.id
               and o.batch_id = $1 and o.section_id = $2
               and o.status in ('scheduled', 'active')
          )
        order by rv.published_at desc
        limit 1`,
      [input.batchId, input.sectionId],
    );
    if (routineSessions.length > 0) {
      return { id: String(routineSessions[0].id), status: String(routineSessions[0].status) };
    }
    // 2. The latest non-closed session with offerings for this
    //    batch + section (the seeded-but-not-yet-published case; a
    //    closed term is never enrolled into).
    const latest = await queryRows<{ id: string; status: string }>(db,
      `select sess.id, sess.status
         from academic_sessions sess
        where sess.status <> 'closed'
          and exists (
            select 1 from course_offerings o
             where o.academic_session_id = sess.id
               and o.batch_id = $1 and o.section_id = $2
               and o.status in ('scheduled', 'active')
          )
        order by sess.year desc,
                 case sess.term when 'Autumn' then 3 when 'Summer' then 2 else 1 end desc,
                 sess.created_at desc
        limit 1`,
      [input.batchId, input.sectionId],
    );
    if (latest.length > 0) {
      return { id: String(latest[0].id), status: String(latest[0].status) };
    }
    // 3. Fall through to the active session below.
  }
  const sessions = await queryRows<{ id: string; status: string }>(db,
    `select id, status from academic_sessions where status = 'active' limit 1`,
  );
  if (sessions.length === 0) return null;
  return { id: String(sessions[0].id), status: String(sessions[0].status) };
}

/**
 * Enrol a student in every offering of a batch + section in the
 * resolved session (ACTIVE by default — see `sessionSelection`).
 * Returns the created ids; when nothing could be resolved (no
 * session, or no offerings for the batch + section) it returns empty
 * lists — the caller flags "enrolment pending" and creates the
 * enrollment when the offering is created. Never invents an
 * offering, a session, or a row. Idempotent: re-running reports the
 * already-enrolled offerings instead of duplicating them.
 */
export async function createEnrollmentsForBatchSection(
  db: DbPort,
  input: CreateEnrollmentsForBatchSectionInput,
): Promise<CreateEnrollmentsForBatchSectionResult> {
  const session = await resolveEnrollmentSession(db, input);
  if (!session) {
    return {
      createdOfferingIds: [],
      alreadyEnrolledOfferingIds: [],
      noActiveSession: true,
      sessionId: null,
      sessionStatus: null,
    };
  }
  const offerings = await queryRows<{ id: string }>(db,
    `select id from course_offerings
      where academic_session_id = $1 and batch_id = $2 and section_id = $3
        and status in ('scheduled', 'active')
      order by id`,
    [session.id, input.batchId, input.sectionId],
  );
  const created: string[] = [];
  const already: string[] = [];
  for (const offering of offerings) {
    const result = await createEnrollment(db, {
      studentUserId: input.studentUserId,
      courseOfferingId: String(offering.id),
    });
    if (result.alreadyEnrolled) already.push(String(offering.id));
    else created.push(String(offering.id));
  }
  return {
    createdOfferingIds: created,
    alreadyEnrolledOfferingIds: already,
    noActiveSession: false,
    sessionId: session.id,
    sessionStatus: session.status,
  };
}

/**
 * Admin-guarded single-enrollment writer (the standalone admin action;
 * the approval transaction in `./review.server.ts` uses the CTE form
 * instead — see the header note). Audited as `enrollment.created`.
 */
export async function createEnrollmentImpl(
  input: CreateEnrollmentInput,
  adminUserId: string,
): Promise<CreateEnrollmentResult> {
  await requireEnrollmentAdmin(adminUserId);
  const sql = await getSql();
  const db: DbPort = {
    query: async (text, params = []) => sql.query(text, params),
  };
  const result = await createEnrollment(db, input);
  if (!result.alreadyEnrolled) {
    await sql.query(
      `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       values ($1, 'enrollment.created', $2, 'course_offering', $3, $4::jsonb, now())`,
      [
        adminUserId,
        input.studentUserId,
        input.courseOfferingId,
        JSON.stringify({ batchId: result.batchId, sectionId: result.sectionId }),
      ],
    );
  }
  return result;
}

export interface PendingPlacementItem {
  studentUserId: string;
  studentName: string;
  studentId: string;
  profileStatus: string;
  /**
   * The batch / section the student would enrol into: the stored ids
   * for a resolved selection, the matched ids for a pending free-text
   * selection that now matches configured rows, or null when the
   * pending values match nothing yet (the student is still listed —
   * an unresolvable student must be visible, not silently absent).
   */
  batchId: string | null;
  sectionId: string | null;
  batchName: string | null;
  sectionName: string | null;
  departmentName: string | null;
  reason: PendingPlacementReason;
  /** Schedulable offerings of this batch + section in non-closed sessions that could place the student. */
  activeOfferingCount: number;
  latestApplicationAt: string | null;
  /** Whether the on-file selection is the resolved id shape or the pending free-text shape. */
  selectionKind: "resolved" | "pending";
  /** The pending free-text values on file (null for a resolved selection). */
  pendingSelection: { departmentName: string; batchNo: number; sectionName: string } | null;
  /**
   * False only for a pending selection whose department / batch /
   * section matches no configured row yet — "Resolve enrolment"
   * would 409 until the university configures that structure (or the
   * application is corrected). The reason then reads `no_offerings`
   * (or `no_active_session` when no session is active either):
   * nothing can place the student yet.
   */
  selectionResolvable: boolean;
}

/**
 * Why a student is pending placement (derived, never stored):
 * - `unresolved` — schedulable (`scheduled`/`active`) offerings
 *   exist for the (matched) batch + section in a non-closed session,
 *   but the student has no enrollment in them yet;
 * - `no_active_session` — nothing can place the student and no
 *   ACTIVE session exists either;
 * - `no_offerings` — an active session exists, but nothing can place
 *   the student yet (no schedulable offering for this batch +
 *   section, or a pending free-text selection matching no configured
 *   rows — see `selectionResolvable`).
 */
export type PendingPlacementReason =
  | "no_active_session"
  | "no_offerings"
  | "unresolved";

export interface ListPendingPlacementsResult {
  total: number;
  items: PendingPlacementItem[];
}

export interface ListPendingPlacementsFilters {
  reason?: "all" | PendingPlacementReason;
  limit?: number;
  offset?: number;
}

/**
 * The pending-placement queue (Admin-visible; no migration).
 *
 * A student is pending placement when their LATEST application
 * record carries a batch + section (`academic_selection` — the same
 * source `resolvePendingEnrollment` reads) and they hold NO
 * enrollment in a non-closed session. Both selection shapes count:
 * the resolved id shape, and the PENDING free-text shape collected
 * at sign-up while nothing was configured — including pending values
 * that match NO configured row yet, so an unresolvable student is
 * visible in the queue (with `selectionResolvable: false`) instead
 * of silently absent. The reason is derived, never stored:
 *
 * - `unresolved` — schedulable offerings exist for the (matched)
 *   batch + section and the student simply has no enrollment in
 *   them yet; the existing "Resolve enrolment" action places them
 *   (into the current-routine session when that is where the
 *   offerings live — see `createEnrollmentsForBatchSection`);
 * - `no_active_session` — nothing can place the student and no
 *   ACTIVE session exists either;
 * - `no_offerings` — an active session exists but nothing can place
 *   the student yet: no schedulable offering for this batch +
 *   section, or a pending selection that matches no configured
 *   department / batch / section — the admin configures that
 *   structure first, resolving now would be a no-op / 409.
 *
 * Only `active` / `pending_review` profiles appear (rejected and
 * suspended students are never placed — same gate as
 * `resolvePendingEnrollmentImpl`). A student enrolled in a
 * non-closed session (active, or the draft session carrying the
 * current routine) is placed and never appears; an enrollment only
 * in a CLOSED session is stale and the student stays listed. The
 * list is ordered oldest application first: the longest-waiting
 * student is the one the admin should place first.
 *
 * The caller authorizes (admin-only); this pure helper takes an
 * injected `DbPort` in `deps` and assumes the caller already checked
 * when `deps.db` is given directly — `listPendingPlacementsImpl`
 * checks itself, like `resolvePendingEnrollmentImpl`.
 */
export async function listPendingPlacementsImpl(
  adminUserId: string,
  filters: ListPendingPlacementsFilters = {},
  deps: { db?: DbPort } = {},
): Promise<ListPendingPlacementsResult> {
  const db: DbPort =
    deps.db ??
    (await (async (): Promise<DbPort> => {
      const sql = await getSql();
      return { query: async (text, params = []) => sql.query(text, params) };
    })());
  await requireEnrollmentAdminOn(db, adminUserId);
  const reason = filters.reason ?? "all";
  if (reason !== "all" && reason !== "no_active_session" && reason !== "no_offerings" && reason !== "unresolved") {
    throw new EnrollmentError("INVALID_INPUT", 400, "Unknown pending-placement reason filter.");
  }
  const limit = Math.min(100, Math.max(1, Math.trunc(filters.limit ?? 50) || 50));
  const offset = Math.max(0, Math.trunc(filters.offset ?? 0) || 0);
  // Pending-shape matching mirrors `resolvePendingAcademicSelection`
  // exactly (department by code-or-name, batch by number under that
  // department, section by name under that batch; all
  // case-insensitive) so the queue never promises a resolution the
  // resolver would refuse. Lateral limit-1 joins keep one row per
  // student even if names repeat.
  const cte = `
    with latest as (
      select distinct on (vr.user_id) vr.user_id, vr.academic_selection, vr.submitted_at
        from verification_requests vr
       order by vr.user_id, vr.submitted_at desc
    ),
    candidates as (
      select
        sp.user_id, sp.full_name, sp.student_id, sp.status as profile_status,
        case when is_pending then 'pending' else 'resolved' end as selection_kind,
        pending_department, pending_batch_no, pending_section,
        eff_batch_id as batch_id, eff_section_id as section_id,
        coalesce(b.name, case when is_pending then 'Batch ' || pending_batch_no end) as batch_name,
        coalesce(s.name, pending_section) as section_name,
        coalesce(d.name, pending_department) as department_name,
        (not is_pending or (matched_department_id is not null
                            and matched_batch_id is not null
                            and matched_section_id is not null)) as selection_resolvable,
        l.submitted_at as latest_application_at,
        exists(select 1 from academic_sessions a where a.status = 'active') as has_active_session,
        (select count(*)::int from course_offerings o
          join academic_sessions a on a.id = o.academic_session_id and a.status <> 'closed'
         where o.batch_id = eff_batch_id
           and o.section_id = eff_section_id
           and o.status in ('scheduled', 'active')) as active_offering_count
        from (
          select
            sp2.*, l2.academic_selection, l2.submitted_at,
            (l2.academic_selection ->> 'pending' = 'true'
             and l2.academic_selection ->> 'departmentId' is null
             and l2.academic_selection ->> 'batchId' is null
             and l2.academic_selection ->> 'sectionId' is null) as is_pending,
            l2.academic_selection ->> 'departmentName' as pending_department,
            case when l2.academic_selection ->> 'batchNo' ~ '^[0-9]+$'
                 then (l2.academic_selection ->> 'batchNo')::int end as pending_batch_no,
            l2.academic_selection ->> 'sectionName' as pending_section,
            md.id as matched_department_id,
            mb.id as matched_batch_id,
            ms.id as matched_section_id,
            coalesce(l2.academic_selection ->> 'batchId', mb.id) as eff_batch_id,
            coalesce(l2.academic_selection ->> 'sectionId', ms.id) as eff_section_id
            from student_profiles sp2
            join latest l2 on l2.user_id = sp2.user_id
            left join lateral (
              select dep.id from departments dep
               where l2.academic_selection ->> 'pending' = 'true'
                 and (upper(btrim(dep.code)) = upper(btrim(l2.academic_selection ->> 'departmentName'))
                      or upper(btrim(dep.name)) = upper(btrim(l2.academic_selection ->> 'departmentName')))
               limit 1
            ) md on true
            left join lateral (
              select bat.id from batches bat
                join programs prog on prog.id = bat.program_id
               where prog.department_id = md.id
                 and l2.academic_selection ->> 'batchNo' ~ '^[0-9]+$'
                 and bat.batch_no = (l2.academic_selection ->> 'batchNo')::int
               limit 1
            ) mb on true
            left join lateral (
              select sec.id from sections sec
               where sec.batch_id = mb.id
                 and upper(btrim(sec.name)) = upper(btrim(l2.academic_selection ->> 'sectionName'))
               limit 1
            ) ms on true
        ) sp
        join latest l on l.user_id = sp.user_id
        left join batches b on b.id = eff_batch_id
        left join sections s on s.id = eff_section_id
        left join programs p on p.id = b.program_id
        left join departments d on d.id = coalesce(
          l.academic_selection ->> 'departmentId', p.department_id, matched_department_id)
       where sp.status in ('active', 'pending_review')
         and (
           (l.academic_selection ->> 'departmentId' is not null
            and l.academic_selection ->> 'batchId' is not null
            and l.academic_selection ->> 'sectionId' is not null)
           or (is_pending
               and pending_department is not null
               and pending_batch_no is not null
               and pending_section is not null)
         )
         and not exists (
           select 1 from enrollments e
           join course_offerings o on o.id = e.course_offering_id
           join academic_sessions a on a.id = o.academic_session_id and a.status <> 'closed'
          where e.student_user_id = sp.user_id
         )
    )`;
  const reasonWhere = `where ($1::text = 'all'
       or ($1 = 'unresolved' and active_offering_count > 0)
       or ($1 = 'no_active_session' and active_offering_count = 0 and not has_active_session)
       or ($1 = 'no_offerings' and active_offering_count = 0 and has_active_session))`;
  const counted = await queryRows<{ n: number }>(db,
    `${cte} select count(*)::int as n from candidates ${reasonWhere}`,
    [reason],
  );
  const rows = await queryRows<{
    user_id: string;
    full_name: string;
    student_id: string;
    profile_status: string;
    selection_kind: string;
    pending_department: string | null;
    pending_batch_no: number | null;
    pending_section: string | null;
    batch_id: string | null;
    section_id: string | null;
    batch_name: string | null;
    section_name: string | null;
    department_name: string | null;
    selection_resolvable: boolean;
    has_active_session: boolean;
    active_offering_count: number;
    latest_application_at: string | null;
  }>(db,
    `${cte}
     select user_id, full_name, student_id, profile_status, selection_kind,
            pending_department, pending_batch_no, pending_section,
            batch_id, section_id, batch_name, section_name, department_name,
            selection_resolvable, has_active_session,
            active_offering_count, latest_application_at
       from candidates ${reasonWhere}
      order by latest_application_at asc nulls last, user_id
      limit $2 offset $3`,
    [reason, limit, offset],
  );
  return {
    total: toInt(counted[0]?.n),
    items: rows.map((r) => ({
      studentUserId: String(r.user_id),
      studentName: String(r.full_name),
      studentId: String(r.student_id),
      profileStatus: String(r.profile_status),
      batchId: (r.batch_id as string | null) ?? null,
      sectionId: (r.section_id as string | null) ?? null,
      batchName: (r.batch_name as string | null) ?? null,
      sectionName: (r.section_name as string | null) ?? null,
      departmentName: (r.department_name as string | null) ?? null,
      reason: (
        Number(r.active_offering_count) > 0
          ? "unresolved"
          : !r.has_active_session
            ? "no_active_session"
            : "no_offerings"
      ) as PendingPlacementReason,
      activeOfferingCount: toInt(r.active_offering_count),
      latestApplicationAt: (r.latest_application_at as string | null) ?? null,
      selectionKind: (r.selection_kind === "pending" ? "pending" : "resolved") as
        | "resolved"
        | "pending",
      pendingSelection:
        r.selection_kind === "pending"
          ? {
              departmentName: String(r.pending_department ?? ""),
              batchNo: toInt(r.pending_batch_no),
              sectionName: String(r.pending_section ?? ""),
            }
          : null,
      selectionResolvable: r.selection_resolvable === true,
    })),
  };
}

function toInt(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

export interface ResolvePendingEnrollmentResult {
  studentUserId: string;
  batchId: string;
  sectionId: string;
  /** Offering ids newly enrolled in by this resolution. */
  createdOfferingIds: string[];
  /** Offering ids the student was already enrolled in. */
  alreadyEnrolledOfferingIds: string[];
  /**
   * True when the student still has no enrollment after the attempt
   * (no offering for the batch + section in any resolvable session
   * yet) — the admin tries again when the offering
   * is created. False when at least one enrollment exists now.
   */
  enrollmentPending: boolean;
  /** The session the offerings were taken from (null when none resolved). */
  sessionId: string | null;
  /** That session's status (`draft` / `upcoming` / `active`), when resolved. */
  sessionStatus: string | null;
}

/**
 * Resolve a pending enrollment for one student (Phase 2F: D-10
 * admin action).
 *
 * Reads the batch + section from the student's LATEST application
 * record (`verification_requests.academic_selection` — the same
 * source the approval transaction enrols from, so a self-completion
 * submission and a signup selection resolve identically), then
 * enrols via `createEnrollmentsForBatchSection` — one row per
 * offering of that batch + section in the session carrying the
 * current routine for it (else the latest non-closed session with
 * offerings, else the active session), `ON CONFLICT DO NOTHING`. Nothing is invented: with no stored
 * selection this is a 404 (the admin assigns placement another way
 * — the standalone `createEnrollmentImpl` — or the student completes
 * it); with no offering yet it reports zero created and the pending
 * flag stays true.
 *
 * Part 2: a PENDING free-text selection (collected at sign-up while
 * the university had not configured academic rows) is resolved
 * against the NOW-configured rows first (`readOrResolveAcademicSelection`
 * — the resolved shape is persisted on the application record, so
 * the next read is a plain resolved selection). When the pending
 * values match no configured rows yet, this is a 409
 * `UNRESOLVED_SELECTION` naming the unmatched part — the admin
 * configures that department/batch/section (or corrects the
 * application) and tries again. Enrollment stays authoritative: the
 * pending values are only the initial values, never a bypass.
 *
 * The caller authorizes (admin-only) and audits; this pure helper
 * takes a `DbPort` and assumes the caller already checked.
 */
export async function resolvePendingEnrollment(
  db: DbPort,
  input: { studentUserId: string },
): Promise<ResolvePendingEnrollmentResult> {
  const students = await queryRows<{ user_id: string }>(db,
    `select user_id from student_profiles where user_id = $1 limit 1`,
    [input.studentUserId],
  );
  if (students.length === 0) {
    throw new EnrollmentError("NOT_FOUND", 404, "Student not found.");
  }
  let selection: Awaited<ReturnType<typeof readOrResolveAcademicSelection>>;
  try {
    selection = await readOrResolveAcademicSelection(db, input.studentUserId);
  } catch (err) {
    // The pending values match no configured rows yet — report which
    // part is missing (the resolver's message names it) instead of
    // the generic "no selection": the admin knows what to configure.
    if (err instanceof RegistrationError) {
      throw new EnrollmentError("UNRESOLVED_SELECTION", 409, err.message);
    }
    throw err;
  }
  if (!selection) {
    throw new EnrollmentError(
      "NO_SELECTION",
      404,
      "No batch and section on file for this student — the application predates academic selection, or the student has not completed it yet.",
    );
  }
  const created = await createEnrollmentsForBatchSection(db, {
    studentUserId: input.studentUserId,
    batchId: selection.batchId,
    sectionId: selection.sectionId,
    // Owner flow: enrol into the session carrying the current
    // routine for this batch + section (which may still be `draft`),
    // else the latest non-closed session with offerings, else active.
    sessionSelection: "current_routine_or_latest",
  });
  return {
    studentUserId: input.studentUserId,
    batchId: selection.batchId,
    sectionId: selection.sectionId,
    createdOfferingIds: created.createdOfferingIds,
    alreadyEnrolledOfferingIds: created.alreadyEnrolledOfferingIds,
    enrollmentPending:
      created.createdOfferingIds.length === 0 &&
      created.alreadyEnrolledOfferingIds.length === 0,
    sessionId: created.sessionId,
    sessionStatus: created.sessionStatus,
  };
}

/**
 * Admin-guarded pending-enrollment resolution (the action behind the
 * review-detail / Students "Resolve enrolment" button). Audited as
 * `enrollment.resolved` with the outcome (created / already /
 * still-pending), so a resolution that creates nothing is still
 * traceable. The profile status IS gated: only `active` or
 * `pending_review` students resolve. `pending_review` covers
 * approved-but-not-yet-activated students (their enrollment
 * predates activation by design — the approval transaction creates
 * it while the profile is still `pending_review`); an undecided
 * application resolving early is equally harmless (every consumer
 * gates on `active`). Rejected and suspended students are refused:
 * their lifecycle is untouched by placement resolution.
 */
export async function resolvePendingEnrollmentImpl(
  input: { studentUserId: string },
  adminUserId: string,
  deps: { db?: DbPort } = {},
): Promise<ResolvePendingEnrollmentResult> {
  const db: DbPort =
    deps.db ??
    (await (async (): Promise<DbPort> => {
      const sql = await getSql();
      return { query: async (text, params = []) => sql.query(text, params) };
    })());
  await requireEnrollmentAdminOn(db, adminUserId);
  const profiles = await queryRows<{ status: string }>(db,
    `select status from student_profiles where user_id = $1 limit 1`,
    [input.studentUserId],
  );
  const status = profiles[0] ? String(profiles[0].status) : null;
  if (status !== "active" && status !== "pending_review") {
    throw new EnrollmentError(
      "NOT_RESOLVABLE",
      409,
      "Only an active or approved (pending activation) student can have a pending enrolment resolved.",
    );
  }
  const result = await resolvePendingEnrollment(db, input);
  await db.query(
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
     values ($1, 'enrollment.resolved', $2, 'student_profile', $2, $3::jsonb, now())`,
    [
      adminUserId,
      input.studentUserId,
      JSON.stringify({
        batchId: result.batchId,
        sectionId: result.sectionId,
        createdOfferingIds: result.createdOfferingIds,
        alreadyEnrolledOfferingIds: result.alreadyEnrolledOfferingIds,
        enrollmentPending: result.enrollmentPending,
        sessionId: result.sessionId,
        sessionStatus: result.sessionStatus,
      }),
    ],
  );
  return result;
}

export interface EnsureSelfEnrollmentResult {
  /**
   * - `already_enrolled` — the student already holds an enrollment;
   *   nothing was read or written beyond that check.
   * - `resolved` — enrollments were created by this call (audited).
   * - `pending` — a selection is on file but no offering could be
   *   resolved yet; the student stays pending placement.
   * - `skipped` — not an active/approved profile, no selection on
   *   file, or a pending selection matching no configured rows yet
   *   (logged, never thrown — a dashboard load must not fail because
   *   the university has not seeded the structure).
   */
  status: "already_enrolled" | "resolved" | "pending" | "skipped";
  createdOfferingIds: string[];
  sessionId: string | null;
  sessionStatus: string | null;
}

/**
 * Self-service enrolment (owner flow: a student's department + batch
 * + section auto-determines their routine — there is no manual
 * enrolment step). Called at the start of the student dashboard and
 * academic-completion-status loads, so a student approved before the
 * academic structure / routine was seeded is enrolled on their first
 * load after seeding, with no admin click.
 *
 * Wraps `resolvePendingEnrollment` (which resolves a pending
 * free-text selection against the now-configured rows, persists the
 * resolved shape, and enrols into the current-routine session) with
 * the self-service guards:
 * - only an `active` profile, or an approved-but-not-yet-activated
 *   one (`pending_review` profile whose latest application is
 *   approved), is ever enrolled — pending / rejected / suspended
 *   lifecycles are untouched;
 * - a student who already holds any enrollment is skipped outright
 *   (idempotent; placement changes stay an admin action);
 * - an unresolved pending selection or a missing selection is
 *   swallowed and logged, never thrown into the page load;
 * - `enrollment.auto_resolved` is audited ONLY when rows were
 *   actually created by this call.
 */
export async function ensureSelfEnrollment(
  db: DbPort,
  userId: string,
): Promise<EnsureSelfEnrollmentResult> {
  const skipped: EnsureSelfEnrollmentResult = {
    status: "skipped",
    createdOfferingIds: [],
    sessionId: null,
    sessionStatus: null,
  };
  const profiles = await queryRows<{ status: string; latest_request_status: string | null }>(db,
    `select sp.status,
            (select vr.status from verification_requests vr
              where vr.user_id = sp.user_id
              order by vr.submitted_at desc limit 1) as latest_request_status
       from student_profiles sp
      where sp.user_id = $1 limit 1`,
    [userId],
  );
  const profile = profiles[0];
  if (!profile) return skipped;
  const profileStatus = String(profile.status);
  const approved =
    profileStatus === "active" ||
    (profileStatus === "pending_review" &&
      (profile.latest_request_status === "approved" ||
        profile.latest_request_status === "active"));
  if (!approved) return skipped;

  const existing = await queryRows<{ n: number }>(db,
    `select count(*)::int as n from enrollments where student_user_id = $1`,
    [userId],
  );
  if (toInt(existing[0]?.n) > 0) {
    return { status: "already_enrolled", createdOfferingIds: [], sessionId: null, sessionStatus: null };
  }

  let result: ResolvePendingEnrollmentResult;
  try {
    result = await resolvePendingEnrollment(db, { studentUserId: userId });
  } catch (err) {
    if (
      err instanceof EnrollmentError &&
      (err.code === "UNRESOLVED_SELECTION" || err.code === "NO_SELECTION" || err.code === "NOT_FOUND")
    ) {
      console.error(
        `[enrollment] self-enrolment skipped for ${userId}: ${err.code} — ${err.message}`,
      );
      return skipped;
    }
    throw err;
  }

  if (result.createdOfferingIds.length > 0) {
    await db.query(
      `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       values ($1, 'enrollment.auto_resolved', $1, 'student_profile', $1, $2::jsonb, now())`,
      [
        userId,
        JSON.stringify({
          batchId: result.batchId,
          sectionId: result.sectionId,
          createdOfferingIds: result.createdOfferingIds,
          sessionId: result.sessionId,
          sessionStatus: result.sessionStatus,
        }),
      ],
    );
    return {
      status: "resolved",
      createdOfferingIds: result.createdOfferingIds,
      sessionId: result.sessionId,
      sessionStatus: result.sessionStatus,
    };
  }
  return {
    status: result.enrollmentPending ? "pending" : "already_enrolled",
    createdOfferingIds: [],
    sessionId: result.sessionId,
    sessionStatus: result.sessionStatus,
  };
}
