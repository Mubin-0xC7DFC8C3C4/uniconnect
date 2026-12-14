import type { Db, EnrolledStudent, Principal } from '../adapters/interfaces.ts';
import type { Deps, MarksNotificationEvent } from './context.ts';
import { conflict, forbidden, locked, notFound, validation } from '../domain/errors.ts';
import { formatHundredths as fmt, fromDb, parseHundredths } from '../domain/decimal.ts';
import type { Hundredths } from '../domain/decimal.ts';;
import { CATEGORIES, aggregateCategory, calcAttendanceMarks, calcTotal } from '../domain/marks.ts';
import type { Category } from '../domain/marks.ts';;
import { ensureObject, newId } from '../util.ts';
import { mapSectionCourse, requireAdmin, requireOwnedSectionCourse } from './guards.ts';
import type { SectionCourse } from './guards.ts';;
import { toCsv } from './csv.ts';

/**
 * Notification Gap Fix (migration 0018): the marks-sheet state machine
 * gains 'APPROVED'. Until now there was no approve decision at all —
 * only submit + return-for-correction — so there was no approve /
 * reopen decision to notify about. An APPROVED sheet is locked (not
 * in EDITABLE) like a submitted one; `adminReopenSheet` returns it to
 * RETURNED_FOR_CORRECTION with a reason.
 */
export type SheetStatus = 'DRAFT' | 'SUBMITTED_TO_ADMIN' | 'RETURNED_FOR_CORRECTION' | 'APPROVED';

/**
 * Best-effort marks notification, called AFTER the sheet transaction
 * has committed and the audit row is written. A missing hook sends
 * nothing; a throwing hook is recorded as `MARKS_NOTIFICATION_FAILED`
 * and swallowed — it can never roll back or fail the academic
 * operation. The audit write itself is best-effort too.
 */
async function notifyMarksBestEffort(deps: Deps, event: MarksNotificationEvent): Promise<void> {
  if (!deps.notifyMarks) return;
  try {
    await deps.notifyMarks(event);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    try {
      await deps.audit.write({
        actorUserId: event.actorUserId,
        actorRole: event.actorRole,
        action: 'MARKS_NOTIFICATION_FAILED',
        entityType: 'marks_sheet',
        entityId: event.sheetId,
        metadata: { kind: event.kind, error: message.slice(0, 500) },
      });
    } catch {
      // The academic operation already committed; nothing here may fail it.
    }
  }
}
const EDITABLE: SheetStatus[] = ['DRAFT', 'RETURNED_FOR_CORRECTION'];
const colOf: Record<Category, string> = { ASSIGNMENT: 'assignment', PROJECT: 'project', OTHERS: 'others' };
export const maxFor = (c: SectionCourse, cat: Category): Hundredths => (cat === 'ASSIGNMENT' ? c.maxAssignment : cat === 'PROJECT' ? c.maxProject : c.maxOthers);

export async function ensureSheet(tx: Db, courseId: string, now: string): Promise<any> {
  let s = await tx.get('SELECT * FROM fac_marks_sheets WHERE section_course_id = ?', [courseId]);
  if (!s) {
    await tx.run(`INSERT INTO fac_marks_sheets(id,section_course_id,status,version,created_at,updated_at) VALUES (?,?,'DRAFT',1,?,?)`, [newId(), courseId, now, now]);
    s = await tx.get('SELECT * FROM fac_marks_sheets WHERE section_course_id = ?', [courseId]);
  }
  return s;
}
export const assertEditable = (sheet: any) => {
  if (!EDITABLE.includes(sheet.status)) throw locked('The marks sheet has been submitted to Admin and is locked. Ask an administrator to return it for correction.');
};

/**
 * Recomputes SYNCED columns, attendance marks and totals for every enrolled student. Runs inside the caller's
 * transaction after any change to attendance, marks or enrollment. No-op while the sheet is locked.
 * MANUAL cells (typed directly into the sheet) are preserved.
 */
