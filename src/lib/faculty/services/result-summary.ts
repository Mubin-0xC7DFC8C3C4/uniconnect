/**
 * Faculty result summary (Phase 2D, PDF p. 4).
 *
 * Per assigned course (linked offerings ONLY): course code, course
 * name, section, total students, passed, failed, and the grade
 * distribution — computed from STORED, officially published grades,
 * never from guessed values.
 *
 * SCOPE (server-side, no parameters to forge — the function takes
 * only the authenticated principal, exactly like `routine-read.ts`):
 * 1. `requireApprovedFaculty` — the caller's module profile.
 * 2. The caller's linked offerings: `fac_section_courses` rows owned
 *    by the module profile with a 0022 `course_offering_id`, plus
 *    offerings whose `faculty_profile_id` is the caller's host
 *    profile (populated on approval in Phase 2a). Either path
 *    assigns the offering; an offering matching both is one course,
 *    not two.
 * 3. Only `is_published` records count, and only for students
 *    ENROLLED in that offering (`enrollments` — the authoritative
 *    identity source). A published record for a student who is not
 *    enrolled in the offering (e.g. a retake student from another
 *    section, or a record whose student has no enrollment) is never
 *    counted here: the faculty member sees their own class, not the
 *    whole course.
 *
 * ONE GRADE PER STUDENT: a student with several attempts of the same
 * course in the same semester counts once, at their LATEST attempt
 * (highest `attempt_no`). Retakes are new rows, never overwrites,
 * so the choice of counted attempt is stated here rather than
 * hidden: latest. (When the institution configures a `best`
 * retake mode, the CGPA maths honours it — this summary stays on
 * latest until the owner rules otherwise; see the report.)
 *
 * PASS/FAIL (blocked, not invented): passed/failed need the
 * configured `grading_scale.passing_grades` (A7). When the policies
 * are unconfigured the distribution still shows from stored grades,
 * but `passed`/`failed` are null with `passFailBlockedReason` — the
 * same blocked-not-invented rule as `cgpaBlockedReason` on the
 * student page. F*(R) and F*(S) are DISTINCT distribution buckets
 * (see `result-schema.ts`); a plain first-attempt F has its own
 * bucket and counts as failed whenever a policy exists (F is never
 * in `passing_grades`).
 *
 * DOWNLOAD: the single top-level Download (.xlsx) action is Phase
 * 2E, gated on the XLSX library decision (D-4). This service exposes
 * no download endpoint; the page renders the button DISABLED with
 * that note — never a dead button that looks live (same pattern as
 * the 2B attendance download).
 */
import type { Principal } from "../adapters/interfaces.ts";
import type { Deps } from "./context.ts";
import { requireApprovedFaculty } from "./guards.ts";
import {
  GRADE_DISTRIBUTION_ORDER,
  displayGrade,
} from "../../results/result-schema.ts";
import { parsePolicies } from "../../results/cgpa.server.ts";

export interface FacultyResultSummary {
  offeringId: string;
  /** The caller's `fac_section_courses` row linking this offering (Phase 2E: the results `.xlsx` download is anchored on a section course). Null for offerings assigned only via the host-profile pointer. */
  sectionCourseId: string | null;
  courseCode: string | null;
  courseTitle: string | null;
  batchNo: number | null;
  batchLabel: string | null;
  section: string | null;
  semesterName: string | null;
  sessionName: string | null;
  totalStudents: number;
  /** Null when the grading policy is unconfigured (blocked, not invented). */
  passed: number | null;
  /** Null when the grading policy is unconfigured (blocked, not invented). */
  failed: number | null;
  /** Counts per display grade (A+, A, …, F*(R), F*(S), F) — zero-filled. */
  distribution: Record<string, number>;
  /** Latest publication time among the counted records, or null when none. */
  publishedAt: string | null;
}

export interface FacultyResults {
  hostFacultyProfileId: string | null;
  linkedOfferingIds: string[];
  summaries: FacultyResultSummary[];
  /** Non-null when pass/fail could not be computed (policies missing). */
  passFailBlockedReason: string | null;
}

