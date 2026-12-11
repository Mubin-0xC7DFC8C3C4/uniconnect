/**
 * Result matching (Phase 2 Stage A, design doc §6).
 *
 * Primary key = the UNIQUE Student ID (Roll Number). Never match by name
 * alone. Unknown IDs, duplicates, missing fields, invalid course codes,
 * wrong semester/session, ambiguous extraction, and inconsistent records
 * are all flagged for Admin correction — never silently dropped or
 * guessed.
 *
 * Pure functions over a small `ResultDb` port (implemented by
 * createSqlResultDb over getSql()) so the logic is unit-testable.
 */
import type { ExtractedResultRecord } from "./extract.server.ts";
import { getSql } from "../db.ts";
import { normalizeStudentId } from "../registration/normalize-student-id.ts";
import { validateGradePair } from "./result-schema.ts";

export type ResultMatchStatus =
  | "matched"
  | "unknown_student"
  | "duplicate"
  | "missing_field"
  | "invalid_course"
  | "wrong_semester"
  | "ambiguous"
  | "inconsistent";

export interface MatchedResultRecord extends ExtractedResultRecord {
  matchStatus: ResultMatchStatus;
  matchNotes: string | null;
  studentUserId: string | null;
  courseId: string | null;
  credit: string | null;
  attemptNo: number;
}

export interface ResultDb {
  findStudentByStudentId(studentId: string): Promise<{ userId: string } | null>;
  findCourseByCode(code: string): Promise<{ id: string; credit: string | null } | null>;
  /** True when this student already has a record for the course/semester/session/attempt. */
  existingAttempt(studentUserId: string, courseId: string, semesterId: string | null, sessionId: string | null, attemptNo: number): Promise<boolean>;
}

export function createSqlResultDb(
  sqlProvider: () => Promise<import("../db.ts").Sql> = getSql,
): ResultDb {
  const query = async <T>(text: string, params: unknown[]): Promise<T[]> => {
    const sql = await sqlProvider();
    return sql.query<T>(text, params);
  };
  return {
    async findStudentByStudentId(studentId) {
      // Dash normalisation (2026-12-11): registration stores the ID
      // normalised (232999101), but result PDFs print it dashed
      // (232-999-101). Both sides are stripped of dashes/spaces, so
      // the dashed PDF form matches the stored form. The SQL-side
      // replace chain mirrors normalizeStudentId; the unique index
      // on upper(btrim(student_id)) is NOT dash-aware, so it cannot
      // be used for this lookup.
      const rows = await query<{ user_id: string }>(
        `select user_id from student_profiles where replace(replace(upper(btrim(student_id)), '-', ''), ' ', '') = $1 limit 1`,
        [normalizeStudentId(studentId)],
      );
      return rows[0] ? { userId: rows[0].user_id } : null;
    },
    async findCourseByCode(code) {
      const rows = await query<{ id: string; credit: string | null }>(
        `select id, credit from courses where upper(btrim(code)) = $1 limit 1`,
        [code.trim().toUpperCase()],
      );
      return rows[0] ?? null;
    },
    async existingAttempt(studentUserId, courseId, semesterId, sessionId, attemptNo) {
      const rows = await query<{ id: string }>(
        `select id from result_records
          where student_user_id = $1 and course_id = $2
            and semester_id is not distinct from $3
            and academic_session_id is not distinct from $4
            and attempt_no = $5 limit 1`,
        [studentUserId, courseId, semesterId, sessionId, attemptNo],
      );
      return rows.length > 0;
    },
  };
}

export interface ResultMatchSummary {
  total: number;
  matched: number;
  unknownStudent: number;
  duplicate: number;
  missingField: number;
  invalidCourse: number;
  wrongSemester: number;
  ambiguous: number;
  inconsistent: number;
}

/**
 * Match extracted records.
 *
 * `semesterId`/`academicSessionId` are the Admin-selected targets for
 * this upload. `expectedSemesterName` (e.g. "3rd year 1st term" from the
 * PDF header) is compared against the target semester when supplied: a
 * mismatch flags `wrong_semester` instead of importing results into the
 * wrong semester.
 *
 * Retakes: when a matched student already has an attempt for the same
 * course/semester/session, the record is flagged `duplicate` for Admin
 * review — the Admin decides whether it is a retake (new attempt_no)
 * or a true duplicate. The DB unique constraint is the backstop: a
 * retake is NEVER written over attempt 1.
 */