export async function recomputeSheet(tx: Db, course: SectionCourse, roster: EnrolledStudent[], now: string): Promise<void> {
  const sheet = await ensureSheet(tx, course.id, now);
  if (!EDITABLE.includes(sheet.status)) return;

  const held = Number((await tx.get<any>(
    `SELECT COUNT(*) AS n FROM fac_attendance_sessions s WHERE s.section_course_id = ? AND s.status = 'HELD'
       AND EXISTS (SELECT 1 FROM fac_attendance_records r WHERE r.session_id = s.id)`, [course.id]))!.n);
  const presentRows = await tx.all<any>(
    `SELECT r.student_ref, COUNT(*) AS n FROM fac_attendance_records r JOIN fac_attendance_sessions s ON s.id = r.session_id
      WHERE s.section_course_id = ? AND s.status = 'HELD' AND r.status IN ('PRESENT', 'LATE') GROUP BY r.student_ref`, [course.id]);
  const present = new Map(presentRows.map((r) => [r.student_ref as string, Number(r.n)]));

  const markRows = await tx.all<any>(
    `SELECT i.category, m.student_ref, m.marks FROM fac_submission_marks m JOIN fac_coursework_items i ON i.id = m.coursework_item_id WHERE i.section_course_id = ?`, [course.id]);
  const byStudent = new Map<string, Record<Category, Array<Hundredths | null>>>();
  for (const r of markRows) {
    const e = byStudent.get(r.student_ref) ?? { ASSIGNMENT: [], PROJECT: [], OTHERS: [] };
    e[r.category as Category].push(fromDb(r.marks)); byStudent.set(r.student_ref, e);
  }
  const existing = new Map((await tx.all<any>('SELECT * FROM fac_marks_sheet_entries WHERE marks_sheet_id = ?', [sheet.id])).map((e) => [e.student_ref as string, e]));

  for (const st of roster) {
    const ex = existing.get(st.studentRef);
    const agg = byStudent.get(st.studentRef);
    const vals = {} as Record<Category, Hundredths | null>; const srcs = {} as Record<Category, string>;
    for (const cat of CATEGORIES) {
      const col = colOf[cat];
      if (ex && ex[`${col}_source`] === 'MANUAL') { vals[cat] = fromDb(ex[`${col}_marks`]); srcs[cat] = 'MANUAL'; }
      else { vals[cat] = aggregateCategory(agg?.[cat] ?? []); srcs[cat] = 'SYNCED'; }
    }
    const attendance = calcAttendanceMarks(present.get(st.studentRef) ?? 0, held, course.maxAttendance);
    const total = calcTotal({ assignment: vals.ASSIGNMENT, project: vals.PROJECT, others: vals.OTHERS, attendance });
    await tx.run(
      `INSERT INTO fac_marks_sheet_entries(id,marks_sheet_id,student_ref,student_number,student_name,assignment_marks,project_marks,others_marks,assignment_source,project_source,others_source,attendance_marks,total_marks,updated_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(marks_sheet_id, student_ref) DO UPDATE SET student_number=excluded.student_number, student_name=excluded.student_name,
         assignment_marks=excluded.assignment_marks, project_marks=excluded.project_marks, others_marks=excluded.others_marks,
         assignment_source=excluded.assignment_source, project_source=excluded.project_source, others_source=excluded.others_source,
         attendance_marks=excluded.attendance_marks, total_marks=excluded.total_marks, updated_at=excluded.updated_at`,
      [newId(), sheet.id, st.studentRef, st.studentNumber, st.name, fmt(vals.ASSIGNMENT), fmt(vals.PROJECT), fmt(vals.OTHERS), srcs.ASSIGNMENT, srcs.PROJECT, srcs.OTHERS, fmt(attendance), fmt(total), now]);
  }
}

const mapEntry = (e: any) => ({
  studentRef: e.student_ref, studentId: e.student_number, studentName: e.student_name,
  assignment: fmt(fromDb(e.assignment_marks)), project: fmt(fromDb(e.project_marks)), others: fmt(fromDb(e.others_marks)),
  assignmentSource: e.assignment_source, projectSource: e.project_source, othersSource: e.others_source,
  attendance: fmt(fromDb(e.attendance_marks)), total: fmt(fromDb(e.total_marks)),
});
const mapSheetMeta = (s: any) => ({ id: s.id, status: s.status as SheetStatus, version: Number(s.version), submittedAt: s.submitted_at ?? null, submittedBy: s.submitted_by ?? null, updatedAt: s.updated_at });
const courseInfo = (c: SectionCourse) => ({ id: c.id, courseCode: c.courseCode, courseTitle: c.courseTitle, batch: c.batchLabel, section: c.sectionLabel,
  maximums: { assignment: fmt(c.maxAssignment), project: fmt(c.maxProject), others: fmt(c.maxOthers), attendance: fmt(c.maxAttendance) } });

async function loadSheet(db: Db, sheetId: string) {
  const entries = await db.all('SELECT * FROM fac_marks_sheet_entries WHERE marks_sheet_id = ? ORDER BY student_number', [sheetId]);
  return entries.map(mapEntry);
}

