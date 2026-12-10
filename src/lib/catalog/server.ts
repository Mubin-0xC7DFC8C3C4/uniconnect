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
 *   never surfaces a name — the course shows "faculty assignment
 *   pending" instead.
 * - `getMyCoursesImpl` — the authenticated student's own enrolled
 *   courses, resolved from `enrollments` (the source of truth). No
 *   student, batch or section parameter exists to manipulate.
 *
 * If there is no active academic session, or no offering in it, the
 * catalogue is empty — the landing page renders its empty state
 * rather than invented courses. (CB-1: more than one session can be
 * `active` today; the catalogue deterministically picks the latest by
 * year, then start date, then name. The real fix is P-1 / 0030.)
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

  const [courseRows, facultyRows, taughtRows, countRows] = await Promise.all([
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
  ]);

  const taughtByUser = new Map<string, string[]>();
  for (const r of taughtRows) {
    const userId = String(r.user_id);
    const label = `${String(r.code)} ${String(r.title)}`;
    const list = taughtByUser.get(userId) ?? [];
    if (!list.includes(label)) list.push(label);
    taughtByUser.set(userId, list);
  }

  const courses: PublicCourse[] = courseRows.map((r) => ({
    code: String(r.code),
    title: String(r.title),
    credit: asNum(r.credit),
    type: String(r.type),
    department: asStr(r.department_name),
    sessionName: asStr(r.session_name),
    facultyName: asStr(r.faculty_name),
    facultyDesignation: asStr(r.faculty_designation),
  }));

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

  return { session, courses, faculty, counts };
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
