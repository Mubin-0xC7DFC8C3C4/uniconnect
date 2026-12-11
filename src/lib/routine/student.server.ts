/**
 * Student routine — server implementation (Phase 2 Stage B).
 *
 * Access is enforced by construction: the function takes ONLY the
 * authenticated caller's `userId` (from `authMiddleware`) — there is no
 * student-id, batch or section parameter to manipulate. The routine
 * served is the CURRENT published `routine_versions` row for the
 * session of the student's own latest active enrollment, filtered to
 * that enrollment's batch + section. A student with no enrollment gets
 * an explicit empty result, never another student's timetable.
 */
import type { DbPort } from "../registration/register.server.ts";
import { requireActiveStudent } from "../registration/student-status.server.ts";

export type { DbPort };

async function resolveDb(deps: { db?: DbPort }): Promise<DbPort> {
  if (deps.db) return deps.db;
  const { getSql } = await import("../db.ts");
  const sql = await getSql();
  return { query: async (text, params = []) => sql.query(text, params) };
}

function toIso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return String(value);
}

export interface MyRoutineEntry {
  dayOfWeek: number;
  dayName: string;
  startTime: string;
  endTime: string;
  courseCode: string | null;
  courseTitle: string | null;
  room: string | null;
  facultyShortForm: string | null;
}

export interface MyRoutine {
  studentId: string | null;
  name: string | null;
  batchNo: number | null;
  section: string | null;
  sessionName: string | null;
  versionNo: number | null;
  publishedAt: string | null;
  entries: MyRoutineEntry[];
  enrolled: boolean;
}

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday"];

export async function getMyRoutineImpl(
  userId: string,
  deps: { db?: DbPort } = {},
): Promise<MyRoutine> {
  const db = await resolveDb(deps);
  // Defence in depth (SEC-33, H2 2026-11-30): the route gate only guards
  // page navigation — a direct server-function call must also refuse a
  // non-active student (stale session after rejection/suspension).
  await requireActiveStudent(userId, db);
  const profileRows = await db.query(
    `select full_name, student_id from student_profiles where user_id = $1 limit 1`,
    [userId],
  );
  const profile = profileRows[0];
  // Latest active enrollment determines batch/section/session.
  const enrollments = await db.query(
    `select e.batch_id, e.section_id, o.academic_session_id,
            b.batch_no, s.name as section_name, sess.name as session_name
     from enrollments e
     join course_offerings o on o.id = e.course_offering_id
     left join batches b on b.id = e.batch_id
     left join sections s on s.id = e.section_id
     left join academic_sessions sess on sess.id = o.academic_session_id
     where e.student_user_id = $1 and e.status = 'enrolled'
     order by e.enrolled_at desc limit 1`,
    [userId],
  );
  const enrollment = enrollments[0];
  if (!enrollment) {
    return {
      studentId: profile ? String(profile.student_id) : null,
      name: profile ? String(profile.full_name) : null,
      batchNo: null,
      section: null,
      sessionName: null,
      versionNo: null,
      publishedAt: null,
      entries: [],
      enrolled: false,
    };
  }
  const sessionId = String(enrollment.academic_session_id);
  const versions = await db.query(
    `select rv.version_no, rv.published_at, rv.routine_upload_id
     from routine_versions rv
     where rv.academic_session_id = $1 and rv.is_current limit 1`,
    [sessionId],
  );
  const version = versions[0];
  if (!version) {
    return {
      studentId: profile ? String(profile.student_id) : null,
      name: profile ? String(profile.full_name) : null,
      batchNo: Number(enrollment.batch_no),
      section: (enrollment.section_name as string | null) ?? null,
      sessionName: (enrollment.session_name as string | null) ?? null,
      versionNo: null,
      publishedAt: null,
      entries: [],
      enrolled: true,
    };
  }
  const rows = await db.query(
    `select re.day_of_week, re.start_time, re.end_time, re.room,
            re.faculty_short_form_raw, c.code, c.title
     from routine_entries re
     left join course_offerings o on o.id = re.course_offering_id
     left join courses c on c.id = o.course_id
     where re.routine_upload_id = $1
       and re.batch_id = $2 and re.section_id = $3
       and re.match_status <> 'removed'
     order by re.day_of_week, re.start_time`,
    [String(version.routine_upload_id), String(enrollment.batch_id), String(enrollment.section_id)],
  );
  return {
    studentId: profile ? String(profile.student_id) : null,
    name: profile ? String(profile.full_name) : null,
    batchNo: Number(enrollment.batch_no),
    section: (enrollment.section_name as string | null) ?? null,
    sessionName: (enrollment.session_name as string | null) ?? null,
    versionNo: Number(version.version_no),
    publishedAt: toIso(version.published_at),
    entries: rows.map((r) => ({
      dayOfWeek: Number(r.day_of_week),
      dayName: DAY_NAMES[Number(r.day_of_week)] ?? "",
      startTime: String(r.start_time),
      endTime: String(r.end_time),
      courseCode: (r.code as string | null) ?? null,
      courseTitle: (r.title as string | null) ?? null,
      room: (r.room as string | null) ?? null,
      facultyShortForm: (r.faculty_short_form_raw as string | null) ?? null,
    })),
    enrolled: true,
  };
}
