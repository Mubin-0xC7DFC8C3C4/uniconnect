import type { Principal } from '../adapters/interfaces.ts';
import { conflict, notFound, validation } from '../domain/errors.ts';
import { formatHundredths as fmt, parseHundredths } from '../domain/decimal.ts';
import { addDays, dateToDow, dayOfWeek, isoDate, str, timeHHMM, weekStart } from '../domain/validation.ts';
import { ensureObject, newId } from '../util.ts';
import type { Deps } from './context.ts';
import { mapSectionCourse, requireAdmin, requireApprovedFaculty, requireOwnedSectionCourse } from './guards.ts';
import type { SectionCourse } from './guards.ts';;
import { resolveOfferingForNewAssignment, syncFacultyAssignment, upsertHostFacultyProfile } from './linking.ts';
import { getMyFacultyRoutine, type FacultyRoutineEntry } from './routine-read.ts';
import { syncFacultyWorkspaces, workspaceSyncPortFromModuleDb } from './workspace-sync.ts';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday'];

/**
 * "CODE · Title" once (owner fix 2026-12-16): routine-seeded courses
 * carry the same short-form placeholder as code and title
 * ("Web+Project Lab" / "Web+Project Lab", "DBMS" / "DBMS"), and the
 * name must never print twice. Mirrors `courseHeading` in
 * src/pages/faculty/faculty-format.ts (kept separate so the server
 * module never imports page code).
 */
export function courseHeading(code: string | null | undefined, title: string | null | undefined): string {
  const c = (code ?? '').trim().replace(/\s+/g, ' ');
  const t = (title ?? '').trim().replace(/\s+/g, ' ');
  const same = c.toLowerCase().replace(/[^a-z0-9]/g, '') === t.toLowerCase().replace(/[^a-z0-9]/g, '');
  return c && t && !same ? `${c} · ${t}` : t || c;
}