/** Faculty view. Refreshes enrollment + computed columns first (unless locked). */
export async function getFacultySheet(deps: Deps, p: Principal | null, courseId: string) {
  const { course } = await requireOwnedSectionCourse(deps, p, courseId);
  const roster = await deps.directory.listEnrolledStudents(course.batchRef, course.sectionRef);
  const now = deps.clock.now().toISOString();
  const sheet = await deps.db.transaction(async (tx) => { await recomputeSheet(tx, course, roster, now); return ensureSheet(tx, course.id, now); });
  return { course: courseInfo(course), sheet: mapSheetMeta(sheet), entries: await loadSheet(deps.db, sheet.id), editable: EDITABLE.includes(sheet.status) };
}

/** Direct edits of Assignment/Project/Others in the sheet. Attendance and Total are never editable. */
export async function updateSheetEntries(deps: Deps, p: Principal | null, courseId: string, body: unknown) {
  const { principal, course } = await requireOwnedSectionCourse(deps, p, courseId);
  const b = ensureObject(body);
  if (!Array.isArray(b.entries) || b.entries.length === 0 || b.entries.length > 1000) throw validation('entries must be a non-empty array (max 1000)');
  const roster = await deps.directory.listEnrolledStudents(course.batchRef, course.sectionRef);
  const rosterRefs = new Set(roster.map((r) => r.studentRef));
  const now = deps.clock.now().toISOString();
  const seen = new Set<string>();
  const parsed = (b.entries as unknown[]).map((raw, idx) => {
    const e = ensureObject(raw);
    if (typeof e.studentRef !== 'string' || !rosterRefs.has(e.studentRef)) throw validation(`entries[${idx}]: student is not enrolled in this section`);
    if (seen.has(e.studentRef)) throw validation(`entries[${idx}]: duplicate student in request`);
    seen.add(e.studentRef);
    if ('attendance' in e || 'total' in e) throw validation(`entries[${idx}]: attendance and total are calculated automatically and cannot be edited`);
    const cells: Partial<Record<Category, Hundredths | null>> = {};
    for (const cat of CATEGORIES) {
      const key = colOf[cat];
      if (!(key in e)) continue;
      let v: Hundredths | null;
      try { v = parseHundredths(e[key]); } catch (err) { throw validation(`entries[${idx}].${key}: ${(err as Error).message}`); }
      if (v !== null && (v < 0 || v > maxFor(course, cat))) throw validation(`entries[${idx}].${key}: must be between 0 and ${fmt(maxFor(course, cat))}`);
      cells[cat] = v;
    }
    return { studentRef: e.studentRef, cells };
  });

  const result = await deps.db.transaction(async (tx) => {
    const sheet = await ensureSheet(tx, course.id, now);
    assertEditable(sheet);
    if (b.expectedVersion !== undefined && Number(b.expectedVersion) !== Number(sheet.version)) throw conflict('The marks sheet was changed elsewhere. Reload and try again.');
    await recomputeSheet(tx, course, roster, now); // make sure rows exist for all students
    for (const { studentRef, cells } of parsed) {
      for (const cat of CATEGORIES) {
        if (!(cat in cells)) continue;
        const col = colOf[cat]; const v = cells[cat]!;
        // null clears the manual override and returns the cell to the synced value
        await tx.run(`UPDATE fac_marks_sheet_entries SET ${col}_marks = ?, ${col}_source = ?, updated_at = ? WHERE marks_sheet_id = ? AND student_ref = ?`,
          [fmt(v === undefined ? null : v), v === null ? 'SYNCED' : 'MANUAL', now, sheet.id, studentRef]);
      }
    }
    await recomputeSheet(tx, course, roster, now);
    await tx.run('UPDATE fac_marks_sheets SET version = version + 1, updated_at = ? WHERE id = ?', [now, sheet.id]);
    return ensureSheet(tx, course.id, now);
  });
  await deps.audit.write({ actorUserId: principal.userId, actorRole: principal.role, action: 'MARKS_SHEET_EDITED', entityType: 'marks_sheet', entityId: result.id, metadata: { students: parsed.length } });
  return { sheet: mapSheetMeta(result), entries: await loadSheet(deps.db, result.id) };
}

