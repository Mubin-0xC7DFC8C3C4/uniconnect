/**
 * Public catalogue + student courses — server implementation.
 *
 * The public landing page previously rendered hardcoded instructor and
 * course records (invented names, titles and terms) from
 * `src/pages/landing-page.tsx` and `src/data/demo.ts`. This module is
 * the real source of truth for both the landing page and the student
 * Courses page:
 *
 * - `getPublicCatalogImpl` — no auth. Courses offered in the active
 *   academic session, APPROVED faculty only, and honest counts. No
 *   internal ids, emails, phones or any other private field is
 *   returned: courses are keyed by their (unique) code and faculty by
 *   name. A faculty assignment pointing at a non-APPROVED profile
 *   never surfaces a name. When the published routine's teacher
 *   initial resolves to exactly one APPROVED faculty member through
 *   the shared variant short-form matching, that name is shown;
 *   otherwise the landing card omits the faculty line entirely.
 * - `getMyCoursesImpl` — the authenticated student's own enrolled
 *   courses, resolved from `enrollments` (the source of truth). No
 *   student, batch or section parameter exists to manipulate.
 *
 * Courses are the distinct courses of the active session's offerings
 * merged with the distinct courses in the CURRENT published routine
 * (routine entries → offering → course, falling back to the printed
 * course code). A published routine therefore populates the landing
 * Courses section even when no session is marked active or its
 * offerings are not in a scheduled/active state. Only when neither
 * source has a course is the catalogue empty — the landing page then
 * renders its empty state rather than invented courses. (CB-1: more than one session can be
 * `active` today; the catalogue deterministically picks the latest by
 * year, then start date, then name. The real fix is P-1 / 0030.)
 */
import type { DbPort } from "../registration/register.server.ts";
import { requireActiveStudent } from "../registration/student-status.server.ts";
import {
  initialHolders,
  loadApprovedFaculty,
} from "../faculty/approved-faculty.ts";

export type { DbPort };

async function resolveDb(deps: { db?: DbPort }): Promise<DbPort> {
  if (deps.db) return deps.db;
  const { getSql } = await import("../db.ts");
  const sql = await getSql();
  return { query: async (text, params = []) => sql.query(text, params) };
}

export interface PublicSession {
  id: string;
  name: string;
  term: string;
  year: number;
}

export interface PublicCourse {
  code: string;
  title: string;
  credit: number | null;
  type: string;
  department: string | null;
  sessionName: string | null;
  facultyName: string | null;
  facultyDesignation: string | null;
}

export interface PublicFaculty {
  name: string;
  designation: string | null;
  department: string | null;
  coursesTaught: string[];
}

export interface PublicCatalog {
  session: PublicSession | null;
  courses: PublicCourse[];
  faculty: PublicFaculty[];
  counts: {
    departments: number;
    courses: number;
    faculty: number;
    publishedItems: number;
  };
}

export interface MyCourse {
  code: string;
  title: string;
  credit: number | null;
  type: string;
  department: string | null;
  sessionName: string | null;
  semesterName: string | null;
  batchNo: number | null;
  sectionName: string | null;
  facultyName: string | null;
  room: string | null;
}

export interface MyCourses {
  enrolled: boolean;
  courses: MyCourse[];
  totalCredits: number;
}

function asStr(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === "string") return value;
  return String(value);
}

function asNum(value: unknown): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function toNum(value: unknown): number {
  const n = asNum(value);
  return n ?? 0;
}

const OFFERING_STATUSES = `('scheduled', 'active')`;