const present = (c: SectionCourse) => ({
  id: c.id, courseCode: c.courseCode, courseTitle: c.courseTitle, batch: c.batchLabel, section: c.sectionLabel,
  label: `${c.batchLabel} — Section ${c.sectionLabel} — ${courseHeading(c.courseCode, c.courseTitle)}`,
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

/**
 * Routine-derived classes (owner flow): the published routine rows
 * carrying the faculty member's teacher initial ARE their classes —
 * the Assignments UI is removed, so the dashboard must not depend on
 * `fac_section_courses` rows existing. `listMyCourses` and
 * `weeklyDashboard` therefore UNION the assignment rows with
 * `getMyFacultyRoutine` entries, deduped in favour of the assignment
 * row (which carries the workspace link + attendance session).
 * Since 2026-12-13 `listMyCourses` first auto-provisions the
 * workspaces from the published routine (workspace-sync.ts), so
 * routine classes normally arrive WITH a workspace; a class whose
 * workspace could not be provisioned (initial shared with another
 * approved faculty member, or history owned by a previous teacher)
 * still lists with `sectionCourseId: null` and links to the
 * routine instead of a course workspace.
 */
const normalizeCourseKey = (code: string | null | undefined) =>
  (code ?? '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
const batchNoKey = (label: string | number | null | undefined) => {
  if (label == null) return '';
  const m = String(label).match(/\d+/);
  return m ? String(Number(m[0])) : String(label).trim().toUpperCase();
};
const sectionKey = (label: string | null | undefined) =>
  (label ?? '').trim().toUpperCase();
const routineCourseCode = (e: FacultyRoutineEntry) => e.courseCode ?? e.courseShortForm ?? '';
const routineCourseTitle = (e: FacultyRoutineEntry) =>
  e.courseTitle ?? e.courseShortForm ?? e.courseCode ?? '';

export async function listMyCourses(deps: Deps, p: Principal | null) {
  const { profile } = await requireApprovedFaculty(deps, p);
  // Course-workspace auto-provisioning (2026-12-13): the published
  // routine's classes must have attendance workspaces without any
  // manual assignment step. Sync this faculty member first
  // (idempotent; also heals an already-published routine and any
  // earlier sync failure). Best effort — a sync failure must never
  // break the courses list, which still shows routine classes.
  await syncFacultyWorkspaces(workspaceSyncPortFromModuleDb(deps.db), {
    actorUserId: profile.userId,
    facultyUserId: profile.userId,
  }).catch((error) => {
    console.error('[faculty] workspace sync failed', error);
  });
  const rows = await deps.db.all('SELECT * FROM fac_section_courses WHERE faculty_profile_id = ? AND active = true ORDER BY course_code', [profile.id]);
  const assigned = rows.map((r) => {
    const base = present(mapSectionCourse(r));
    return {
      ...base,
      id: base.id as string | null,
      maximums: base.maximums as ReturnType<typeof present>['maximums'] | null,
      sectionCourseId: base.id as string | null,
      source: 'assignment' as 'assignment' | 'routine',
    };
  });
  const seen = new Set(
    assigned.map((c) => `${normalizeCourseKey(c.courseCode)}|${batchNoKey(c.batch)}|${sectionKey(c.section)}`),
  );
  const routine = await getMyFacultyRoutine(deps, p);
  const derived: typeof assigned = [];
  for (const e of routine.entries) {
    const courseCode = routineCourseCode(e);
    const batch = e.batchNo == null ? '' : String(e.batchNo);
    const section = e.section ?? '';
    const key = `${normalizeCourseKey(courseCode)}|${batchNoKey(e.batchNo)}|${sectionKey(section)}`;
    if (!courseCode || seen.has(key)) continue;
    seen.add(key);
    derived.push({
      id: null,
      courseCode,
      courseTitle: routineCourseTitle(e),
      batch,
      section,
      label: `${batch} — Section ${section} — ${courseHeading(courseCode, routineCourseTitle(e))}`,
      courseOfferingId: e.courseOfferingId,
      maximums: null,
      sectionCourseId: null,
      source: 'routine',
    });
  }
  return [...assigned, ...derived];
}

export async function getMyCourse(deps: Deps, p: Principal | null, id: string) {
  const { course } = await requireOwnedSectionCourse(deps, p, id);
  const slots = await deps.db.all<any>('SELECT day_of_week, start_time, end_time, room FROM fac_section_schedules WHERE section_course_id = ? ORDER BY day_of_week, start_time', [id]);
  // Stale-slot guard (see mergeWeeklyClasses): when the published
  // routine carries this course+batch+section, workspace schedule
  // slots that are not in the routine are leftovers from a
  // superseded routine version and must not print in the header.
  // A routine-read failure keeps the stored schedule (never break
  // the workspace over a header line).
  let routineSlots: Set<string> | null = null;
  try {
    const routine = await getMyFacultyRoutine(deps, p);
    const matched = routine.entries.filter((e) =>
      normalizeCourseKey(routineCourseCode(e)) === normalizeCourseKey(course.courseCode) &&
      batchNoKey(e.batchNo) === batchNoKey(course.batchLabel) &&
      sectionKey(e.section) === sectionKey(course.sectionLabel));
    if (matched.length > 0) routineSlots = new Set(matched.map((e) => `${e.dayOfWeek}|${e.startTime}`));
  } catch { /* keep stored schedule */ }
  const seen = new Set<string>();
  const schedule = slots
    .filter((s) => {
      const key = `${Number(s.day_of_week)}|${s.start_time}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return !routineSlots || routineSlots.has(key);
    })
    .map((s) => ({ day: DAYS[s.day_of_week], dayOfWeek: Number(s.day_of_week), startTime: s.start_time, endTime: s.end_time, room: s.room }));
  return { ...present(course), schedule };
}

export interface DashboardClass {
  /** Null for routine-derived classes with no assignment workspace. */
  sectionCourseId: string | null;
  courseCode: string;
  courseTitle: string;
  batch: string;
  section: string;
  startTime: string;
  endTime: string;
  room: string | null;
  sessionStatus: string | null;
  source: 'assignment' | 'routine';
}


/**
 * Merge workspace-schedule classes with published-routine classes
 * for the timetable (owner fix 2026-12-16, Thursday overlap).
 *
 * Production finding: Thursday 12:00–13:30 and 13:30–15:00, room
 * 408, sections D/E/F/G (Web+Project Lab, batch 60, GMN) were NOT
 * in the current published routine (v2 has only Thursday
 * 15:00–16:30, room 307, D/E/F/G combined). They were stale
 * `fac_section_schedules` rows provisioned from routine v1 —
 * workspace-sync only ever inserts missing slots, so a superseded
 * routine's slots survived and the dashboard union printed them.
 *
 * Rules: assignment rows win exact duplicates (workspace link +
 * session status); identical duplicates never repeat in a slot;
 * genuine distinct sections of a combined class all stay (owner
 * ruling: conflicts/combined classes are warnings, never hidden);
 * and when the published routine carries a course+batch+section,
 * assignment slots for that combo that are not in the routine are
 * stale leftovers and are dropped. Assignment-only combos (no
 * routine entry at all) keep their stored slots.
 */
export function mergeWeeklyClasses<T extends DashboardClass & { dayOfWeek: number }>(
  assignment: readonly T[],
  routine: readonly T[],
): T[] {
  const comboKey = (c: T) =>
    `${normalizeCourseKey(c.courseCode)}|${batchNoKey(c.batch)}|${sectionKey(c.section)}`;
  const classKey = (c: T) => `${c.dayOfWeek}|${c.startTime}|${comboKey(c)}`;
  const routineSlots = new Map<string, Set<string>>();
  for (const c of routine) {
    const slots = routineSlots.get(comboKey(c)) ?? new Set<string>();
    slots.add(`${c.dayOfWeek}|${c.startTime}`);
    routineSlots.set(comboKey(c), slots);
  }
  const seen = new Set<string>();
  const out: T[] = [];
  for (const c of assignment) {
    const key = classKey(c);
    if (seen.has(key)) continue;
    const published = routineSlots.get(comboKey(c));
    if (published && !published.has(`${c.dayOfWeek}|${c.startTime}`)) continue;
    seen.add(key);
    out.push(c);
  }
  for (const c of routine) {
    const key = classKey(c);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

/** Sunday–Thursday timetable for the week containing `date` (defaults to today), only for the caller's own classes — assignment schedule UNION published-routine classes. */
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

  const routine = await getMyFacultyRoutine(deps, p);
  const assignmentClasses: (DashboardClass & { dayOfWeek: number })[] = slots.map((s) => {
    const day = Number(s.day_of_week);
    return {
      dayOfWeek: day,
      sectionCourseId: String(s.id), courseCode: s.course_code, courseTitle: s.course_title,
      batch: s.batch_label, section: s.section_label,
      startTime: s.start_time, endTime: s.end_time, room: s.room,
      sessionStatus: sessionMap.get(`${s.id}|${dates[day]}`) ?? null,
      source: 'assignment' as const,
    };
  });
  const routineClasses: (DashboardClass & { dayOfWeek: number })[] = routine.entries.map((e) => ({
    dayOfWeek: e.dayOfWeek,
    sectionCourseId: null,
    courseCode: routineCourseCode(e),
    courseTitle: routineCourseTitle(e),
    batch: e.batchNo == null ? '' : String(e.batchNo),
    section: e.section ?? '',
    startTime: e.startTime, endTime: e.endTime, room: e.room,
    sessionStatus: null,
    source: 'routine' as const,
  }));
  const byDay = new Map<number, DashboardClass[]>(DAYS.map((_, i) => [i, []]));
  for (const c of mergeWeeklyClasses(assignmentClasses, routineClasses)) {
    const { dayOfWeek, ...rest } = c;
    byDay.get(dayOfWeek)?.push(rest);
  }
  for (const classes of byDay.values()) {
    classes.sort((a, b) => a.startTime.localeCompare(b.startTime) || a.courseCode.localeCompare(b.courseCode) || a.section.localeCompare(b.section));
  }

  const nowHHMM = deps.clock.now().toISOString().slice(11, 16);
  const days = dates.map((date, i) => ({
    dayOfWeek: i, day: DAYS[i], date, isToday: date === today,
    classes: byDay.get(i) ?? [],
  }));
  const todayDay = days.find((d) => d.date === today);
  const todays = (todayDay?.classes ?? []);
  const upcoming = days.flatMap((d) => d.classes.map((c) => ({ ...c, date: d.date, day: d.day }))).filter((c) => c.date > today || (c.date === today && c.startTime > nowHHMM)).slice(0, 5);
  return {
    weekStart: start, weekEnd: dates[4], previousWeek: addDays(start, -7), nextWeek: addDays(start, 7),
    today, days, todaysClasses: todays, upcoming, dowToday: dateToDow(today),
    // Empty-state copy inputs: distinguish "no routine published"
    // from "no classes for your short form" / "short form not set".
    routinePublished: routine.versions.length > 0,
    shortForm: routine.shortForm,
    shortFormClaimed: routine.shortFormClaimed,
  };
}
