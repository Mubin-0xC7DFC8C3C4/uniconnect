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
 *   offering of that batch + section in the ACTIVE academic session —
 *   a batch + section takes its courses together, and the attendance
 *   roster is batch + section-wide (§2 of the Phase 1 final update).
 *   When no active session exists, or no offering exists for the
 *   batch + section, nothing is invented: the result reports zero
 *   created and the caller flags "enrolment pending" (D-10 default).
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
}

export interface CreateEnrollmentsForBatchSectionResult {
  /** Offering ids newly enrolled in (already-enrolled offerings are not listed). */
  createdOfferingIds: string[];
  /** Offering ids the student was already enrolled in. */
  alreadyEnrolledOfferingIds: string[];
  /** True when no ACTIVE academic session exists, so no offering could be resolved. */
  noActiveSession: boolean;
}

/**
 * Enrol a student in every offering of a batch + section in the
 * ACTIVE academic session. Returns the created ids; when nothing
 * could be resolved (no active session, or no offerings for the
 * batch + section) it returns empty lists — the caller flags
 * "enrolment pending" and creates the enrollment when the offering
 * is created. Never invents an offering, a session, or a row.
 */
export async function createEnrollmentsForBatchSection(
  db: DbPort,
  input: CreateEnrollmentsForBatchSectionInput,
): Promise<CreateEnrollmentsForBatchSectionResult> {
  const sessions = await queryRows<{ id: string }>(db,
    `select id from academic_sessions where status = 'active' limit 1`,
  );
  if (sessions.length === 0) {
    return { createdOfferingIds: [], alreadyEnrolledOfferingIds: [], noActiveSession: true };
  }
  const sessionId = String(sessions[0].id);
  const offerings = await queryRows<{ id: string }>(db,
    `select id from course_offerings
      where academic_session_id = $1 and batch_id = $2 and section_id = $3
        and status in ('scheduled', 'active')
      order by id`,
    [sessionId, input.batchId, input.sectionId],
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
  return { createdOfferingIds: created, alreadyEnrolledOfferingIds: already, noActiveSession: false };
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
  batchId: string;
  sectionId: string;
  batchName: string | null;
  sectionName: string | null;
  departmentName: string | null;
  reason: PendingPlacementReason;
  /** Offerings of this batch + section in the ACTIVE session that could place the student. */
  activeOfferingCount: number;
  latestApplicationAt: string | null;
}

/**
 * Why a student is pending placement (derived, never stored):
 * - `no_active_session` — no ACTIVE session exists at all, so no
 *   offering could be resolved for anyone;
 * - `no_offerings` — an active session exists, but it has no
 *   schedulable (`scheduled`/`active`) offering for this batch +
 *   section;
 * - `unresolved` — offerings exist in the active session, but the
 *   student has no enrollment in them yet.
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
 * enrollment in the ACTIVE session. The reason is derived, never
 * stored:
 *
 * - `no_active_session` — no ACTIVE session exists, so no offering
 *   could be resolved for anyone;
 * - `no_offerings` — an active session exists but has no schedulable
 *   (`scheduled`/`active`) offering for this batch + section, so the
 *   admin must create the offering first — resolving now would be a
 *   no-op;
 * - `unresolved` — offerings exist and the student simply has no
 *   enrollment in them yet; the existing "Resolve enrolment" action
 *   places them.
 *
 * Only `active` / `pending_review` profiles appear (rejected and
 * suspended students are never placed — same gate as
 * `resolvePendingEnrollmentImpl`). A student with an enrollment in
 * the active session is placed and never appears. The list is
 * ordered oldest application first: the longest-waiting student is
 * the one the admin should place first.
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
  const cte = `
    with latest as (
      select distinct on (vr.user_id) vr.user_id, vr.academic_selection, vr.submitted_at
        from verification_requests vr
       order by vr.user_id, vr.submitted_at desc
    ),
    candidates as (
      select
        sp.user_id, sp.full_name, sp.student_id, sp.status as profile_status,
        l.academic_selection ->> 'batchId' as batch_id,
        l.academic_selection ->> 'sectionId' as section_id,
        b.name as batch_name, s.name as section_name, d.name as department_name,
        l.submitted_at as latest_application_at,
        exists(select 1 from academic_sessions a where a.status = 'active') as has_active_session,
        (select count(*)::int from course_offerings o
          join academic_sessions a on a.id = o.academic_session_id and a.status = 'active'
         where o.batch_id = (l.academic_selection ->> 'batchId')
           and o.section_id = (l.academic_selection ->> 'sectionId')
           and o.status in ('scheduled', 'active')) as active_offering_count
        from student_profiles sp
        join latest l on l.user_id = sp.user_id
        left join batches b on b.id = (l.academic_selection ->> 'batchId')
        left join sections s on s.id = (l.academic_selection ->> 'sectionId')
        left join programs p on p.id = b.program_id
        left join departments d on d.id = p.department_id
       where sp.status in ('active', 'pending_review')
         and l.academic_selection ->> 'departmentId' is not null
         and l.academic_selection ->> 'batchId' is not null
         and l.academic_selection ->> 'sectionId' is not null
         and not exists (
           select 1 from enrollments e
           join course_offerings o on o.id = e.course_offering_id
           join academic_sessions a on a.id = o.academic_session_id and a.status = 'active'
          where e.student_user_id = sp.user_id
         )
    )`;
  const reasonWhere = `where ($1::text = 'all'
       or ($1 = 'no_active_session' and not has_active_session)
       or ($1 = 'no_offerings' and has_active_session and active_offering_count = 0)
       or ($1 = 'unresolved' and active_offering_count > 0))`;
  const counted = await queryRows<{ n: number }>(db,
    `${cte} select count(*)::int as n from candidates ${reasonWhere}`,
    [reason],
  );
  const rows = await queryRows<{
    user_id: string;
    full_name: string;
    student_id: string;
    profile_status: string;
    batch_id: string;
    section_id: string;
    batch_name: string | null;
    section_name: string | null;
    department_name: string | null;
    has_active_session: boolean;
    active_offering_count: number;
    latest_application_at: string | null;
  }>(db,
    `${cte}
     select user_id, full_name, student_id, profile_status, batch_id, section_id,
            batch_name, section_name, department_name, has_active_session,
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
      batchId: String(r.batch_id),
      sectionId: String(r.section_id),
      batchName: (r.batch_name as string | null) ?? null,
      sectionName: (r.section_name as string | null) ?? null,
      departmentName: (r.department_name as string | null) ?? null,
      reason: (
        !r.has_active_session
          ? "no_active_session"
          : Number(r.active_offering_count) === 0
            ? "no_offerings"
            : "unresolved"
      ) as PendingPlacementReason,
      activeOfferingCount: toInt(r.active_offering_count),
      latestApplicationAt: (r.latest_application_at as string | null) ?? null,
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
   * (no offering for the batch + section in the active session yet,
   * or no active session) — the admin tries again when the offering
   * is created. False when at least one enrollment exists now.
   */
  enrollmentPending: boolean;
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
 * offering of that batch + section in the ACTIVE session,
 * `ON CONFLICT DO NOTHING`. Nothing is invented: with no stored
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
      }),
    ],
  );
  return result;
}
