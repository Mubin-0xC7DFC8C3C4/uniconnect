/**
 * Faculty attendance `.xlsx` export (Phase 2E).
 *
 * `GET /faculty/sections/:id/attendance.xlsx` — generated at request
 * time from the LATEST persisted `fac_attendance_sessions` /
 * `fac_attendance_records` rows for that section course, never a
 * stale copy. Authorization is exactly the history endpoint's:
 * `requireOwnedSectionCourse` — a forged id is 404, another
 * faculty member's course is 403, pending/suspended faculty are
 * refused before any row is read. The record query itself is scoped
 * by `section_course_id`, so no cross-Section or cross-faculty row
 * can leak even if the guard were bypassed.
 *
 * The workbook shape (two sheets) is built by `xlsx.ts`; the counts
 * here reuse the history view's maths (`attendancePercentage` +
 * `formatHundredths`) so the workbook and the page can never
 * disagree about a session's totals.
 */
import type { Principal } from "../adapters/interfaces.ts";
import type { Deps } from "./context.ts";
import { requireOwnedSectionCourse } from "./guards.ts";
import { formatHundredths as fmt } from "../domain/decimal.ts";
import { attendancePercentage } from "../domain/marks.ts";
import {
  attendanceFilename,
  buildAttendanceWorkbook,
  type AttendanceDetailRow,
  type AttendanceSessionRow,
} from "./xlsx.ts";

export interface AttendanceXlsx {
  filename: string;
  buffer: Buffer;
}

export async function getAttendanceXlsx(
  deps: Deps,
  p: Principal | null,
  courseId: string,
): Promise<AttendanceXlsx> {
  const { course } = await requireOwnedSectionCourse(deps, p, courseId);

  const sessions = await deps.db.all<{
    id: string;
    session_date: string;
    status: string;
  }>(
    `SELECT id, session_date, status FROM fac_attendance_sessions
      WHERE section_course_id = ? ORDER BY session_date`,
    [courseId],
  );

  const records = await deps.db.all<{
    session_id: string;
    session_date: string;
    session_status: string;
    full_name: string | null;
    student_id: string | null;
    student_ref: string;
    status: string;
  }>(
    `SELECT r.session_id, s.session_date, s.status AS session_status,
            sp.full_name, sp.student_id, r.student_ref, r.status
       FROM fac_attendance_records r
       JOIN fac_attendance_sessions s ON s.id = r.session_id
       LEFT JOIN student_profiles sp ON sp.user_id = r.student_ref
      WHERE s.section_course_id = ?
      ORDER BY s.session_date, sp.student_id, r.student_ref`,
    [courseId],
  );

  // Detail rows: HELD sessions only (see xlsx.ts — cancelled classes
  // took no attendance). Ordered by date, then student ID.
  const detail: AttendanceDetailRow[] = records
    .filter((r) => r.session_status === "HELD")
    .map((r) => ({
      date: String(r.session_date),
      studentName: (r.full_name as string | null) ?? String(r.student_ref),
      studentId: (r.student_id as string | null) ?? "",
      status: (r.status === "PRESENT" ? "Present" : r.status === "LATE" ? "Late" : "Absent") as "Present" | "Late" | "Absent",
    }));

  // Summary rows: every session, with its preserved counts — exactly
  // the history view's numbers, including cancelled sessions.
  const bySession = new Map<string, { total: number; attended: number }>();
  for (const r of records) {
    const key = String(r.session_id);
    const entry = bySession.get(key) ?? { total: 0, attended: 0 };
    entry.total += 1;
    if (r.status === "PRESENT" || r.status === "LATE") entry.attended += 1;
    bySession.set(key, entry);
  }
  const summary: AttendanceSessionRow[] = sessions.map((s) => {
    const counts = bySession.get(String(s.id)) ?? { total: 0, attended: 0 };
    return {
      date: String(s.session_date),
      status: (s.status === "CANCELLED" ? "CANCELLED" : "HELD") as "HELD" | "CANCELLED",
      total: counts.total,
      attended: counts.attended,
      notAttended: counts.total - counts.attended,
      percentage: fmt(attendancePercentage(counts.attended, counts.total)) ?? "0.00",
    };
  });
  const totals = summary.reduce(
    (acc, s) => ({ total: acc.total + s.total, attended: acc.attended + s.attended }),
    { total: 0, attended: 0 },
  );

  const buffer = await buildAttendanceWorkbook({
    course: {
      courseCode: course.courseCode,
      courseTitle: course.courseTitle,
      batch: course.batchLabel,
      section: course.sectionLabel,
    },
    detail,
    sessions: summary,
    totals: {
      total: totals.total,
      attended: totals.attended,
      notAttended: totals.total - totals.attended,
      percentage: fmt(attendancePercentage(totals.attended, totals.total)) ?? "0.00",
    },
  });

  const date = deps.clock.now().toISOString().slice(0, 10);
  return {
    filename: attendanceFilename(course.courseCode, course.batchLabel, course.sectionLabel, date),
    buffer,
  };
}
