/**
 * Student attendance — read-only projection (Phase 2B).
 *
 * This is NOT a second attendance system. It projects the SAME
 * `fac_attendance_records` rows the faculty module writes
 * (`saveAttendance` / cancel / reopen), so a faculty correction
 * updates the student view immediately — there is nothing to sync.
 *
 * Access is enforced by construction, following `getMyResultsImpl`:
 * the function takes ONLY the authenticated caller's `userId` (from
 * `authMiddleware`) — there is no student-id, batch, or section
 * parameter to manipulate. A student sees only their own records:
 * the query binds `student_ref = $1` on the records join and the
 * enrollment EXISTS clause, so another student's rows can never be
 * returned. `requireActiveStudent` runs first.
 *
 * Query design (one query, aggregated in code):
 * - Courses: the section courses of the batch+sections the student is
 *   currently enrolled in (`enrollments.status = 'enrolled'`). This
 *   matches the roster rule (Investigation G26, Phase 1 §2): the
 *   roster is batch + section-wide, so a student takes every section
 *   course of their batch + section. Courses with no sessions held
 *   yet are still listed, with zero conducted.
 * - Course identity: `fac_section_courses` LEFT JOIN the linked
 *   offering (0022) → `courses`, preferring the canonical course
 *   code/title when linked and falling back to the section course's
 *   free text when unlinked (unlinked assignments keep working).
 * - Sessions: HELD sessions only. A cancelled session's preserved
 *   records are never counted as conducted, attended, or missed —
 *   the same rule the faculty matrix applies.
 * - A student enrolled after a session was saved has no record for
 *   it, so that session does not count for them (they were not
 *   enrolled when it was held).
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

export interface MyAttendanceCourse {
  sectionCourseId: string;
  courseCode: string;
  courseTitle: string;
  batch: string;
  section: string;
  totalConducted: number;
  attended: number;
  missed: number;
  /** Percentage attended, rounded half-up to 2 decimals; null when nothing was conducted yet. */
  percentage: number | null;
}

export interface MyAttendanceHistoryRow {
  date: string;
  courseCode: string;
  courseTitle: string;
  status: "PRESENT" | "LATE" | "ABSENT";
}

export interface MyAttendance {
  studentId: string | null;
  name: string | null;
  courses: MyAttendanceCourse[];
  /** Every HELD session the student has a record for, newest first. */
  history: MyAttendanceHistoryRow[];
}

export async function getMyAttendanceImpl(
  userId: string,
  deps: { db?: DbPort } = {},
): Promise<MyAttendance> {
  const db = await resolveDb(deps);
  // Defence in depth (SEC-33): refuse a non-active student on direct
  // server-function calls, not just page navigation.
  await requireActiveStudent(userId, db);
  const profileRows = await db.query(
    `select full_name, student_id from student_profiles where user_id = $1 limit 1`,
    [userId],
  );
  const profile = profileRows[0];
  const rows = await db.query(
    `select sc.id as section_course_id,
            coalesce(c.code, sc.course_code) as course_code,
            coalesce(c.title, sc.course_title) as course_title,
            sc.batch_label, sc.section_label,
            s.session_date, r.status
       from fac_section_courses sc
       left join course_offerings co on co.id = sc.course_offering_id
       left join courses c on c.id = co.course_id
       left join fac_attendance_sessions s on s.section_course_id = sc.id and s.status = 'HELD'
       left join fac_attendance_records r on r.session_id = s.id and r.student_ref = $1
      where sc.active = true
        and exists (select 1 from enrollments e
                     where e.student_user_id = $1 and e.status = 'enrolled'
                       and e.batch_id = sc.batch_ref and e.section_id = sc.section_ref)
      order by course_code, s.session_date`,
    [userId],
  );
  const byCourse = new Map<string, MyAttendanceCourse>();
  const history: MyAttendanceHistoryRow[] = [];
  for (const r of rows) {
    const id = String(r.section_course_id);
    let course = byCourse.get(id);
    if (!course) {
      course = {
        sectionCourseId: id,
        courseCode: String(r.course_code),
        courseTitle: String(r.course_title),
        batch: String(r.batch_label),
        section: String(r.section_label),
        totalConducted: 0,
        attended: 0,
        missed: 0,
        percentage: null,
      };
      byCourse.set(id, course);
    }
    // A row with no session_date is a course with no sessions held
    // yet; a row with a session but no record is a session held
    // before this student enrolled — neither counts.
    if (r.session_date == null || r.status == null) continue;
    course.totalConducted += 1;
    if (String(r.status) === "PRESENT" || String(r.status) === "LATE") course.attended += 1;
    else course.missed += 1;
    history.push({
      date: String(r.session_date),
      courseCode: course.courseCode,
      courseTitle: course.courseTitle,
      status: String(r.status) as "PRESENT" | "LATE" | "ABSENT",
    });
  }
  const courses = [...byCourse.values()];
  for (const c of courses) {
    c.percentage =
      c.totalConducted > 0
        ? Math.round((c.attended / c.totalConducted) * 10000) / 100
        : null;
  }
  history.sort((a, b) => b.date.localeCompare(a.date));
  return {
    studentId: profile ? String(profile.student_id) : null,
    name: profile ? String(profile.full_name) : null,
    courses,
    history,
  };
}