function sheetCsv(course: ReturnType<typeof courseInfo>, entries: ReturnType<typeof mapEntry>[]): string {
  return toCsv([
    ['Student ID', 'Student Name', 'Assignment', 'Project', 'Others', 'Attendance (Auto)', 'Total'],
    ...entries.map((e) => [e.studentId, e.studentName, e.assignment ?? '', e.project ?? '', e.others ?? '', e.attendance ?? '', e.total ?? '']),
  ]);
}
export async function facultySheetCsv(deps: Deps, p: Principal | null, courseId: string) {
  const v = await getFacultySheet(deps, p, courseId);
  const { principal } = await requireOwnedSectionCourse(deps, p, courseId);
  await deps.audit.write({ actorUserId: principal.userId, actorRole: principal.role, action: 'MARKS_SHEET_CSV_EXPORT', entityType: 'marks_sheet', entityId: v.sheet.id });
  return { filename: `${v.course.courseCode}_${v.course.batch}_${v.course.section}_marks.csv`.replace(/[^A-Za-z0-9_.-]+/g, '_'), csv: sheetCsv(v.course, v.entries) };
}

export async function submitSheet(deps: Deps, p: Principal | null, courseId: string) {
  const { principal, course } = await requireOwnedSectionCourse(deps, p, courseId);
  const roster = await deps.directory.listEnrolledStudents(course.batchRef, course.sectionRef);
  if (roster.length === 0) throw validation('No students are enrolled in this section, so the marks sheet cannot be submitted');
  const now = deps.clock.now().toISOString();
  const sheet = await deps.db.transaction(async (tx) => {
    let s = await ensureSheet(tx, course.id, now);
    if (!EDITABLE.includes(s.status)) throw conflict('This marks sheet has already been submitted to Admin');
    await recomputeSheet(tx, course, roster, now);
    const entries = await loadSheet(tx, s.id);
    if (entries.length === 0) throw validation('The marks sheet has no students and cannot be submitted');
    // duplicate-submission guard: only one request can move DRAFT/RETURNED -> SUBMITTED
    const r = await tx.run(`UPDATE fac_marks_sheets SET status='SUBMITTED_TO_ADMIN', submitted_at=?, submitted_by=?, version=version+1, updated_at=? WHERE id=? AND status IN ('DRAFT','RETURNED_FOR_CORRECTION')`,
      [now, principal.userId, now, s.id]);
    if (r.changes !== 1) throw conflict('This marks sheet has already been submitted to Admin');
    await tx.run(`INSERT INTO fac_marks_submission_history(id,marks_sheet_id,action,actor_user_id,reason,snapshot,created_at) VALUES (?,?,?,?,?,?,?)`,
      [newId(), s.id, 'SUBMITTED', principal.userId, null, JSON.stringify(entries), now]);
    return ensureSheet(tx, course.id, now);
  });
  await deps.audit.write({ actorUserId: principal.userId, actorRole: principal.role, action: 'MARKS_SHEET_SUBMITTED', entityType: 'marks_sheet', entityId: sheet.id, metadata: { courseId } });
  // Notification AFTER the submit committed + was audited. Best
  // effort only (see notifyMarksBestEffort): admins are told a sheet
  // awaits review, and a notification failure can never un-submit it.
  await notifyMarksBestEffort(deps, {
    kind: 'marks_submitted',
    sheetId: sheet.id,
    courseId: course.id,
    courseCode: course.courseCode,
    actorUserId: principal.userId,
    actorRole: principal.role,
    // The submit transaction bumped the sheet version, so this
    // submission is a distinct notification event from any earlier
    // one for the same sheet (a resubmission after a return).
    version: Number(sheet.version),
  });
  return { sheet: mapSheetMeta(sheet) };
}

/* ---------------- Admin ---------------- */

