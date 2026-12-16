import type { Principal } from '../adapters/interfaces.ts';
import { conflict, forbidden, locked, validation } from '../domain/errors.ts';
import { formatHundredths as fmt } from '../domain/decimal.ts';
import { attendancePercentage, calcAttendanceMarks } from '../domain/marks.ts';
import { isoDate, oneOf, str } from '../domain/validation.ts';
import { ensureObject, newId } from '../util.ts';
import type { Deps } from './context.ts';
import { requireCourseOwnerOrAdmin, requireOwnedSectionCourse } from './guards.ts';
import { assertEditable, ensureSheet, recomputeSheet } from './marksSheet.ts';

// Present / Late / Absent (owner brief 2026-12-13). Late counts as
// attended everywhere attendance is totalled.
const ATT = ['PRESENT', 'LATE', 'ABSENT'] as const;

/**
 * One row per student (owner fix 2026-12-16: student 232115310 was
 * listed 6 times). Root cause: `enrollments` is per course offering
 * (unique student+offering), while the directory roster query
 * filters only batch+section — so a student enrolled in 6 courses
 * in the same section comes back 6 times. Those enrollment rows are
 * legitimate (verified in production: 6 rows, 6 distinct offerings,
 * 1 batch/section, no exact duplicates), so nothing is deleted and
 * no unique index is added; the roster is deduped here, at the
 * service layer, for every attendance read/write. The directory
 * adapter query itself should gain the same DISTINCT (flagged —
 * adapters.ts is outside this change's ownership).
 */
export function dedupeRoster<T extends { studentRef: string }>(roster: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const student of roster) {
    if (seen.has(student.studentRef)) continue;
    seen.add(student.studentRef);
    out.push(student);
  }
  return out;
}

const enrolledRoster = async (deps: Deps, course: { batchRef: string; sectionRef: string }) =>
  dedupeRoster(await deps.directory.listEnrolledStudents(course.batchRef, course.sectionRef));

export async function getDay(deps: Deps, p: Principal | null, courseId: string, dateIn: unknown) {
  const { course } = await requireOwnedSectionCourse(deps, p, courseId);
  const date = isoDate(dateIn);
  const roster = await enrolledRoster(deps, course);
  const session: any = await deps.db.get('SELECT * FROM fac_attendance_sessions WHERE section_course_id = ? AND session_date = ?', [courseId, date]);
  const recs = session ? await deps.db.all<any>('SELECT student_ref, status FROM fac_attendance_records WHERE session_id = ?', [session.id]) : [];
  const sheet: any = await deps.db.get('SELECT status FROM fac_marks_sheets WHERE section_course_id = ?', [courseId]);
  const map = new Map(recs.map((r) => [r.student_ref, r.status]));
  return {
    date,
    session: session ? { status: session.status, cancelReason: session.cancel_reason ?? null, cancelledAt: session.cancelled_at ?? null, reopenedAt: session.reopened_at ?? null, hasRecords: recs.length > 0 } : null,
    students: roster.map((s) => ({ studentRef: s.studentRef, studentId: s.studentNumber, name: s.name, status: (map.get(s.studentRef) as string | undefined) ?? null })),
    locked: sheet?.status === 'SUBMITTED_TO_ADMIN',
  };
}