export async function getPublicCatalogImpl(deps: { db?: DbPort } = {}): Promise<PublicCatalog> {
  const db = await resolveDb(deps);

  const sessionRows = await db.query(
    `select id, name, term, year from academic_sessions
     where status = 'active'
     order by year desc, start_date desc nulls last, name desc limit 1`,
  );
  const sessionRow = sessionRows[0];
  const session: PublicSession | null = sessionRow
    ? {
        id: String(sessionRow.id),
        name: String(sessionRow.name),
        term: String(sessionRow.term),
        year: Number(sessionRow.year),
      }
    : null;

  const [courseRows, routineCourseRows, facultyRows, taughtRows, countRows, approvedFaculty] =
    await Promise.all([
    session
      ? db.query(
          `select c.code, c.title, c.credit, c.type,
                  d.name as department_name, sess.name as session_name,
                  u.name as faculty_name, fp.designation as faculty_designation
           from course_offerings o
           join courses c on c.id = o.course_id
           left join departments d on d.id = c.department_id
           left join academic_sessions sess on sess.id = o.academic_session_id
           left join faculty_profiles fp
             on fp.id = o.faculty_profile_id and fp.approval_status = 'APPROVED'
           left join "user" u on u.id = fp.user_id
           where o.academic_session_id = $1 and o.status in ${OFFERING_STATUSES}
           order by c.code`,
          [session.id],
        )
      : Promise.resolve([] as Record<string, unknown>[]),
    // Distinct courses in the current published routine. The current
    // version is authoritative; the latest published upload is only a
    // legacy fallback when no version row is marked current.
    db.query(
      `with current_routine as (
         select routine_upload_id, academic_session_id
         from routine_versions where is_current
         union all
         select id, academic_session_id from (
           select id, academic_session_id, published_at, created_at
           from routine_uploads
           where status = 'published'
             and not exists (select 1 from routine_versions where is_current)
           order by published_at desc nulls last, created_at desc limit 1
         ) legacy
       )
       select distinct
              c.code, c.title, c.credit, c.type,
              d.name as department_name, sess.name as session_name,
              sess.id as session_id, sess.term as session_term, sess.year as session_year,
              u.name as faculty_name, fp.designation as faculty_designation,
              re.faculty_short_form_raw as faculty_initial
       from current_routine cr
       join routine_entries re
         on re.routine_upload_id = cr.routine_upload_id
        and re.match_status <> 'removed'
       left join course_offerings o on o.id = re.course_offering_id
       join courses c
         on c.id = o.course_id
         or (o.id is null and re.course_code_raw is not null
             and upper(regexp_replace(c.code, '[^A-Za-z0-9]', '', 'g'))
               = upper(regexp_replace(re.course_code_raw, '[^A-Za-z0-9]', '', 'g')))
       left join departments d on d.id = c.department_id
       left join academic_sessions sess on sess.id = cr.academic_session_id
       left join faculty_profiles fp
         on fp.id = coalesce(re.faculty_profile_id, o.faculty_profile_id)
        and fp.approval_status = 'APPROVED'
       left join "user" u on u.id = fp.user_id
       order by code, faculty_name nulls last, faculty_initial`,
    ),
    db.query(
      `select u.id as user_id, u.name as name,
              coalesce(hp.designation, mp.designation) as designation,
              coalesce(d.name, mp.department) as department
       from "user" u
       left join faculty_profiles hp
         on hp.user_id = u.id and hp.approval_status = 'APPROVED'
       left join fac_faculty_profiles mp
         on mp.user_id = u.id and mp.approval_status = 'APPROVED'
       left join departments d on d.id = hp.department_id
       where hp.id is not null or mp.id is not null
       order by u.name`,
    ),
    session
      ? db.query(
          `select fp.user_id as user_id, c.code as code, c.title as title
           from course_offerings o
           join courses c on c.id = o.course_id
           join faculty_profiles fp on fp.id = o.faculty_profile_id
           where o.academic_session_id = $1 and o.status in ${OFFERING_STATUSES}
             and fp.approval_status = 'APPROVED'
           union
           select ffp.user_id as user_id, c.code as code, c.title as title
           from fac_section_courses sc
           join fac_faculty_profiles ffp on ffp.id = sc.faculty_profile_id
           join course_offerings o on o.id = sc.course_offering_id
           join courses c on c.id = o.course_id
           where o.academic_session_id = $1 and o.status in ${OFFERING_STATUSES}
             and sc.active = true and ffp.approval_status = 'APPROVED'
           order by 2`,
          [session.id],
        )
      : Promise.resolve([] as Record<string, unknown>[]),
    Promise.all([
      db.query(`select count(*)::int as n from departments`),
      db.query(`select count(*)::int as n from events_news where status = 'published'`),
    ]),
    loadApprovedFaculty((text, params) => db.query(text, params)),
    ]);

  const taughtByUser = new Map<string, string[]>();
  for (const r of taughtRows) {
    const userId = String(r.user_id);
    const label = `${String(r.code)} ${String(r.title)}`;
    const list = taughtByUser.get(userId) ?? [];
    if (!list.includes(label)) list.push(label);
    taughtByUser.set(userId, list);
  }

  const toCourse = (r: Record<string, unknown>): PublicCourse => ({
    code: String(r.code),
    title: String(r.title),
    credit: asNum(r.credit),
    type: String(r.type),
    department: asStr(r.department_name),
    sessionName: asStr(r.session_name),
    facultyName: asStr(r.faculty_name),
    facultyDesignation: asStr(r.faculty_designation),
  });
  // Distinct by course code (one course runs in many sections):
  // active-session offerings win, published-routine courses fill in
  // the rest, and a row naming approved faculty beats one without.
  const courseByCode = new Map<string, PublicCourse>();
  for (const course of [...routineCourseRows.map(toCourse), ...courseRows.map(toCourse)]) {
    const existing = courseByCode.get(course.code);
    if (!existing || (existing.facultyName === null && course.facultyName !== null)) {
      courseByCode.set(course.code, course);
    }
  }
  // Published-routine teacher initials are the fallback faculty
  // source for landing cards. Resolve them through the shared
  // variant short-form candidates and sole-approved-holder guard:
  // exactly one distinct approved holder across the course's
  // routine entries may be named. Unknown, ambiguous, or multiple
  // distinct holders leave facultyName null, and the landing page
  // omits the faculty line rather than inventing an assignment.
  const initialsByCode = new Map<string, Set<string>>();
  for (const row of routineCourseRows) {
    const initial = asStr(row.faculty_initial)?.trim().toUpperCase();
    if (!initial) continue;
    const code = String(row.code);
    const initials = initialsByCode.get(code) ?? new Set<string>();
    initials.add(initial);
    initialsByCode.set(code, initials);
  }
  const designationByUserId = new Map(
    facultyRows.map((row) => [String(row.user_id), asStr(row.designation)]),
  );
  for (const course of courseByCode.values()) {
    if (course.facultyName !== null) continue;
    const holders = new Map<string, (typeof approvedFaculty)[number]>();
    for (const initial of initialsByCode.get(course.code) ?? []) {
      const matches = initialHolders(initial, approvedFaculty);
      if (matches.length === 1) holders.set(matches[0].userId, matches[0]);
    }
    if (holders.size !== 1) continue;
    const [holder] = holders.values();
    if (!holder.fullName) continue;
    course.facultyName = holder.fullName;
    course.facultyDesignation =
      designationByUserId.get(holder.userId) ?? course.facultyDesignation;
  }
  const courses: PublicCourse[] = [...courseByCode.values()].sort((a, b) =>
    a.code.localeCompare(b.code),
  );
  // No active session but a published routine: label the catalogue
  // with the routine's session instead of showing none.
  const routineSessionRow = routineCourseRows.find((r) => r.session_id != null);
  const effectiveSession: PublicSession | null =
    session ??
    (routineSessionRow
      ? {
          id: String(routineSessionRow.session_id),
          name: String(routineSessionRow.session_name),
          term: String(routineSessionRow.session_term),
          year: Number(routineSessionRow.session_year),
        }
      : null);

  // The public shape carries no internal ids: the query above selects
  // user_id only to join the courses-taught map, and it is dropped
  // here before returning.
  const faculty: PublicFaculty[] = facultyRows.map((r) => ({
    name: String(r.name),
    designation: asStr(r.designation),
    department: asStr(r.department),
    coursesTaught: taughtByUser.get(String(r.user_id)) ?? [],
  }));

  const counts = {
    departments: toNum(countRows[0][0]?.n),
    courses: courses.length,
    faculty: faculty.length,
    publishedItems: toNum(countRows[1][0]?.n),
  };

  return { session: effectiveSession, courses, faculty, counts };
}

