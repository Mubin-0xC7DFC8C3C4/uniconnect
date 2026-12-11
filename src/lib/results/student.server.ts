/**
 * Student results / transcript — server implementation (Phase 2 Stage B).
 *
 * Access is enforced by construction: the function takes ONLY the
 * authenticated caller's `userId` (from `authMiddleware`) — there is no
 * student-id parameter to manipulate. Only records with
 * `is_published = true` for that user are returned, grouped by
 * semester, with the seven-column field order of the official result
 * sheet: serial number, Student ID, Course Code, Course Title, Letter
 * Grade, Grade Point, Status. The overall CGPA is computed live from
 * all published records when the grading policy is configured; when it
 * is not, the CGPA is null with the reason, never an invented number.
 */
import type { DbPort } from "../registration/register.server.ts";
import { computeCgpa, parsePolicies } from "./cgpa.server.ts";
import { requireActiveStudent } from "../registration/student-status.server.ts";

export type { DbPort };

async function resolveDb(deps: { db?: DbPort }): Promise<DbPort> {
  if (deps.db) return deps.db;
  const { getSql } = await import("../db.ts");
  const sql = await getSql();
  return { query: async (text, params = []) => sql.query(text, params) };
}

function toNum(value: unknown): number | null {
  if (value == null) return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

export interface MyResultRow {
  studentId: string;
  courseCode: string | null;
  courseTitle: string | null;
  credit: number | null;
  letterGrade: string | null;
  gradePoint: number | null;
  status: string;
  attemptNo: number;
}

export interface MyResultSemester {
  semesterId: string | null;
  semesterName: string | null;
  sessionName: string | null;
  records: MyResultRow[];
  gpa: number | null;
  creditsAttempted: number;
  creditsCompleted: number;
  finalized: boolean;
}

export interface MyResults {
  studentId: string | null;
  name: string | null;
  department: string | null;
  batch: string | null;
  /**
   * Phase 2F (final update §8.3): the student's section, read from
   * their latest enrollment — never from free text. Null when the
   * student has no enrollment yet (pre-0027 approval, completion
   * pending); the page then shows no section rather than inventing
   * one.
   */
  section: string | null;
  semesters: MyResultSemester[];
  overallCgpa: number | null;
  cgpaBlockedReason: string | null;
  totalCreditsCompleted: number;
}

export async function getMyResultsImpl(
  userId: string,
  deps: { db?: DbPort } = {},
): Promise<MyResults> {
  const db = await resolveDb(deps);
  // Defence in depth (SEC-33, H2 2026-11-30): refuse a non-active student
  // on direct server-function calls, not just page navigation.
  await requireActiveStudent(userId, db);
  const profileRows = await db.query(
    `select full_name, student_id, department, batch
     from student_profiles where user_id = $1 limit 1`,
    [userId],
  );
  const profile = profileRows[0];
  // Phase 2F (final update §8.3): batch + section come from the
  // student's latest ENROLLMENT (the authoritative academic
  // identity, A5) — never from the profile's free-text batch. The
  // batch/section is uniform across a student's enrollments by
  // construction, so the latest row by enrolment time is the
  // identity; a student with no enrollment falls back to the
  // profile's free-text batch and no section.
  const enrollmentRows = await db.query(
    `select b.name as batch_name, s.name as section_name
     from enrollments e
     join batches b on b.id = e.batch_id
     join sections s on s.id = e.section_id
     where e.student_user_id = $1
     order by e.created_at desc limit 1`,
    [userId],
  );
  const enrollment = enrollmentRows[0];
  const rows = await db.query(
    `select rr.student_id_raw, rr.course_code_raw, rr.course_title_raw,
            c.credit, rr.letter_grade, rr.grade_point, rr.status, rr.attempt_no,
            rr.semester_id, sem.name as semester_name, sess.name as session_name,
            rr.course_id
     from result_records rr
     left join courses c on c.id = rr.course_id
     left join semesters sem on sem.id = rr.semester_id
     left join academic_sessions sess on sess.id = rr.academic_session_id
     where rr.student_user_id = $1 and rr.is_published and not rr.is_voided
     order by sess.year, sess.term, sem.name, rr.course_code_raw`,
    [userId],
  );
  const cgpaRows = await db.query(
    `select semester_id, gpa, credits_attempted, credits_completed, is_finalized
     from cgpa_records where student_user_id = $1`,
    [userId],
  );
  const cgpaBySemester = new Map(
    cgpaRows.map((r) => [
      String(r.semester_id ?? ""),
      {
        gpa: toNum(r.gpa),
        creditsAttempted: toNum(r.credits_attempted) ?? 0,
        creditsCompleted: toNum(r.credits_completed) ?? 0,
        finalized: r.is_finalized === true,
      },
    ]),
  );
  const bySemester = new Map<string, MyResultSemester>();
  for (const r of rows) {
    const key = String(r.semester_id ?? "");
    let sem = bySemester.get(key);
    if (!sem) {
      const cg = cgpaBySemester.get(key);
      sem = {
        semesterId: (r.semester_id as string | null) ?? null,
        semesterName: (r.semester_name as string | null) ?? null,
        sessionName: (r.session_name as string | null) ?? null,
        records: [],
        gpa: cg?.gpa ?? null,
        creditsAttempted: cg?.creditsAttempted ?? 0,
        creditsCompleted: cg?.creditsCompleted ?? 0,
        finalized: cg?.finalized ?? false,
      };
      bySemester.set(key, sem);
    }
    sem.records.push({
      studentId: String(r.student_id_raw),
      courseCode: (r.course_code_raw as string | null) ?? null,
      courseTitle: (r.course_title_raw as string | null) ?? null,
      credit: toNum(r.credit),
      letterGrade: (r.letter_grade as string | null) ?? null,
      gradePoint: toNum(r.grade_point),
      status: String(r.status),
      attemptNo: toNum(r.attempt_no) ?? 1,
    });
  }
  // Overall CGPA from all published records, when the policy exists.
  let overallCgpa: number | null = null;
  let cgpaBlockedReason: string | null = null;
  if (rows.length > 0) {
    const policyRows = await db.query(
      `select key, value from academic_policies where key in ('grading_scale','pass_mark','retake_policy')`,
    );
    const policies = parsePolicies(
      policyRows.map((r) => ({ key: String(r.key), value: r.value as unknown })),
    );
    if (!policies.gradingScale || policies.missing.length > 0) {
      cgpaBlockedReason = `Overall CGPA is not finalised — the grading policy is not configured (missing: ${policies.missing.join(", ")}).`;
    } else {
      try {
        const computed = computeCgpa(
          rows.map((r) => ({
            studentUserId: userId,
            courseId: String(r.course_id ?? r.course_code_raw ?? ""),
            credit: toNum(r.credit) ?? 0,
            letterGrade: (r.letter_grade as string | null) ?? null,
            gradePoint: toNum(r.grade_point),
            attemptNo: toNum(r.attempt_no) ?? 1,
          })),
          policies.gradingScale,
        );
        overallCgpa = computed.cgpa;
      } catch {
        cgpaBlockedReason = "Overall CGPA could not be calculated from the published grading policy.";
      }
    }
  }
  const semesters = [...bySemester.values()];
  return {
    studentId: profile ? String(profile.student_id) : null,
    name: profile ? String(profile.full_name) : null,
    department: profile ? ((profile.department as string | null) ?? null) : null,
    batch: enrollment
      ? ((enrollment.batch_name as string | null) ?? null)
      : profile
        ? ((profile.batch as string | null) ?? null)
        : null,
    section: enrollment ? ((enrollment.section_name as string | null) ?? null) : null,
    semesters,
    overallCgpa,
    cgpaBlockedReason,
    totalCreditsCompleted: semesters.reduce((a, s) => a + s.creditsCompleted, 0),
  };
}
