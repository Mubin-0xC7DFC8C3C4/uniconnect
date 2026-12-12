/**
 * Result matching (Phase 2 Stage A, design doc §6).
 *
 * Primary key = the UNIQUE Student ID (Roll Number) ONLY — matching
 * by ID alone is the design (the sheet prints no names, and no name
 * verification step exists or is wanted). Only ACTIVE student
 * profiles match: a record for a student who has not registered and
 * activated yet stays `unknown_student` (pending, invisible) and
 * auto-links when they activate (see `./auto-link.server.ts`).
 * Unknown IDs, duplicates, missing fields, invalid course codes,
 * wrong semester/session, ambiguous extraction, and inconsistent
 * records are all flagged — never silently dropped or guessed, and
 * never published while flagged.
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
  /**
   * All student profiles whose ID normalises to `studentId`
   * (uppercase, dashes/spaces stripped — the same normalisation as
   * `normalizeStudentId`). D2: the matcher must see EVERY match, not
   * just the first — two profiles normalising to one ID is an
   * ambiguity that must never auto-link. Returns [] when none match.
   */
  findStudentsByStudentId(studentId: string): Promise<{ userId: string }[]>;
  findCourseByCode(code: string): Promise<{ id: string; credit: string | null } | null>;
  /**
   * True when this student already has a record for the
   * course/semester/session/attempt TYPE/attempt number (D1: the
   * identity key includes the attempt type, so a Regular attempt 1
   * and a Retake attempt 1 are different identities).
   */
  existingAttempt(studentUserId: string, courseId: string, semesterId: string | null, sessionId: string | null, attemptType: string, attemptNo: number): Promise<boolean>;
}

