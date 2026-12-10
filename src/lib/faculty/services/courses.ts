import type { Principal } from '../adapters/interfaces.ts';
import { conflict, notFound, validation } from '../domain/errors.ts';
import { formatHundredths as fmt, parseHundredths } from '../domain/decimal.ts';
import { addDays, dateToDow, dayOfWeek, isoDate, str, timeHHMM, weekStart } from '../domain/validation.ts';
import { ensureObject, newId } from '../util.ts';
import type { Deps } from './context.ts';
import { mapSectionCourse, requireAdmin, requireApprovedFaculty, requireOwnedSectionCourse } from './guards.ts';
import type { SectionCourse } from './guards.ts';;
import { toCsv } from './csv.ts';
import { resolveOfferingForNewAssignment, syncFacultyAssignment, upsertHostFacultyProfile } from './linking.ts';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday'];
const present = (c: SectionCourse) => ({
  id: c.id, courseCode: c.courseCode, courseTitle: c.courseTitle, batch: c.batchLabel, section: c.sectionLabel,
  label: `${c.batchLabel} — Section ${c.sectionLabel} — ${c.courseCode} — ${c.courseTitle}`,
  courseOfferingId: c.courseOfferingId,
  maximums: { assignment: fmt(c.maxAssignment), project: fmt(c.maxProject), others: fmt(c.maxOthers), attendance: fmt(c.maxAttendance) },
});