export async function saveAttendance(deps: Deps, p: Principal | null, courseId: string, body: unknown) {
  const { principal, course } = await requireOwnedSectionCourse(deps, p, courseId);
  const b = ensureObject(body);
  const date = isoDate(b.date);
  if (!Array.isArray(b.records) || b.records.length === 0) throw validation('records must be a non-empty array');
  const roster = await enrolledRoster(deps, course);
  const rosterRefs = new Set(roster.map((s) => s.studentRef));
  const seen = new Map<string, 'PRESENT' | 'LATE' | 'ABSENT'>();
  for (const [i, raw] of (b.records as unknown[]).entries()) {
    const r = ensureObject(raw);
    if (typeof r.studentRef !== 'string' || !rosterRefs.has(r.studentRef)) throw validation(`records[${i}]: student is not enrolled in this section`);
    if (seen.has(r.studentRef)) throw validation(`records[${i}]: duplicate student`);
    seen.set(r.studentRef, oneOf(r.status, ATT, `records[${i}].status`));
  }
  if (seen.size !== rosterRefs.size) throw validation('Attendance must be marked (Present, Late or Absent) for every enrolled student');
  const now = deps.clock.now().toISOString();

  const sessionId = await deps.db.transaction(async (tx) => {
    assertEditable(await ensureSheet(tx, courseId, now));
    let s: any = await tx.get('SELECT * FROM fac_attendance_sessions WHERE section_course_id = ? AND session_date = ?', [courseId, date]);
    if (s?.status === 'CANCELLED') throw locked('This class is cancelled. Reopen it before recording attendance.');
    if (!s) {
      const id = newId();
      await tx.run(`INSERT INTO fac_attendance_sessions(id,section_course_id,session_date,status,created_by,created_at,updated_at) VALUES (?,?,?,'HELD',?,?,?)`, [id, courseId, date, principal.userId, now, now]);
      s = { id };
    } else await tx.run('UPDATE fac_attendance_sessions SET updated_at = ? WHERE id = ?', [now, s.id]);
    for (const [ref, status] of seen) {
      await tx.run(`INSERT INTO fac_attendance_records(id,session_id,student_ref,status) VALUES (?,?,?,?) ON CONFLICT(session_id, student_ref) DO UPDATE SET status = excluded.status`, [newId(), s.id, ref, status]);
    }
    await recomputeSheet(tx, course, roster, now);
    return s.id as string;
  });
  const present = [...seen.values()].filter((v) => v === 'PRESENT').length;
  const late = [...seen.values()].filter((v) => v === 'LATE').length;
  await deps.audit.write({ actorUserId: principal.userId, actorRole: principal.role, action: 'ATTENDANCE_SAVED', entityType: 'attendance_session', entityId: sessionId, metadata: { date, present, late, absent: seen.size - present - late } });
  return { sessionId, date, present, late, absent: seen.size - present - late };
}

export async function cancelClass(deps: Deps, p: Principal | null, courseId: string, body: unknown) {
  const { principal, course } = await requireOwnedSectionCourse(deps, p, courseId);
  const b = ensureObject(body);
  const date = isoDate(b.date);
  const reason = str(b.reason, 'Reason', { optional: true, max: 300 }) || null;
  const roster = await enrolledRoster(deps, course);
  const now = deps.clock.now().toISOString();
  const id = await deps.db.transaction(async (tx) => {
    assertEditable(await ensureSheet(tx, courseId, now));
    const s: any = await tx.get('SELECT * FROM fac_attendance_sessions WHERE section_course_id = ? AND session_date = ?', [courseId, date]);
    let id: string;
    if (!s) {
      id = newId();
      await tx.run(`INSERT INTO fac_attendance_sessions(id,section_course_id,session_date,status,cancel_reason,cancelled_by,cancelled_at,created_by,created_at,updated_at) VALUES (?,?,?,'CANCELLED',?,?,?,?,?,?)`,
        [id, courseId, date, reason, principal.userId, now, principal.userId, now, now]);
    } else {
      if (s.status === 'CANCELLED') throw conflict('This class is already cancelled');
      id = s.id; // any attendance already recorded is preserved but no longer counts while cancelled
      await tx.run(`UPDATE fac_attendance_sessions SET status='CANCELLED', cancel_reason=?, cancelled_by=?, cancelled_at=?, updated_at=? WHERE id=?`, [reason, principal.userId, now, now, id]);
    }
    await recomputeSheet(tx, course, roster, now);
    return id;
  });
  await deps.audit.write({ actorUserId: principal.userId, actorRole: principal.role, action: 'CLASS_CANCELLED', entityType: 'attendance_session', entityId: id, metadata: { date, reason } });
  return { sessionId: id, date, status: 'CANCELLED' as const };
}

/** Explicit reopen. Who may do this is configurable (config.reopenRoles); a reason is mandatory and audited. */
export async function reopenClass(deps: Deps, p: Principal | null, courseId: string, body: unknown) {
  const { principal, course } = await requireCourseOwnerOrAdmin(deps, p, courseId, deps.config.reopenRoles);
  const b = ensureObject(body);
  const date = isoDate(b.date);
  const reason = str(b.reason, 'Reason for reopening', { min: 3, max: 300 });
  const roster = await enrolledRoster(deps, course);
  const now = deps.clock.now().toISOString();
  const id = await deps.db.transaction(async (tx) => {
    assertEditable(await ensureSheet(tx, courseId, now));
    const s: any = await tx.get('SELECT * FROM fac_attendance_sessions WHERE section_course_id = ? AND session_date = ?', [courseId, date]);
    if (!s || s.status !== 'CANCELLED') throw conflict('Only a cancelled class can be reopened');
    await tx.run(`UPDATE fac_attendance_sessions SET status='HELD', reopened_by=?, reopened_at=?, updated_at=? WHERE id=?`, [principal.userId, now, now, s.id]);
    await recomputeSheet(tx, course, roster, now);
    return s.id as string;
  });
  await deps.audit.write({ actorUserId: principal.userId, actorRole: principal.role, action: 'CLASS_REOPENED', entityType: 'attendance_session', entityId: id, metadata: { date, reason } });
  return { sessionId: id, date, status: 'HELD' as const };
}