export function createSqlResultDb(
  sqlProvider: () => Promise<import("../db.ts").Sql> = getSql,
): ResultDb {
  const query = async <T>(text: string, params: unknown[]): Promise<T[]> => {
    const sql = await sqlProvider();
    return sql.query<T>(text, params);
  };
  return {
    async findStudentsByStudentId(studentId) {
      // Dash normalisation (2026-12-11): registration stores the ID
      // normalised (232999101), but result PDFs print it dashed
      // (232-999-101). Both sides are stripped of dashes/spaces, so
      // the dashed PDF form matches the stored form. The SQL-side
      // replace chain mirrors normalizeStudentId. NO `limit 1`: D2
      // requires every matching profile to be seen, so two profiles
      // normalising to one ID surface as ambiguous instead of
      // silently linking to the first row. (Migration 0040 makes
      // this impossible for new rows, but the matcher must still
      // refuse to guess on legacy data.) ACTIVE profiles only
      // (owner directive 2026-12-12): a pending/rejected/suspended
      // profile does not match — the record stays `unknown_student`
      // and auto-links on activation instead of attaching to an
      // account that has not completed registration.
      const rows = await query<{ user_id: string }>(
        `select user_id from student_profiles where status = 'active' and replace(replace(upper(btrim(student_id)), '-', ''), ' ', '') = $1 order by user_id`,
        [normalizeStudentId(studentId)],
      );
      return rows.map((r) => ({ userId: r.user_id }));
    },
    async findCourseByCode(code) {
      const rows = await query<{ id: string; credit: string | null }>(
        `select id, credit from courses where upper(btrim(code)) = $1 limit 1`,
        [code.trim().toUpperCase()],
      );
      return rows[0] ?? null;
    },
    async existingAttempt(studentUserId, courseId, semesterId, sessionId, attemptType, attemptNo) {
      const rows = await query<{ id: string }>(
        `select id from result_records
          where student_user_id = $1 and course_id = $2
            and semester_id is not distinct from $3
            and academic_session_id is not distinct from $4
            and status = $5
            and attempt_no = $6 limit 1`,
        [studentUserId, courseId, semesterId, sessionId, attemptType, attemptNo],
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
 * `semesterId`/`academicSessionId` are the targets derived from the
 * PDF for this upload. `expectedSemesterName` (e.g. "3rd year 1st
 * term" from the PDF header) is compared against the target semester
 * when supplied: a mismatch flags `wrong_semester` instead of
 * importing results into the wrong semester.
 *
 * Student and course are resolved INDEPENDENTLY, and each id is
 * filled whenever exactly one candidate exists — an
 * `unknown_student` record still carries its course, an
 * `invalid_course` record still carries its student, and an
 * `inconsistent` record carries both, so auto-link / re-match /
 * Admin correction never have to rediscover what was already known.
 * The LG/GP pair is validated UNCONDITIONALLY (a bad pair is
 * `inconsistent` even when the student is unknown — it must never
 * auto-link later just because the student registered).
 *
 * Status precedence (highest first):
 *   missing_field > wrong_semester > inconsistent > ambiguous >
 *   invalid_course > duplicate > unknown_student > matched
 * Every applicable problem is named in `matchNotes`; the status is
 * the highest-precedence one. Only `matched` records may publish —
 * every other status is pending (held unpublished) until it is
 * resolved by auto-link, re-match or Admin correction.
 *
 * Retakes: when a matched student already has an attempt for the same
 * course/semester/session/attempt type, the record is flagged
 * `duplicate` for Admin review — the Admin decides whether it is a
 * retake (new attempt_no) or a true duplicate. The DB unique
 * constraint is the backstop: a retake is NEVER written over
 * attempt 1.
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
  const studentCache = new Map<string, { userId: string }[]>();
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
  // (student, course, semester, session, attempt type) keys already
  // matched IN THIS BATCH. The DB check below only sees rows from
  // earlier pages/uploads, so two copies of the same student/course
  // on the same page would both look "matched" and then collide on
  // the unique index at insert time — a hard extraction failure
  // instead of a flagged duplicate. The in-batch set closes that
  // gap: the second copy is flagged `duplicate` for Admin review.
  // Only a record that is otherwise matchable claims the key — a
  // parked inconsistent/ambiguous first copy must not turn a clean
  // second copy into a duplicate.
  const seenInBatch = new Set<string>();
  const wrongSemester = Boolean(
    opts.expectedSemesterName &&
      opts.targetSemesterName &&
      opts.expectedSemesterName.trim().toLowerCase() !==
        opts.targetSemesterName.trim().toLowerCase(),
  );

  for (const r of records) {
    const notes: string[] = [];
    const problems = new Set<ResultMatchStatus>();

    const studentIdRaw = (r.studentIdRaw ?? "").trim();
    const courseCodeRaw = (r.courseCodeRaw ?? "").trim();
    if (!studentIdRaw || !courseCodeRaw) {
      problems.add("missing_field");
      notes.push("missing student ID or course code");
    }
    if (wrongSemester) {
      problems.add("wrong_semester");
      notes.push(
        `PDF header says "${opts.expectedSemesterName}" but the upload targets "${opts.targetSemesterName}"`,
      );
    }
    // LG/GP combination, validated unconditionally: the printed pair
    // must agree with the document scale (A+ 4.00, A 3.75, …, F 0 —
    // F*(R)/F*(S) both 0). A missing half or a mismatched pair
    // (e.g. "A" with 2.00) is `inconsistent` — never silently
    // resolved in favour of the letter or the point, and never
    // auto-linked later. (The parser reads no printed GPA/CGPA;
    // CGPA is calculated on the standard 4.00 scale.)
    if (r.letterGrade === null && r.gradePoint === null) {
      problems.add("inconsistent");
      notes.push("record has neither a letter grade nor a grade point");
    } else if (r.letterGrade === null) {
      problems.add("inconsistent");
      notes.push("grade point without a letter grade");
    } else if (r.gradePoint === null) {
      problems.add("inconsistent");
      notes.push("letter grade without a grade point");
    } else {
      const pair = validateGradePair(r.letterGrade, Number(r.gradePoint));
      if (!pair.ok) {
        problems.add("inconsistent");
        notes.push(pair.reason ?? "letter grade and grade point do not agree");
      }
    }
    if (r.ambiguous) {
      problems.add("ambiguous");
      notes.push(`low OCR confidence (${r.ocrConfidence ?? "?"}) — verify before publishing`);
    }

    // Student: resolved whenever an ID was printed, whatever else is
    // wrong with the record. Zero ACTIVE profiles ->
    // unknown_student (pending until the student registers and
    // activates); exactly one -> link by ID alone (that is the
    // design — no name check); two or more -> ambiguous, NEVER
    // auto-link to the first row.
    let student: { userId: string } | null = null;
    if (studentIdRaw) {
      const key = normalizeStudentId(studentIdRaw);
      let candidates = studentCache.get(key);
      if (!studentCache.has(key)) {
        candidates = await db.findStudentsByStudentId(studentIdRaw);
        studentCache.set(key, candidates);
      }
      if (!candidates || candidates.length === 0) {
        problems.add("unknown_student");
        notes.push(
          `no active student profile with student ID "${r.studentIdRaw}" — pending until the student registers and activates`,
        );
      } else if (candidates.length > 1) {
        problems.add("ambiguous");
        notes.push(
          `student ID "${r.studentIdRaw}" matches ${candidates.length} active student profiles — Admin must resolve the duplicate before linking`,
        );
      } else {
        student = candidates[0];
      }
    }

    // Course: resolved whenever a code was printed, independently of
    // the student outcome. (Extraction auto-creates the printed
    // courses before matching, so a miss here is a code the guards
    // refused — it stays `invalid_course` for the Admin.)
    let course: { id: string; credit: string | null } | null = null;
    if (courseCodeRaw) {
      const key = courseCodeRaw.toUpperCase();
      course = courseCache.get(key) ?? null;
      if (!courseCache.has(key)) {
        course = await db.findCourseByCode(courseCodeRaw);
        courseCache.set(key, course);
      }
      if (!course) {
        problems.add("invalid_course");
        notes.push(`no course with code "${r.courseCodeRaw}"`);
      }
    }

    // Duplicate: only meaningful once both sides resolved. D1: the
    // existing-attempt check is scoped to the attempt TYPE as well
    // as the number — a Regular attempt 1 does not block a Retake
    // attempt 1 (different identity), and vice versa.
    if (student && course) {
      const exists = await db.existingAttempt(
        student.userId,
        course.id,
        opts.semesterId,
        opts.academicSessionId,
        r.status,
        1,
      );
      const batchKey = [
        student.userId,
        course.id,
        opts.semesterId ?? "",
        opts.academicSessionId ?? "",
        r.status,
      ].join("::");
      if (exists) {
        problems.add("duplicate");
        notes.push(
          `a ${r.status} result already exists for this student/course/semester/session (attempt 1) — Admin must confirm a retake (new attempt) or request a replacement of the published attempt`,
        );
      } else if (seenInBatch.has(batchKey)) {
        problems.add("duplicate");
        notes.push(
          "the same student/course appears twice in this upload — Admin must confirm which copy is the retake or reject the duplicate",
        );
      } else if (problems.size === 0) {
        seenInBatch.add(batchKey);
      }
    }

    const precedence: ResultMatchStatus[] = [
      "missing_field",
      "wrong_semester",
      "inconsistent",
      "ambiguous",
      "invalid_course",
      "duplicate",
      "unknown_student",
    ];
    const status: ResultMatchStatus =
      precedence.find((s) => problems.has(s)) ?? "matched";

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
      attemptNo: 1,
    });
  }
  return { records: out, summary };
}