export async function adminListSheets(deps: Deps, p: Principal | null, q: Record<string, string>) {
  requireAdmin(deps, p);
  const where = ['ms.submitted_at IS NOT NULL']; const args: unknown[] = [];
  const status = q.status ?? 'SUBMITTED_TO_ADMIN';
  if (status !== 'ALL') { where.push('ms.status = ?'); args.push(status); }
  if (q.facultyProfileId) { where.push('sc.faculty_profile_id = ?'); args.push(q.facultyProfileId); }
  if (q.department) { where.push('fp.department = ?'); args.push(q.department); }
  if (q.batchRef) { where.push('sc.batch_ref = ?'); args.push(q.batchRef); }
  if (q.sectionRef) { where.push('sc.section_ref = ?'); args.push(q.sectionRef); }
  if (q.courseCode) { where.push('sc.course_code = ?'); args.push(q.courseCode); }
  const rows = await deps.db.all<any>(
    `SELECT ms.id AS sheet_id, ms.status, ms.submitted_at, ms.submitted_by, sc.course_code, sc.course_title, sc.batch_label, sc.section_label, sc.faculty_profile_id, fp.department, fp.user_id AS faculty_user_id,
            (SELECT COUNT(*) FROM fac_marks_sheet_entries e WHERE e.marks_sheet_id = ms.id) AS student_count
       FROM fac_marks_sheets ms JOIN fac_section_courses sc ON sc.id = ms.section_course_id JOIN fac_faculty_profiles fp ON fp.id = sc.faculty_profile_id
      WHERE ${where.join(' AND ')} ORDER BY ms.submitted_at DESC`, args);
  const out = [];
  for (const r of rows) {
    const u = await deps.identity.getUserSummary(r.faculty_user_id);
    out.push({ sheetId: r.sheet_id, status: r.status, submittedAt: r.submitted_at, courseCode: r.course_code, courseTitle: r.course_title, batch: r.batch_label, section: r.section_label,
      department: r.department, facultyProfileId: r.faculty_profile_id, facultyName: u?.fullName ?? '(unknown)', studentCount: Number(r.student_count) });
  }
  return out;
}

async function adminLoad(deps: Deps, sheetId: string) {
  const s: any = await deps.db.get('SELECT * FROM fac_marks_sheets WHERE id = ? AND submitted_at IS NOT NULL', [sheetId]); // drafts never visible to admin
  if (!s) throw notFound('Marks sheet not found');
  const c = mapSectionCourse(await deps.db.get('SELECT * FROM fac_section_courses WHERE id = ?', [s.section_course_id]));
  return { s, c };
}
export async function adminGetSheet(deps: Deps, p: Principal | null, sheetId: string) {
  requireAdmin(deps, p);
  const { s, c } = await adminLoad(deps, sheetId);
  const hist = await deps.db.all<any>('SELECT action, actor_user_id, reason, created_at FROM fac_marks_submission_history WHERE marks_sheet_id = ? ORDER BY created_at', [sheetId]);
  return { course: courseInfo(c), sheet: mapSheetMeta(s), entries: await loadSheet(deps.db, sheetId),
    history: hist.map((h) => ({ action: h.action, actorUserId: h.actor_user_id, reason: h.reason, at: h.created_at })) };
}
export async function adminSheetCsv(deps: Deps, p: Principal | null, sheetId: string) {
  const admin = requireAdmin(deps, p);
  const v = await adminGetSheet(deps, p, sheetId);
  await deps.audit.write({ actorUserId: admin.userId, actorRole: admin.role, action: 'MARKS_SHEET_CSV_EXPORT', entityType: 'marks_sheet', entityId: sheetId, metadata: { by: 'admin' } });
  return { filename: `${v.course.courseCode}_${v.course.batch}_${v.course.section}_marks.csv`.replace(/[^A-Za-z0-9_.-]+/g, '_'), csv: sheetCsv(v.course, v.entries) };
}
/** Explicit, audited unlock. Marks are never silently reopened. */
export async function adminReturnForCorrection(deps: Deps, p: Principal | null, sheetId: string, reasonIn: unknown) {
  const admin = requireAdmin(deps, p);
  const reason = typeof reasonIn === 'string' ? reasonIn.trim() : '';
  if (reason.length < 5 || reason.length > 1000) throw validation('A reason of 5–1000 characters is required');
  const { s, c } = await adminLoad(deps, sheetId);
  const now = deps.clock.now().toISOString();
  await deps.db.transaction(async (tx) => {
    const entries = await loadSheet(tx, sheetId);
    const r = await tx.run(`UPDATE fac_marks_sheets SET status='RETURNED_FOR_CORRECTION', version=version+1, updated_at=? WHERE id=? AND status='SUBMITTED_TO_ADMIN'`, [now, sheetId]);
    if (r.changes !== 1) throw conflict('Only a sheet that is currently submitted can be returned for correction');
    await tx.run(`INSERT INTO fac_marks_submission_history(id,marks_sheet_id,action,actor_user_id,reason,snapshot,created_at) VALUES (?,?,?,?,?,?,?)`,
      [newId(), sheetId, 'RETURNED_FOR_CORRECTION', admin.userId, reason, JSON.stringify(entries), now]);
  });
  await deps.audit.write({ actorUserId: admin.userId, actorRole: admin.role, action: 'MARKS_SHEET_RETURNED', entityType: 'marks_sheet', entityId: sheetId, metadata: { reason, courseId: s.section_course_id } });
  // Notification AFTER the return committed + was audited. Best
  // effort only: the submitting faculty member is told why, and a
  // notification failure can never undo the return.
  await notifyMarksBestEffort(deps, {
    kind: 'marks_returned',
    sheetId,
    courseId: s.section_course_id,
    courseCode: c.courseCode,
    actorUserId: admin.userId,
    actorRole: admin.role,
    reason,
  });
  return { sheetId, status: 'RETURNED_FOR_CORRECTION' as const };
}