export async function getMyCoursesImpl(
  userId: string,
  deps: { db?: DbPort } = {},
): Promise<MyCourses> {
  const db = await resolveDb(deps);
  await requireActiveStudent(userId, db);
  const rows = await db.query(
    `select c.code, c.title, c.credit, c.type,
            d.name as department_name, sess.name as session_name,
            sem.name as semester_name, b.batch_no, s.name as section_name,
            u.name as faculty_name, o.room as room
     from enrollments e
     join course_offerings o on o.id = e.course_offering_id
     join courses c on c.id = o.course_id
     left join departments d on d.id = c.department_id
     left join academic_sessions sess on sess.id = o.academic_session_id
     left join semesters sem on sem.id = o.semester_id
     left join batches b on b.id = e.batch_id
     left join sections s on s.id = e.section_id
     left join faculty_profiles fp
       on fp.id = o.faculty_profile_id and fp.approval_status = 'APPROVED'
     left join "user" u on u.id = fp.user_id
     where e.student_user_id = $1 and e.status = 'enrolled'
     order by sess.year desc nulls last, c.code`,
    [userId],
  );
  const courses: MyCourse[] = rows.map((r) => ({
    code: String(r.code),
    title: String(r.title),
    credit: asNum(r.credit),
    type: String(r.type),
    department: asStr(r.department_name),
    sessionName: asStr(r.session_name),
    semesterName: asStr(r.semester_name),
    batchNo: asNum(r.batch_no),
    sectionName: asStr(r.section_name),
    facultyName: asStr(r.faculty_name),
    room: asStr(r.room),
  }));
  const totalCredits = courses.reduce((sum, c) => sum + (c.credit ?? 0), 0);
  return { enrolled: courses.length > 0, courses, totalCredits };
}