/**
 * Attendance history (Phase 2B): one row per class session for the
 * caller's own section course, newest first — total / attended / not
 * attended / percentage. Cancelled sessions keep their preserved
 * records in the counts but are flagged CANCELLED; whether they count
 * as held is decided by the matrix (they never do). Ownership is
 * enforced by `requireOwnedSectionCourse`, exactly as for the other
 * attendance verbs.
 */
export async function getHistory(deps: Deps, p: Principal | null, courseId: string) {
  const { course } = await requireOwnedSectionCourse(deps, p, courseId);
  const rows = await deps.db.all<any>(
    `SELECT s.id, s.session_date, s.status, s.cancel_reason, s.cancelled_at, s.reopened_at,
            COUNT(r.id) AS total,
            COALESCE(SUM(CASE WHEN r.status IN ('PRESENT', 'LATE') THEN 1 ELSE 0 END), 0) AS attended,
            COALESCE(SUM(CASE WHEN r.status = 'LATE' THEN 1 ELSE 0 END), 0) AS late
       FROM fac_attendance_sessions s
       LEFT JOIN fac_attendance_records r ON r.session_id = s.id
      WHERE s.section_course_id = ?
      GROUP BY s.id, s.session_date, s.status, s.cancel_reason, s.cancelled_at, s.reopened_at
      ORDER BY s.session_date DESC`,
    [courseId],
  );
  return {
    course: { id: course.id, courseCode: course.courseCode, courseTitle: course.courseTitle, batch: course.batchLabel, section: course.sectionLabel },
    sessions: rows.map((r) => {
      const total = Number(r.total ?? 0);
      const attended = Number(r.attended ?? 0);
      return {
        sessionId: String(r.id),
        date: String(r.session_date),
        status: r.status as 'HELD' | 'CANCELLED',
        cancelReason: (r.cancel_reason as string | null) ?? null,
        cancelledAt: (r.cancelled_at as string | null) ?? null,
        reopenedAt: (r.reopened_at as string | null) ?? null,
        total,
        attended,
        late: Number(r.late ?? 0),
        notAttended: total - attended,
        percentage: fmt(attendancePercentage(attended, total)),
      };
    }),
  };
}

export async function getMatrix(deps: Deps, p: Principal | null, courseId: string) {
  const { course } = await requireOwnedSectionCourse(deps, p, courseId);
  const roster = await enrolledRoster(deps, course);
  const sessions = await deps.db.all<any>('SELECT id, session_date, status FROM fac_attendance_sessions WHERE section_course_id = ? ORDER BY session_date', [courseId]);
  const recs = await deps.db.all<any>(
    `SELECT r.session_id, r.student_ref, r.status FROM fac_attendance_records r JOIN fac_attendance_sessions s ON s.id = r.session_id WHERE s.section_course_id = ?`, [courseId]);
  const rmap = new Map<string, string>(recs.map((r) => [`${r.session_id}|${r.student_ref}`, r.status]));
  const withRecords = new Set(recs.map((r) => r.session_id as string));
  const heldSessions = sessions.filter((s) => s.status === 'HELD' && withRecords.has(s.id));
  const held = heldSessions.length;
  return {
    course: { id: course.id, maxAttendance: fmt(course.maxAttendance) },
    heldDays: held, cancelledDays: sessions.filter((s) => s.status === 'CANCELLED').length,
    dates: sessions.map((s) => ({ date: s.session_date, status: s.status as 'HELD' | 'CANCELLED', counted: s.status === 'HELD' && withRecords.has(s.id) })),
    students: roster.map((st) => {
      const cells = sessions.map((s) => (s.status === 'CANCELLED' ? 'CANCELLED' : ((rmap.get(`${s.id}|${st.studentRef}`) as string | undefined) ?? null)));
      const present = heldSessions.filter((s) => ['PRESENT', 'LATE'].includes(rmap.get(`${s.id}|${st.studentRef}`) ?? '')).length;
      return { studentRef: st.studentRef, studentId: st.studentNumber, name: st.name, cells, presentDays: present, percentage: fmt(attendancePercentage(present, held)), attendanceMarks: fmt(calcAttendanceMarks(present, held, course.maxAttendance)) };
    }),
  };
}
export { forbidden };