function toIso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

interface OfferingRow {
  id: string;
  course_id: string;
  course_code: string | null;
  course_title: string | null;
  batch_no: number | null;
  section_name: string | null;
  semester_id: string | null;
  semester_name: string | null;
  session_id: string | null;
  session_name: string | null;
}

export async function getMyFacultyResults(
  deps: Deps,
  p: Principal | null,
): Promise<FacultyResults> {
  const { profile } = await requireApprovedFaculty(deps, p);

  const host = await deps.db.get<{ id: string }>(
    "SELECT id FROM faculty_profiles WHERE user_id = ?",
    [profile.userId],
  );
  const hostFacultyProfileId = host ? String(host.id) : null;

  const linked = await deps.db.all<{ id: string; course_offering_id: string }>(
    `SELECT id, course_offering_id FROM fac_section_courses
      WHERE faculty_profile_id = ? AND active = true AND course_offering_id IS NOT NULL`,
    [profile.id],
  );
  const linkedOfferingIds = linked.map((r) => String(r.course_offering_id));
  // Section-course anchor per offering (Phase 2E download). First
  // row wins if an offering were ever linked twice.
  const sectionCourseByOffering = new Map<string, string>();
  for (const r of linked) {
    const offeringId = String(r.course_offering_id);
    if (!sectionCourseByOffering.has(offeringId)) {
      sectionCourseByOffering.set(offeringId, String(r.id));
    }
  }

  // Offerings assigned via the host profile pointer (the offering
  // itself names this faculty member) — the second path, mirroring
  // routine-read.ts.
  let hostOfferingIds: string[] = [];
  if (hostFacultyProfileId) {
    const rows = await deps.db.all<{ id: string }>(
      `SELECT id FROM course_offerings WHERE faculty_profile_id = ?`,
      [hostFacultyProfileId],
    );
    hostOfferingIds = rows.map((r) => String(r.id));
  }
  const offeringIds = [...new Set([...linkedOfferingIds, ...hostOfferingIds])];
  if (offeringIds.length === 0) {
    return {
      hostFacultyProfileId,
      linkedOfferingIds: [],
      summaries: [],
      passFailBlockedReason: null,
    };
  }

  // Grading policy for pass/fail (A7). Missing/malformed → blocked,
  // never invented; the distribution below still shows.
  const policyRows = await deps.db.all<{ key: string; value: unknown }>(
    `SELECT key, value FROM academic_policies
      WHERE key IN ('grading_scale', 'pass_mark', 'retake_policy')`,
  );
  // The module DB layer returns jsonb as a string while the host SQL
  // layer returns it parsed — normalise here so the shared policy
  // parser sees an object either way. An unparseable string is left
  // as-is, and parsePolicies flags it malformed (blocked, not guessed).
  const policies = parsePolicies(
    policyRows.map((r) => {
      let value: unknown = r.value;
      if (typeof value === "string") {
        try {
          value = JSON.parse(value) as unknown;
        } catch {
          // Leave the raw string: parsePolicies reports it malformed.
        }
      }
      return { key: String(r.key), value };
    }),
  );
  const passing =
    policies.gradingScale && policies.missing.length === 0
      ? new Set(policies.gradingScale.passingGrades.map((g) => g.toUpperCase()))
      : null;
  const passFailBlockedReason =
    passing === null
      ? `Pass/fail is unavailable — the grading policy is not configured (missing: ${policies.missing.join(", ")}). Configure it in Academic management before pass/fail counts can be shown.`
      : null;

  const placeholders = offeringIds.map(() => "?").join(", ");
  const offerings = await deps.db.all<OfferingRow>(
    `SELECT o.id, o.course_id, c.code AS course_code, c.title AS course_title,
            b.batch_no, s.name AS section_name,
            o.semester_id, sem.name AS semester_name,
            o.academic_session_id AS session_id, sess.name AS session_name
       FROM course_offerings o
       LEFT JOIN courses c ON c.id = o.course_id
       LEFT JOIN batches b ON b.id = o.batch_id
       LEFT JOIN sections s ON s.id = o.section_id
       LEFT JOIN semesters sem ON sem.id = o.semester_id
       LEFT JOIN academic_sessions sess ON sess.id = o.academic_session_id
      WHERE o.id IN (${placeholders})
      ORDER BY b.batch_no, s.name, c.code`,
    offeringIds,
  );

  const summaries: FacultyResultSummary[] = [];
  for (const o of offerings) {
    // Published records for students ENROLLED in this offering, for
    // this offering's course/session/semester. One row per student
    // (latest attempt wins) — selection happens in code so the
    // "latest attempt" rule is explicit and testable.
    const rows = await deps.db.all<{
      student_user_id: string;
      letter_grade: string | null;
      status: string;
      attempt_no: number;
      published_at: unknown;
    }>(
      `SELECT rr.student_user_id, rr.letter_grade, rr.status, rr.attempt_no, rr.published_at
         FROM result_records rr
         JOIN enrollments e
           ON e.student_user_id = rr.student_user_id
          AND e.course_offering_id = ?
          AND e.status = 'enrolled'
        WHERE rr.is_published
          AND rr.course_id = ?
          AND rr.academic_session_id IS NOT DISTINCT FROM ?
          AND rr.semester_id IS NOT DISTINCT FROM ?`,
      [o.id, o.course_id, o.session_id, o.semester_id],
    );
    const latestByStudent = new Map<
      string,
      { letterGrade: string | null; status: string; attemptNo: number; publishedAt: unknown }
    >();
    for (const r of rows) {
      const key = String(r.student_user_id);
      const prev = latestByStudent.get(key);
      if (!prev || Number(r.attempt_no) > prev.attemptNo) {
        latestByStudent.set(key, {
          letterGrade: (r.letter_grade as string | null) ?? null,
          status: String(r.status),
          attemptNo: Number(r.attempt_no),
          publishedAt: r.published_at,
        });
      }
    }
    const distribution: Record<string, number> = {};
    for (const grade of GRADE_DISTRIBUTION_ORDER) distribution[grade] = 0;
    let passed: number | null = passing === null ? null : 0;
    let failed: number | null = passing === null ? null : 0;
    let publishedAt: string | null = null;
    for (const rec of latestByStudent.values()) {
      const display = displayGrade(rec.letterGrade, rec.status);
      if (display !== null && display in distribution) {
        distribution[display] += 1;
      } else if (display !== null) {
        distribution[display] = (distribution[display] ?? 0) + 1;
      }
      if (passing !== null) {
        const isPass =
          rec.letterGrade !== null && passing.has(rec.letterGrade.toUpperCase());
        if (isPass) passed = (passed ?? 0) + 1;
        else failed = (failed ?? 0) + 1;
      }
      const at = toIso(rec.publishedAt);
      if (at !== null && (publishedAt === null || at > publishedAt)) publishedAt = at;
    }
    const batchNo = o.batch_no == null ? null : Number(o.batch_no);
    summaries.push({
      offeringId: String(o.id),
      sectionCourseId: sectionCourseByOffering.get(String(o.id)) ?? null,
      courseCode: (o.course_code as string | null) ?? null,
      courseTitle: (o.course_title as string | null) ?? null,
      batchNo,
      batchLabel:
        batchNo == null
          ? null
          : o.section_name
            ? `${batchNo} (${o.section_name})`
            : `${batchNo}`,
      section: (o.section_name as string | null) ?? null,
      semesterName: (o.semester_name as string | null) ?? null,
      sessionName: (o.session_name as string | null) ?? null,
      totalStudents: latestByStudent.size,
      passed,
      failed,
      distribution,
      publishedAt,
    });
  }

  return {
    hostFacultyProfileId,
    linkedOfferingIds: offeringIds,
    summaries,
    passFailBlockedReason,
  };
}