/** Admin assigns faculty + course + batch/section + weekly schedule + room, and the marks maxima (no defaults exist in the spec). */
export async function adminCreateAssignment(deps: Deps, p: Principal | null, body: unknown) {
  const admin = requireAdmin(deps, p);
  const b = ensureObject(body);
  const facultyProfileId = str(b.facultyProfileId, 'Faculty');
  const f: any = await deps.db.get('SELECT approval_status FROM fac_faculty_profiles WHERE id = ?', [facultyProfileId]);
  if (!f) throw notFound('Faculty profile not found');
  if (f.approval_status !== 'APPROVED') throw conflict('Courses can only be assigned to approved faculty');
  const courseCode = str(b.courseCode, 'Course code', { max: 30 });
  const courseTitle = str(b.courseTitle, 'Course title', { max: 200 });
  const batchRef = str(b.batchRef, 'Batch'); const sectionRef = str(b.sectionRef, 'Section');
  const batchLabel = str(b.batchLabel, 'Batch label', { max: 60 }); const sectionLabel = str(b.sectionLabel, 'Section label', { max: 30 });
  if (!(await deps.directory.sectionExists(batchRef, sectionRef))) throw validation('That batch and section do not exist in UniConnect');
  const max = (k: string, label: string) => {
    let v; try { v = parseHundredths(b[k]); } catch (e) { throw validation(`${label}: ${(e as Error).message}`); }
    if (v === null || v < 0) throw validation(`${label} is required and must be zero or greater`);
    return v;
  };
  const mA = max('maxAssignmentMarks', 'Max assignment marks'), mP = max('maxProjectMarks', 'Max project marks'), mO = max('maxOthersMarks', 'Max others marks'), mAt = max('maxAttendanceMarks', 'Max attendance marks');
  const schedules = Array.isArray(b.schedules) ? b.schedules : [];
  const slots = schedules.map((raw, i) => {
    const s = ensureObject(raw);
    const start = timeHHMM(s.startTime, `schedules[${i}].startTime`), end = timeHHMM(s.endTime, `schedules[${i}].endTime`);
    if (end <= start) throw validation(`schedules[${i}]: end time must be after start time`);
    return { day: dayOfWeek(s.dayOfWeek), start, end, room: str(s.room, `schedules[${i}].room`, { max: 40 }) };
  });
  // Offering link (A2, Phase 2a): resolve the matching
  // `course_offerings` row BEFORE inserting. A missing offering fails
  // with a clear error naming it — the admin must create the offering
  // in Academic management first; offerings are never auto-created
  // and never invented. `courseOfferingId` (explicit) wins, otherwise
  // `academicSessionId` scopes the match, otherwise the match must be
  // unique across all sessions.
  const academicSessionId = typeof b.academicSessionId === 'string' && b.academicSessionId.trim() ? b.academicSessionId.trim() : null;
  const explicitOfferingId = typeof b.courseOfferingId === 'string' && b.courseOfferingId.trim() ? b.courseOfferingId.trim() : null;
  const offering = await resolveOfferingForNewAssignment(deps.db, {
    courseCode, batchRef, sectionRef, batchLabel, sectionLabel,
    academicSessionId, courseOfferingId: explicitOfferingId,
  });
  const now = deps.clock.now().toISOString(); const id = newId();
  try {
    await deps.db.transaction(async (tx) => {
      await tx.run(`INSERT INTO fac_section_courses(id,faculty_profile_id,course_code,course_title,batch_ref,batch_label,section_ref,section_label,course_offering_id,max_assignment_marks,max_project_marks,max_others_marks,max_attendance_marks,active,created_by,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,true,?,?,?)`, [id, facultyProfileId, courseCode, courseTitle, batchRef, batchLabel, sectionRef, sectionLabel, offering.id, fmt(mA), fmt(mP), fmt(mO), fmt(mAt), admin.userId, now, now]);
      for (const s of slots) await tx.run('INSERT INTO fac_section_schedules(id,section_course_id,day_of_week,start_time,end_time,room) VALUES (?,?,?,?,?,?)', [newId(), id, s.day, s.start, s.end, s.room]);
      // One section course per offering: a second assignment (e.g. the
      // same course spelled "CSE 421" vs "CSE-421") must not silently
      // steal the offering's faculty pointer + assignment row.
      const claimed = await tx.get('SELECT id FROM fac_section_courses WHERE course_offering_id = ? AND id <> ? LIMIT 1', [offering.id, id]);
      if (claimed) throw conflict('That course offering is already linked to another assignment — unlink it there first');
      // A4, same transaction: the offering points at the host faculty
      // profile and the `faculty_assignments` row is populated from
      // this assignment's maxima. The host profile is ensured from
      // the module profile when missing (approved before Phase 2a).
      const fac: any = await tx.get('SELECT * FROM fac_faculty_profiles WHERE id = ?', [facultyProfileId]);
      if (!fac) throw notFound('Faculty profile not found');
      const host = await upsertHostFacultyProfile(tx, {
        facProfile: fac,
        adminUserId: admin.userId,
        approvalStatus: 'APPROVED',
        reviewReason: null,
        now,
      });
      const offeringRow: any = await tx.get('SELECT faculty_profile_id FROM course_offerings WHERE id = ?', [offering.id]);
      if (offeringRow?.faculty_profile_id && String(offeringRow.faculty_profile_id) !== host.id) {
        throw conflict('That course offering is already assigned to another faculty member');
      }
      await tx.run('UPDATE course_offerings SET faculty_profile_id = ?, updated_at = now() WHERE id = ?', [host.id, offering.id]);
      await syncFacultyAssignment(tx, {
        hostFacultyProfileId: host.id,
        offeringId: offering.id,
        maxAssignment: mA, maxProject: mP, maxOthers: mO, maxAttendance: mAt,
        adminUserId: admin.userId,
        now,
      });
    });
  } catch (e: any) {
    if (/UNIQUE|unique|duplicate/i.test(String(e?.message))) throw conflict('This course is already assigned for that batch and section (or two slots start at the same time)');
    throw e;
  }
  await deps.audit.write({ actorUserId: admin.userId, actorRole: admin.role, action: 'COURSE_ASSIGNED', entityType: 'section_course', entityId: id, metadata: { facultyProfileId, courseCode, batchRef, sectionRef, courseOfferingId: offering.id } });
  return { id, courseOfferingId: offering.id };
}

export async function adminListAssignments(deps: Deps, p: Principal | null) {
  requireAdmin(deps, p);
  const rows = await deps.db.all('SELECT * FROM fac_section_courses ORDER BY course_code, batch_label, section_label');
  return rows.map((r) => ({ ...present(mapSectionCourse(r)), facultyProfileId: (r as any).faculty_profile_id }));
}