export async function matchResultRecords(
  records: ExtractedResultRecord[],
  db: ResultDb,
  opts: {
    semesterId: string | null;
    academicSessionId: string | null;
    expectedSemesterName?: string | null;
    targetSemesterName?: string | null;
  },
): Promise<{ records: MatchedResultRecord[]; summary: ResultMatchSummary }> {
  const studentCache = new Map<string, { userId: string } | null>();
  const courseCache = new Map<string, { id: string; credit: string | null } | null>();
  const summary: ResultMatchSummary = {
    total: records.length,
    matched: 0,
    unknownStudent: 0,
    duplicate: 0,
    missingField: 0,
    invalidCourse: 0,
    wrongSemester: 0,
    ambiguous: 0,
    inconsistent: 0,
  };
  const out: MatchedResultRecord[] = [];
  // (student, course, semester, session) keys already matched IN
  // THIS BATCH. The DB check below only sees rows from earlier
  // pages/uploads, so two copies of the same student/course on the
  // same page would both look "matched" and then collide on the
  // unique index at insert time — a hard extraction failure instead
  // of a flagged duplicate. The in-batch set closes that gap: the
  // second copy is flagged `duplicate` for Admin review.
  const seenInBatch = new Set<string>();
  const wrongSemester =
    opts.expectedSemesterName &&
    opts.targetSemesterName &&
    opts.expectedSemesterName.trim().toLowerCase() !== opts.targetSemesterName.trim().toLowerCase();

  for (const r of records) {
    const notes: string[] = [];
    let status: ResultMatchStatus = "matched";

    if (!r.studentIdRaw || !r.courseCodeRaw) {
      status = "missing_field";
      notes.push("missing student ID or course code");
    }
    if (r.letterGrade === null && r.gradePoint === null) {
      if (status === "matched") status = "inconsistent";
      notes.push("record has neither a letter grade nor a grade point");
    }
    if (r.letterGrade === null && r.gradePoint !== null) {
      if (status === "matched") status = "inconsistent";
      notes.push("grade point without a letter grade");
    }
    if (r.letterGrade !== null && r.gradePoint === null) {
      if (status === "matched") status = "inconsistent";
      notes.push("letter grade without a grade point");
    }
    if (r.ambiguous && status === "matched") {
      status = "ambiguous";
      notes.push(`low OCR confidence (${r.ocrConfidence ?? "?"}) — verify before publishing`);
    }
    if (wrongSemester && status === "matched") {
      status = "wrong_semester";
      notes.push(
        `PDF header says "${opts.expectedSemesterName}" but the upload targets "${opts.targetSemesterName}"`,
      );
    }

    let student: { userId: string } | null = null;
    if (status === "matched" || status === "ambiguous") {
      const key = normalizeStudentId(r.studentIdRaw);
      student = studentCache.get(key) ?? null;
      if (!studentCache.has(key)) {
        student = await db.findStudentByStudentId(r.studentIdRaw);
        studentCache.set(key, student);
      }
      if (!student) {
        status = "unknown_student";
        notes.push(`no student profile with student ID "${r.studentIdRaw}"`);
      }
    }

    let course: { id: string; credit: string | null } | null = null;
    if (student && (status === "matched" || status === "ambiguous")) {
      const key = r.courseCodeRaw.trim().toUpperCase();
      course = courseCache.get(key) ?? null;
      if (!courseCache.has(key)) {
        course = await db.findCourseByCode(r.courseCodeRaw);
        courseCache.set(key, course);
      }
      if (!course) {
        status = "invalid_course";
        notes.push(`no course with code "${r.courseCodeRaw}"`);
      }
    }

    let attemptNo = 1;
    if (student && course && status === "matched") {
      const exists = await db.existingAttempt(
        student.userId,
        course.id,
        opts.semesterId,
        opts.academicSessionId,
        1,
      );
      if (exists) {
        status = "duplicate";
        notes.push(
          "a result already exists for this student/course/semester/session (attempt 1) — Admin must confirm a retake (new attempt) or reject as a duplicate",
        );
      } else {
        const batchKey = [
          student.userId,
          course.id,
          opts.semesterId ?? "",
          opts.academicSessionId ?? "",
        ].join("::");
        if (seenInBatch.has(batchKey)) {
          status = "duplicate";
          notes.push(
            "the same student/course appears twice in this upload — Admin must confirm which copy is the retake or reject the duplicate",
          );
        } else {
          seenInBatch.add(batchKey);
        }
      }
    }

    // LG/GP combination: the printed pair must agree with the
    // document scale (A+ 4.00, A 3.75, …, F 0 — F*(R)/F*(S) both 0).
    // A mismatched pair (e.g. "A" with 2.00) is `inconsistent` and
    // blocks publication until Admin corrects it — it is never
    // silently resolved in favour of the letter or the point.
    if (
      status === "matched" &&
      r.letterGrade !== null &&
      r.gradePoint !== null
    ) {
      const pair = validateGradePair(r.letterGrade, Number(r.gradePoint));
      if (!pair.ok) {
        status = "inconsistent";
        notes.push(pair.reason ?? "letter grade and grade point do not agree");
      }
    }

    summary[
      status === "matched"
        ? "matched"
        : status === "unknown_student"
          ? "unknownStudent"
          : status === "duplicate"
            ? "duplicate"
            : status === "missing_field"
              ? "missingField"
              : status === "invalid_course"
                ? "invalidCourse"
                : status === "wrong_semester"
                  ? "wrongSemester"
                  : status === "ambiguous"
                    ? "ambiguous"
                    : "inconsistent"
    ] += 1;
    out.push({
      ...r,
      matchStatus: status,
      matchNotes: notes.length > 0 ? notes.join("; ") : null,
      studentUserId: student?.userId ?? null,
      courseId: course?.id ?? null,
      credit: course?.credit ?? null,
      attemptNo,
    });
  }
  return { records: out, summary };
}
