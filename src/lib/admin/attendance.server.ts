/**
 * Admin attendance oversight (read-only, no migration).
 *
 * Centralized attendance visibility for the platform admin (Master
 * Specification v1.1.2 §3F): per-course aggregates over the existing
 * `fac_attendance_sessions` / `fac_attendance_records` tables, plus a
 * per-course detail (sessions + per-student present/absent counts).
 * Faculty keep marking attendance in their own module
 * (`src/lib/faculty/services/attendance.ts`); this surface only
 * READS — it never creates, edits, cancels, or reopens a session, and
 * it never recomputes marks sheets.
 *
 * AUTH: `platform_admin` ONLY (the `university_moderator` role was
 * removed by migration 0034). The role is read from `admin_roles`,
 * never from a client flag (same rule as `requireAdmin` in
 * `./review.server.ts` / `./suspend.server.ts`).
 *
 * ATTENDANCE MATH: a session counts as HELD or CANCELLED from
 * `fac_attendance_sessions.status`. Present/absent counts come only
 * from records of HELD sessions — a CANCELLED session has no
 * attendance to count, and a record written before a cancellation
 * must not inflate the rate. `attendancePct` is
 * present / (present + absent), null when a course has no records
 * yet (a course with sessions but no marks yet is "no data", not 0%).
 *
 * TESTABILITY: this module takes an injectable `{ db }` port and
 * imports only relative modules, so the `node:test` suite drives it
 * with a real throwaway PGLite DB and never needs a live database
 * (same pattern as `./suspend.server.ts`).
 */
import type { DbPort } from "../registration/register.server.ts";
export type { DbPort } from "../registration/register.server.ts";

/** 403 — the caller is signed in but holds no (sufficient) admin role. */
export class AdminForbiddenError extends Error {
  readonly status = 403;
  constructor(message = "Forbidden: a platform admin role is required.") {
    super(message);
    this.name = "AdminForbiddenError";
  }
}

export type AdminAttendanceDeps = {
  db?: DbPort;
};

export interface AdminAttendanceFilters {
  /** Restrict to one section course (the detail view's course). */
  sectionCourseId?: string;
  /** Inclusive session-date bounds, YYYY-MM-DD. */
  from?: string;
  to?: string;
  /** Page size, default 50, clamped to 1–100. */
  limit?: number;
  /** Page offset, default 0. */
  offset?: number;
}

export interface AdminAttendanceCourseRow {
  sectionCourseId: string;
  courseCode: string;
  courseTitle: string;
  batchLabel: string;
  sectionLabel: string;
  facultyName: string | null;
  facultyDesignation: string | null;
  facultyDepartment: string | null;
  facultyApprovalStatus: string | null;
  active: boolean;
  sessionsHeld: number;
  sessionsCancelled: number;
  recordsTotal: number;
  presentCount: number;
  absentCount: number;
  /** present / (present + absent); null when the course has no records. */
  attendancePct: number | null;
  lastSessionDate: string | null;
}

export interface AdminAttendanceTotals {
  courses: number;
  sessionsHeld: number;
  sessionsCancelled: number;
  recordsTotal: number;
  presentCount: number;
  absentCount: number;
  attendancePct: number | null;
}

export interface AdminAttendanceOverview {
  total: number;
  courses: AdminAttendanceCourseRow[];
  totals: AdminAttendanceTotals;
}

export interface AdminAttendanceSessionRow {
  sessionId: string;
  sessionDate: string;
  status: "HELD" | "CANCELLED";
  cancelReason: string | null;
  presentCount: number;
  absentCount: number;
}

export interface AdminAttendanceStudentRow {
  studentRef: string;
  studentName: string | null;
  studentId: string | null;
  presentCount: number;
  absentCount: number;
  attendancePct: number | null;
}