export async function listMyCourses(deps: Deps, p: Principal | null) {
  const { profile } = await requireApprovedFaculty(deps, p);
  const rows = await deps.db.all('SELECT * FROM fac_section_courses WHERE faculty_profile_id = ? AND active = true ORDER BY course_code', [profile.id]);
  return rows.map((r) => present(mapSectionCourse(r)));
}

export async function getMyCourse(deps: Deps, p: Principal | null, id: string) {
  const { course } = await requireOwnedSectionCourse(deps, p, id);
  const slots = await deps.db.all<any>('SELECT day_of_week, start_time, end_time, room FROM fac_section_schedules WHERE section_course_id = ? ORDER BY day_of_week, start_time', [id]);
  return { ...present(course), schedule: slots.map((s) => ({ day: DAYS[s.day_of_week], dayOfWeek: s.day_of_week, startTime: s.start_time, endTime: s.end_time, room: s.room })) };
}

/** Sunday–Thursday timetable for the week containing `date` (defaults to today), only for the caller's own courses. */
export async function weeklyDashboard(deps: Deps, p: Principal | null, query: Record<string, string>) {
  const { profile } = await requireApprovedFaculty(deps, p);
  const today = deps.clock.now().toISOString().slice(0, 10);
  const anchor = query.date ? isoDate(query.date) : today;
  const start = weekStart(anchor);
  const slots = await deps.db.all<any>(
    `SELECT s.day_of_week, s.start_time, s.end_time, s.room, c.* FROM fac_section_schedules s JOIN fac_section_courses c ON c.id = s.section_course_id
      WHERE c.faculty_profile_id = ? AND c.active = true ORDER BY s.day_of_week, s.start_time`, [profile.id]);
  const dates = [0, 1, 2, 3, 4].map((i) => addDays(start, i));
  const sessions = await deps.db.all<any>(
    `SELECT s.section_course_id, s.session_date, s.status FROM fac_attendance_sessions s JOIN fac_section_courses c ON c.id = s.section_course_id
      WHERE c.faculty_profile_id = ? AND s.session_date BETWEEN ? AND ?`, [profile.id, dates[0], dates[4]]);
  const sessionMap = new Map(sessions.map((s) => [`${s.section_course_id}|${s.session_date}`, s.status as string]));
  const nowHHMM = deps.clock.now().toISOString().slice(11, 16);
  const days = dates.map((date, i) => ({
    dayOfWeek: i, day: DAYS[i], date, isToday: date === today,
    classes: slots.filter((s) => s.day_of_week === i).map((s) => ({
      sectionCourseId: s.id, courseCode: s.course_code, courseTitle: s.course_title, batch: s.batch_label, section: s.section_label,
      startTime: s.start_time, endTime: s.end_time, room: s.room, sessionStatus: sessionMap.get(`${s.id}|${date}`) ?? null,
    })),
  }));
  const todayDay = days.find((d) => d.date === today);
  const todays = (todayDay?.classes ?? []);
  const upcoming = days.flatMap((d) => d.classes.map((c) => ({ ...c, date: d.date, day: d.day }))).filter((c) => c.date > today || (c.date === today && c.startTime > nowHHMM)).slice(0, 5);
  return { weekStart: start, weekEnd: dates[4], previousWeek: addDays(start, -7), nextWeek: addDays(start, 7), today, days, todaysClasses: todays, upcoming, dowToday: dateToDow(today) };
}

export async function routineCsv(deps: Deps, p: Principal | null) {
  const { profile } = await requireApprovedFaculty(deps, p);
  const rows = await deps.db.all<any>(
    `SELECT s.day_of_week, s.start_time, s.end_time, s.room, c.course_code, c.course_title, c.batch_label, c.section_label FROM fac_section_schedules s
       JOIN fac_section_courses c ON c.id = s.section_course_id WHERE c.faculty_profile_id = ? AND c.active = true ORDER BY s.day_of_week, s.start_time`, [profile.id]);
  return { filename: 'my_routine.csv', csv: toCsv([['Day', 'Start', 'End', 'Course Code', 'Course Title', 'Batch', 'Section', 'Room'], ...rows.map((r) => [DAYS[r.day_of_week], r.start_time, r.end_time, r.course_code, r.course_title, r.batch_label, r.section_label, r.room])]) };
}