/**
 * Approve a submitted sheet (Notification Gap Fix, migration 0018).
 * New decision: until now the module had no approve step, so a
 * submitted sheet could only be returned, never accepted. Approval
 * locks the sheet (APPROVED is not editable) and notifies the
 * submitting faculty member, best-effort, after the decision commits.
 */
export async function adminApproveSheet(deps: Deps, p: Principal | null, sheetId: string) {
  const admin = requireAdmin(deps, p);
  const { s, c } = await adminLoad(deps, sheetId);
  const now = deps.clock.now().toISOString();
  await deps.db.transaction(async (tx) => {
    const entries = await loadSheet(tx, sheetId);
    const r = await tx.run(`UPDATE fac_marks_sheets SET status='APPROVED', version=version+1, updated_at=? WHERE id=? AND status='SUBMITTED_TO_ADMIN'`, [now, sheetId]);
    if (r.changes !== 1) throw conflict('Only a sheet that is currently submitted can be approved');
    await tx.run(`INSERT INTO fac_marks_submission_history(id,marks_sheet_id,action,actor_user_id,reason,snapshot,created_at) VALUES (?,?,?,?,?,?,?)`,
      [newId(), sheetId, 'APPROVED', admin.userId, null, JSON.stringify(entries), now]);
  });
  await deps.audit.write({ actorUserId: admin.userId, actorRole: admin.role, action: 'MARKS_SHEET_APPROVED', entityType: 'marks_sheet', entityId: sheetId, metadata: { courseId: s.section_course_id } });
  await notifyMarksBestEffort(deps, {
    kind: 'marks_approved',
    sheetId,
    courseId: s.section_course_id,
    courseCode: c.courseCode,
    actorUserId: admin.userId,
    actorRole: admin.role,
  });
  return { sheetId, status: 'APPROVED' as const };
}

/**
 * Reopen an APPROVED sheet for correction (Notification Gap Fix,
 * migration 0018). The sheet returns to RETURNED_FOR_CORRECTION —
 * editable by faculty again — with a mandatory reason, a REOPENED
 * history row (not a plain return), and a best-effort notification
 * to the faculty member after the decision commits. Only an approved
 * sheet can be reopened; a submitted sheet uses return-for-correction.
 */
export async function adminReopenSheet(deps: Deps, p: Principal | null, sheetId: string, reasonIn: unknown) {
  const admin = requireAdmin(deps, p);
  const reason = typeof reasonIn === 'string' ? reasonIn.trim() : '';
  if (reason.length < 5 || reason.length > 1000) throw validation('A reason of 5–1000 characters is required');
  const { s, c } = await adminLoad(deps, sheetId);
  const now = deps.clock.now().toISOString();
  await deps.db.transaction(async (tx) => {
    const entries = await loadSheet(tx, sheetId);
    const r = await tx.run(`UPDATE fac_marks_sheets SET status='RETURNED_FOR_CORRECTION', version=version+1, updated_at=? WHERE id=? AND status='APPROVED'`, [now, sheetId]);
    if (r.changes !== 1) throw conflict('Only an approved sheet can be reopened for correction');
    await tx.run(`INSERT INTO fac_marks_submission_history(id,marks_sheet_id,action,actor_user_id,reason,snapshot,created_at) VALUES (?,?,?,?,?,?,?)`,
      [newId(), sheetId, 'REOPENED', admin.userId, reason, JSON.stringify(entries), now]);
  });
  await deps.audit.write({ actorUserId: admin.userId, actorRole: admin.role, action: 'MARKS_SHEET_REOPENED', entityType: 'marks_sheet', entityId: sheetId, metadata: { reason, courseId: s.section_course_id } });
  await notifyMarksBestEffort(deps, {
    kind: 'marks_reopened',
    sheetId,
    courseId: s.section_course_id,
    courseCode: c.courseCode,
    actorUserId: admin.userId,
    actorRole: admin.role,
    reason,
  });
  return { sheetId, status: 'RETURNED_FOR_CORRECTION' as const };
}
export { forbidden };
