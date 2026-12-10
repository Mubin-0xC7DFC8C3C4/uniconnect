/**
 * Student profile — server implementation.
 *
 * The student's own identity, read from `student_profiles` (the
 * registration record) plus the `user` row (email / display-name
 * fallback). Batch/section/session come from the latest ENROLLMENT,
 * never from free text — the same rule `getMyResultsImpl` uses.
 *
 * This deliberately does NOT call `requireActiveStudent`: reading
 * one's own identity is not an academic-data access, and a
 * suspended/rejected student must still be able to see their own
 * status (the same reasoning as the verification-status reads).
 * The route gate keeps non-active students off the profile page
 * itself; a direct server-function call returns only the caller's
 * own row.
 */
import type { DbPort } from "../registration/register.server.ts";

export type { DbPort };

async function resolveDb(deps: { db?: DbPort }): Promise<DbPort> {
  if (deps.db) return deps.db;
  const { getSql } = await import("../db.ts");
  const sql = await getSql();
  return { query: async (text, params = []) => sql.query(text, params) };
}

export interface MyProfile {
  name: string | null;
  email: string | null;
  studentId: string | null;
  department: string | null;
  batch: string | null;
  section: string | null;
  sessionName: string | null;
  status: string | null;
  activatedAt: string | null;
  enrolled: boolean;
}

function asStr(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === "string") return value;
  return String(value);
}

function toIso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return String(value);
}

export async function getMyProfileImpl(
  userId: string,
  deps: { db?: DbPort } = {},
): Promise<MyProfile> {
  const db = await resolveDb(deps);
  const profileRows = await db.query(
    `select sp.full_name, sp.student_id, sp.department, sp.batch, sp.status, sp.activated_at,
            u.email as user_email, u.name as user_name
     from student_profiles sp
     left join "user" u on u.id = sp.user_id
     where sp.user_id = $1 limit 1`,
    [userId],
  );
  const profile = profileRows[0];
  const enrollmentRows = await db.query(
    `select s.name as section_name, sess.name as session_name
     from enrollments e
     join sections s on s.id = e.section_id
     left join course_offerings o on o.id = e.course_offering_id
     left join academic_sessions sess on sess.id = o.academic_session_id
     where e.student_user_id = $1 and e.status = 'enrolled'
     order by e.enrolled_at desc limit 1`,
    [userId],
  );
  const enrollment = enrollmentRows[0];
  return {
    name: asStr(profile?.full_name) ?? asStr(profile?.user_name),
    email: asStr(profile?.user_email),
    studentId: asStr(profile?.student_id),
    department: asStr(profile?.department),
    batch: asStr(profile?.batch),
    section: asStr(enrollment?.section_name),
    sessionName: asStr(enrollment?.session_name),
    status: asStr(profile?.status),
    activatedAt: toIso(profile?.activated_at),
    enrolled: Boolean(enrollment),
  };
}