export interface AdminAttendanceCourseDetail {
  course: AdminAttendanceCourseRow;
  sessions: AdminAttendanceSessionRow[];
  students: AdminAttendanceStudentRow[];
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

function toInt(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

function toPct(present: number, absent: number): number | null {
  const total = present + absent;
  return total === 0 ? null : present / total;
}

function normalizeFilters(
  filters: AdminAttendanceFilters,
): { course: string | null; from: string | null; to: string | null; limit: number; offset: number } {
  const from = filters.from?.trim() || null;
  const to = filters.to?.trim() || null;
  if (from !== null && !ISO_DATE.test(from)) {
    throw new Error("INVALID_INPUT: from must be a YYYY-MM-DD date.");
  }
  if (to !== null && !ISO_DATE.test(to)) {
    throw new Error("INVALID_INPUT: to must be a YYYY-MM-DD date.");
  }
  if (from !== null && to !== null && from > to) {
    throw new Error("INVALID_INPUT: from must not be after to.");
  }
  const limit = Math.min(100, Math.max(1, Math.trunc(filters.limit ?? 50) || 50));
  const offset = Math.max(0, Math.trunc(filters.offset ?? 0) || 0);
  return {
    course: filters.sectionCourseId?.trim() || null,
    from,
    to,
    limit,
    offset,
  };
}

async function resolveDb(deps: AdminAttendanceDeps): Promise<DbPort> {
  if (deps.db) return deps.db;
  const { getSql } = await import("../db.ts");
  const sql = await getSql();
  return {
    query: async (text, params = []) => sql.query(text, params),
  };
}

async function requirePlatformAdmin(db: DbPort, userId: string): Promise<void> {
  const rows = await db.query(
    `select role from admin_roles where user_id = $1 limit 1`,
    [userId],
  );
  const row = rows[0];
  if (!row || String(row.role) !== "platform_admin") {
    throw new AdminForbiddenError(
      "Forbidden: attendance oversight is available to a platform admin only.",
    );
  }
}

function mapCourseRow(r: Record<string, unknown>): AdminAttendanceCourseRow {
  const present = toInt(r.present_count);
  const absent = toInt(r.absent_count);
  return {
    sectionCourseId: String(r.section_course_id),
    courseCode: String(r.course_code),
    courseTitle: String(r.course_title),
    batchLabel: String(r.batch_label),
    sectionLabel: String(r.section_label),
    facultyName: (r.faculty_name as string | null) ?? null,
    facultyDesignation: (r.faculty_designation as string | null) ?? null,
    facultyDepartment: (r.faculty_department as string | null) ?? null,
    facultyApprovalStatus: (r.faculty_approval_status as string | null) ?? null,
    active: r.active === true,
    sessionsHeld: toInt(r.sessions_held),
    sessionsCancelled: toInt(r.sessions_cancelled),
    recordsTotal: toInt(r.records_total),
    presentCount: present,
    absentCount: absent,
    attendancePct: toPct(present, absent),
    lastSessionDate: (r.last_session_date as string | null) ?? null,
  };
}

/**
 * Per-course attendance aggregates, ordered by course then
 * batch/section. Courses with no sessions at all still appear (all
 * counts zero, `attendancePct` null) — an empty state, not an
 * omission: the admin must see a course that has never held a class.
 */
export async function getAdminAttendanceOverviewImpl(
  adminUserId: string,
  filters: AdminAttendanceFilters = {},
  deps: AdminAttendanceDeps = {},
): Promise<AdminAttendanceOverview> {
  const db = await resolveDb(deps);
  await requirePlatformAdmin(db, adminUserId);
  const f = normalizeFilters(filters);
  const counted = await db.query(
    `select count(*)::int as n from fac_section_courses sc
      where ($1::text is null or sc.id = $1)`,
    [f.course],
  );
  const total = toInt(counted[0]?.n);
  const rows = await db.query(
    `select
       sc.id as section_course_id, sc.course_code, sc.course_title,
       sc.batch_label, sc.section_label, sc.active,
       fp.designation as faculty_designation, fp.department as faculty_department,
       fp.approval_status as faculty_approval_status,
       u.name as faculty_name,
       count(distinct case when s.status = 'HELD' then s.id end)::int as sessions_held,
       count(distinct case when s.status = 'CANCELLED' then s.id end)::int as sessions_cancelled,
       count(r.id)::int as records_total,
       count(case when r.status = 'PRESENT' then 1 end)::int as present_count,
       count(case when r.status = 'ABSENT' then 1 end)::int as absent_count,
       max(s.session_date) as last_session_date
       from fac_section_courses sc
       left join fac_faculty_profiles fp on fp.id = sc.faculty_profile_id
       left join "user" u on u.id = fp.user_id
       left join fac_attendance_sessions s
         on s.section_course_id = sc.id
        and ($2::text is null or s.session_date >= $2)
        and ($3::text is null or s.session_date <= $3)
       left join fac_attendance_records r
         on r.session_id = s.id and s.status = 'HELD'
      where ($1::text is null or sc.id = $1)
      group by sc.id, sc.course_code, sc.course_title, sc.batch_label,
        sc.section_label, sc.active, fp.designation, fp.department,
        fp.approval_status, u.name
      order by sc.course_code, sc.batch_label, sc.section_label
      limit $4 offset $5`,
    [f.course, f.from, f.to, f.limit, f.offset],
  );
  const courses = rows.map(mapCourseRow);
  const present = courses.reduce((a, c) => a + c.presentCount, 0);
  const absent = courses.reduce((a, c) => a + c.absentCount, 0);
  return {
    total,
    courses,
    totals: {
      courses: total,
      sessionsHeld: courses.reduce((a, c) => a + c.sessionsHeld, 0),
      sessionsCancelled: courses.reduce((a, c) => a + c.sessionsCancelled, 0),
      recordsTotal: courses.reduce((a, c) => a + c.recordsTotal, 0),
      presentCount: present,
      absentCount: absent,
      attendancePct: toPct(present, absent),
    },
  };
}

/**
 * One course in detail: its aggregate row (same shape as the
 * overview), its sessions newest-first with per-session present/absent
 * counts, and a per-student present/absent summary over HELD sessions
 * in the date range. 404 (`NOT_FOUND`) for an unknown course id.
 */
export async function getAdminAttendanceCourseImpl(
  adminUserId: string,
  sectionCourseId: string,
  filters: AdminAttendanceFilters = {},
  deps: AdminAttendanceDeps = {},
): Promise<AdminAttendanceCourseDetail> {
  const db = await resolveDb(deps);
  await requirePlatformAdmin(db, adminUserId);
  const f = normalizeFilters({ ...filters, sectionCourseId });
  const overview = await getAdminAttendanceOverviewImpl(
    adminUserId,
    { ...filters, sectionCourseId, limit: 1, offset: 0 },
    { db },
  );
  const course = overview.courses[0];
  if (!course) {
    throw new Error(`NOT_FOUND: no section course ${sectionCourseId}.`);
  }
  const sessionRows = await db.query(
    `select s.id as session_id, s.session_date, s.status, s.cancel_reason,
            count(case when r.status = 'PRESENT' then 1 end)::int as present_count,
            count(case when r.status = 'ABSENT' then 1 end)::int as absent_count
       from fac_attendance_sessions s
       left join fac_attendance_records r
         on r.session_id = s.id and s.status = 'HELD'
      where s.section_course_id = $1
        and ($2::text is null or s.session_date >= $2)
        and ($3::text is null or s.session_date <= $3)
      group by s.id, s.session_date, s.status, s.cancel_reason
      order by s.session_date desc
      limit $4 offset $5`,
    [sectionCourseId, f.from, f.to, f.limit, f.offset],
  );
  const sessions: AdminAttendanceSessionRow[] = sessionRows.map((r) => ({
    sessionId: String(r.session_id),
    sessionDate: String(r.session_date),
    status: String(r.status) === "CANCELLED" ? "CANCELLED" : "HELD",
    cancelReason: (r.cancel_reason as string | null) ?? null,
    presentCount: toInt(r.present_count),
    absentCount: toInt(r.absent_count),
  }));
  const studentRows = await db.query(
    `select r.student_ref, u.name as student_name, sp.student_id as student_id,
            count(case when r.status = 'PRESENT' then 1 end)::int as present_count,
            count(case when r.status = 'ABSENT' then 1 end)::int as absent_count
       from fac_attendance_records r
       join fac_attendance_sessions s on s.id = r.session_id and s.status = 'HELD'
       left join "user" u on u.id = r.student_ref
       left join student_profiles sp on sp.user_id = r.student_ref
      where s.section_course_id = $1
        and ($2::text is null or s.session_date >= $2)
        and ($3::text is null or s.session_date <= $3)
      group by r.student_ref, u.name, sp.student_id
      order by u.name nulls last, r.student_ref`,
    [sectionCourseId, f.from, f.to],
  );
  const students: AdminAttendanceStudentRow[] = studentRows.map((r) => {
    const present = toInt(r.present_count);
    const absent = toInt(r.absent_count);
    return {
      studentRef: String(r.student_ref),
      studentName: (r.student_name as string | null) ?? null,
      studentId: (r.student_id as string | null) ?? null,
      presentCount: present,
      absentCount: absent,
      attendancePct: toPct(present, absent),
    };
  });
  return { course, sessions, students };
}
