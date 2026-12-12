/**
 * Result auto-link + generalised pending re-match (owner directive
 * 2026-12-12).
 *
 * The Admin uploads the result PDF once. Records for students who
 * have not registered yet stay `unknown_student` — pending and
 * invisible (never published, never shown to anyone). When such a
 * student registers and activates, `linkPendingResultsForStudent`
 * runs inside the activation transaction and links every pending
 * record carrying their Student ID: matched records publish
 * immediately when their upload is already published, otherwise
 * they become ready for the Admin's (partial/delta) publish.
 *
 * `rematchPendingResultsForUpload` is the same core driven by the
 * Admin for one existing upload ("Re-match pending"): it re-runs
 * `unknown_student` + `invalid_course` records (auto-creating
 * courses from the raw printed code/title — this is how an upload
 * extracted before auto-seeding seeds itself without a re-upload or
 * re-OCR) and fills in resolved ids on `inconsistent` records
 * without changing their status. It never touches `ambiguous`,
 * `duplicate`, `wrong_semester` or `missing_field` records, never
 * changes a grade, and preserves corrections and voids.
 *
 * Safety, both paths:
 * - Matching is by Student ID only, against ACTIVE profiles.
 * - The LG/GP pair is re-validated before anything links: a bad
 *   pair becomes/stays `inconsistent` and needs the Admin — it is
 *   never published and never auto-linked.
 * - Courses resolve through the guarded `findOrCreateCourse`
 *   (reference-sheet codes/titles are official-only); a refused
 *   code stays `invalid_course`.
 * - An identity collision (attempt 1 already exists for the
 *   student/course/semester/session/attempt type) parks the record
 *   as `duplicate` at the next free attempt — never an overwrite,
 *   never a silent replacement of a published result (D7).
 * - Audit metadata carries COUNTS ONLY — no student IDs, no grades.
 * - Nothing here reads a printed GPA/CGPA (the sheet prints none
 *   and the parser extracts none); CGPA is calculated on the
 *   standard 4.00 scale — see `cgpa.server.ts`.
 *
 * All functions run on the caller's transaction (`tx`).
 */
import type { DbPort } from "../registration/register.server.ts";
import { normalizeStudentId } from "../registration/normalize-student-id.ts";
import { findOrCreateCourse } from "../academic/course.server.ts";
import { isReferenceExamination, validateGradePair } from "./result-schema.ts";
import type { ResultMatchStatus } from "./match.server.ts";

export interface AutoLinkSummary {
  considered: number;
  /** Records that became `matched`. */
  linked: number;
  /** Of those, records published immediately (upload already published). */
  published: number;
  duplicates: number;
  invalidCourse: number;
  inconsistent: number;
  coursesCreated: string[];
}

export interface RematchPendingSummary {
  considered: number;
  matched: number;
  unknownStudent: number;
  invalidCourse: number;
  inconsistent: number;
  duplicate: number;
  ambiguous: number;
  missingField: number;
  /** Inconsistent records whose resolved ids were filled in place. */
  idsFilled: number;
  coursesCreated: string[];
}

interface PendingRecord {
  id: string;
  uploadId: string;
  uploadStatus: string;
  referenceExamination: boolean;
  studentUserId: string | null;
  studentIdRaw: string;
  courseId: string | null;
  courseCodeRaw: string | null;
  courseTitleRaw: string | null;
  credit: string | null;
  letterGrade: string | null;
  gradePoint: string | null;
  status: string;
  semesterId: string | null;
  sessionId: string | null;
  attemptNo: number;
  matchStatus: string;
  matchNotes: string | null;
}

function toPendingRecord(r: Record<string, unknown>): PendingRecord {
  const summary =
    typeof r.extraction_summary === "object" && r.extraction_summary !== null
      ? (r.extraction_summary as Record<string, unknown>)
      : {};
  const header =
    typeof summary.header === "object" && summary.header !== null
      ? (summary.header as Record<string, unknown>)
      : {};
  return {
    id: String(r.id),
    uploadId: String(r.result_upload_id),
    uploadStatus: String(r.upload_status),
    referenceExamination: isReferenceExamination(
      typeof header.examination === "string" ? header.examination : null,
      typeof header.yearTerm === "string" ? header.yearTerm : null,
    ),
    studentUserId: (r.student_user_id as string | null) ?? null,
    studentIdRaw: String(r.student_id_raw ?? ""),
    courseId: (r.course_id as string | null) ?? null,
    courseCodeRaw: (r.course_code_raw as string | null) ?? null,
    courseTitleRaw: (r.course_title_raw as string | null) ?? null,
    credit: r.credit === null || r.credit === undefined ? null : String(r.credit),
    letterGrade: (r.letter_grade as string | null) ?? null,
    gradePoint:
      r.grade_point === null || r.grade_point === undefined ? null : String(r.grade_point),
    status: String(r.status),
    semesterId: (r.semester_id as string | null) ?? null,
    sessionId: (r.academic_session_id as string | null) ?? null,
    attemptNo: Number(r.attempt_no ?? 1),
    matchStatus: String(r.match_status),
    matchNotes: (r.match_notes as string | null) ?? null,
  };
}

const RECORD_SELECT = `
  select rr.*, ru.status as upload_status, ru.extraction_summary
    from result_records rr
    join result_uploads ru on ru.id = rr.result_upload_id`;

/** Active profiles whose ID normalises to `studentIdRaw` (matcher rule). */
async function findActiveStudents(
  tx: DbPort,
  studentIdRaw: string,
): Promise<{ userId: string }[]> {
  const rows = await tx.query(
    `select user_id from student_profiles
      where status = 'active'
        and replace(replace(upper(btrim(student_id)), '-', ''), ' ', '') = $1
      order by user_id`,
    [normalizeStudentId(studentIdRaw)],
  );
  return rows.map((r) => ({ userId: String(r.user_id) }));
}

/**
 * Next parked attempt number (>= 1001) for a non-matched record:
 * above every parked number already used in the upload and above
 * every attempt of this identity, so the NULLS-NOT-DISTINCT unique
 * index can never collide and attempt 1 stays free for a clean
 * record. Keeps the current number when it is already parked and
 * collision-free for the (possibly newly filled) identity.
 */
async function parkedAttemptNo(
  tx: DbPort,
  rec: PendingRecord,
  studentUserId: string | null,
  courseId: string | null,
): Promise<number> {
  const identityRows = await tx.query(
    `select coalesce(max(attempt_no), 0)::int as max_no,
            bool_or(attempt_no = $7) as current_taken
       from result_records
      where id <> $1
        and student_user_id is not distinct from $2
        and course_id is not distinct from $3
        and semester_id is not distinct from $4
        and academic_session_id is not distinct from $5
        and status = $6`,
    [rec.id, studentUserId, courseId, rec.semesterId, rec.sessionId, rec.status, rec.attemptNo],
  );
  const identityMax = Number(identityRows[0]?.max_no ?? 0);
  const currentTaken = identityRows[0]?.current_taken === true;
  if (rec.attemptNo >= 1001 && !currentTaken) return rec.attemptNo;
  const uploadRows = await tx.query(
    `select coalesce(max(attempt_no), 1000)::int as max_no
       from result_records
      where result_upload_id = $1 and match_status <> 'matched' and id <> $2`,
    [rec.uploadId, rec.id],
  );
  const uploadParkMax = Number(uploadRows[0]?.max_no ?? 1000);
  return Math.max(1001, uploadParkMax + 1, identityMax + 1);
}

/** Next free real attempt number for a duplicate-parked identity. */
async function nextFreeAttemptNo(
  tx: DbPort,
  rec: PendingRecord,
  studentUserId: string,
  courseId: string,
): Promise<number> {
  const rows = await tx.query(
    `select attempt_no from result_records
      where id <> $1 and student_user_id = $2 and course_id = $3
        and semester_id is not distinct from $4
        and academic_session_id is not distinct from $5
        and status = $6
      order by attempt_no`,
    [rec.id, studentUserId, courseId, rec.semesterId, rec.sessionId, rec.status],
  );
  const taken = new Set(rows.map((r) => Number(r.attempt_no)));
  let attempt = 1;
  while (taken.has(attempt)) attempt += 1;
  return attempt;
}

async function identityAttemptExists(
  tx: DbPort,
  rec: PendingRecord,
  studentUserId: string,
  courseId: string,
  attemptNo: number,
): Promise<boolean> {
  const rows = await tx.query(
    `select id from result_records
      where id <> $1 and student_user_id = $2 and course_id = $3
        and semester_id is not distinct from $4
        and academic_session_id is not distinct from $5
        and status = $6 and attempt_no = $7
      limit 1`,
    [rec.id, studentUserId, courseId, rec.semesterId, rec.sessionId, rec.status, attemptNo],
  );
  return rows.length > 0;
}

interface ResolveOutcome {
  status: ResultMatchStatus;
  studentUserId: string | null;
  courseId: string | null;
  credit: string | null;
  attemptNo: number;
  publish: boolean;
  notes: string;
  courseCreatedCode: string | null;
}

/**
 * Resolve one pending record against a known student (auto-link) or
 * by looking the student up (re-match), applying the matcher
 * precedence for the statuses this core may produce. Writes nothing
 * except a possible guarded course creation; the caller persists.
 */
async function resolvePendingRecord(
  tx: DbPort,
  rec: PendingRecord,
  opts: {
    /** Auto-link: the activating student (already proven active). */
    knownStudentUserId?: string;
    /** Auto-link publishes immediately on a published upload; re-match leaves ready for delta publish. */
    publishIfUploadPublished: boolean;
    courseCache: Map<string, { id: string; credit: string | null; createdCode: string | null } | null>;
  },
): Promise<ResolveOutcome> {
  const notes: string[] = [];
  let courseCreatedCode: string | null = null;

  // Student.
  let studentUserId: string | null = null;
  let studentProblem: ResultMatchStatus | null = null;
  if (opts.knownStudentUserId) {
    studentUserId = opts.knownStudentUserId;
  } else if (!rec.studentIdRaw.trim()) {
    studentProblem = "missing_field";
  } else {
    const candidates = await findActiveStudents(tx, rec.studentIdRaw);
    if (candidates.length === 0) {
      studentProblem = "unknown_student";
      notes.push(
        `no active student profile with student ID "${rec.studentIdRaw}" — pending until the student registers and activates`,
      );
    } else if (candidates.length > 1) {
      studentProblem = "ambiguous";
      notes.push(
        `student ID "${rec.studentIdRaw}" matches ${candidates.length} active student profiles — Admin must resolve the duplicate before linking`,
      );
    } else {
      studentUserId = candidates[0].userId;
    }
  }

  // Course: keep an already-linked course; otherwise find-or-create
  // from the raw printed code/title (pre-auto-seeding records).
  let courseId: string | null = rec.courseId;
  let credit: string | null = rec.credit;
  let courseProblem: ResultMatchStatus | null = null;
  if (courseId) {
    const rows = await tx.query(`select credit from courses where id = $1 limit 1`, [courseId]);
    if (rows[0]) {
      credit =
        rows[0].credit === null || rows[0].credit === undefined
          ? null
          : String(rows[0].credit);
    }
  } else if (!(rec.courseCodeRaw ?? "").trim()) {
    courseProblem = "missing_field";
  } else {
    const key = `${rec.referenceExamination ? "ref" : "any"}:${(rec.courseCodeRaw ?? "").trim().toUpperCase()}`;
    let cached = opts.courseCache.get(key);
    if (!opts.courseCache.has(key)) {
      const found = await findOrCreateCourse(
        tx,
        { code: rec.courseCodeRaw, title: rec.courseTitleRaw },
        { referenceExamination: rec.referenceExamination },
      );
      cached = found
        ? { id: found.id, credit: found.credit, createdCode: found.created ? found.code : null }
        : null;
      opts.courseCache.set(key, cached);
    }
    if (cached) {
      courseId = cached.id;
      credit = cached.credit;
      courseCreatedCode = cached.createdCode;
    } else {
      courseProblem = "invalid_course";
      notes.push(`no course with code "${rec.courseCodeRaw}"`);
    }
  }

  // Grade pair, re-validated unconditionally.
  let gradeProblem = false;
  if (rec.letterGrade === null && rec.gradePoint === null) {
    gradeProblem = true;
    notes.push("record has neither a letter grade nor a grade point");
  } else if (rec.letterGrade === null) {
    gradeProblem = true;
    notes.push("grade point without a letter grade");
  } else if (rec.gradePoint === null) {
    gradeProblem = true;
    notes.push("letter grade without a grade point");
  } else {
    const pair = validateGradePair(rec.letterGrade, Number(rec.gradePoint));
    if (!pair.ok) {
      gradeProblem = true;
      notes.push(pair.reason ?? "letter grade and grade point do not agree");
    }
  }

  // Precedence for the statuses reachable here (missing_field >
  // inconsistent > ambiguous > invalid_course > duplicate >
  // unknown_student > matched). wrong_semester / OCR-ambiguous are
  // extraction-time states this core never re-decides.
  let status: ResultMatchStatus;
  if (studentProblem === "missing_field" || courseProblem === "missing_field") {
    status = "missing_field";
    notes.unshift("missing student ID or course code");
  } else if (gradeProblem) {
    status = "inconsistent";
  } else if (studentProblem === "ambiguous") {
    status = "ambiguous";
  } else if (courseProblem === "invalid_course") {
    status = "invalid_course";
  } else if (studentProblem === "unknown_student") {
    status = "unknown_student";
  } else {
    status = "matched";
  }

  let attemptNo: number;
  let publish = false;
  if (status === "matched" && studentUserId && courseId) {
    if (await identityAttemptExists(tx, rec, studentUserId, courseId, 1)) {
      status = "duplicate";
      attemptNo = await nextFreeAttemptNo(tx, rec, studentUserId, courseId);
      notes.push(
        `a ${rec.status} result already exists for this student/course/semester/session (attempt 1) — Admin must confirm a retake (new attempt) or request a replacement of the published attempt. Stored as attempt ${attemptNo} pending Admin confirmation as a retake.`,
      );
    } else {
      attemptNo = 1;
      publish = opts.publishIfUploadPublished && rec.uploadStatus === "published";
      notes.push(
        publish
          ? "auto-linked by student ID and published (the upload was already published)"
          : "auto-linked by student ID — ready to publish",
      );
    }
  } else {
    attemptNo = await parkedAttemptNo(tx, rec, studentUserId, courseId);
  }

  return {
    status,
    studentUserId,
    courseId,
    credit,
    attemptNo,
    publish,
    notes: notes.join("; "),
    courseCreatedCode,
  };
}

async function persistOutcome(
  tx: DbPort,
  rec: PendingRecord,
  outcome: ResolveOutcome,
): Promise<void> {
  await tx.query(
    `update result_records
        set student_user_id = $2, course_id = $3, credit = $4,
            attempt_no = $5, match_status = $6, match_notes = $7,
            is_published = $8,
            published_at = case when $8 then now() else null end,
            updated_at = now()
      where id = $1`,
    [
      rec.id,
      outcome.studentUserId,
      outcome.courseId,
      outcome.credit === null ? null : Number(outcome.credit),
      outcome.attemptNo,
      outcome.status,
      outcome.notes || null,
      outcome.publish,
    ],
  );
}

/**
 * Link every pending `unknown_student` record carrying this
 * student's ID. Called inside the activation transaction AFTER the
 * profile flips to `active` (and after the self-deletion relink, so
 * preserved records are already home). Idempotent: linked records
 * leave the pending set, so a second call considers nothing.
 * Ambiguous / inconsistent / duplicate records are never touched.
 */
export async function linkPendingResultsForStudent(
  tx: DbPort,
  userId: string,
): Promise<AutoLinkSummary> {
  const summary: AutoLinkSummary = {
    considered: 0,
    linked: 0,
    published: 0,
    duplicates: 0,
    invalidCourse: 0,
    inconsistent: 0,
    coursesCreated: [],
  };
  const profiles = await tx.query(
    `select student_id, status from student_profiles where user_id = $1 limit 1`,
    [userId],
  );
  const profile = profiles[0];
  // Only an active student links (the activation transaction flips
  // the status first; anything else is a no-op, never a guess).
  if (!profile || String(profile.status) !== "active") return summary;
  const normalized = normalizeStudentId(String(profile.student_id ?? ""));
  if (!normalized) return summary;

  const rows = await tx.query(
    `${RECORD_SELECT}
      where rr.student_user_id is null
        and rr.match_status = 'unknown_student'
        and not rr.is_voided
        and not rr.is_published
        and replace(replace(upper(btrim(rr.student_id_raw)), '-', ''), ' ', '') = $1
        and ru.status in ('extracted', 'published')
      order by rr.created_at, rr.id
      for update of rr`,
    [normalized],
  );
  const courseCache = new Map<
    string,
    { id: string; credit: string | null; createdCode: string | null } | null
  >();
  for (const row of rows) {
    const rec = toPendingRecord(row);
    summary.considered += 1;
    const outcome = await resolvePendingRecord(tx, rec, {
      knownStudentUserId: userId,
      publishIfUploadPublished: true,
      courseCache,
    });
    await persistOutcome(tx, rec, outcome);
    if (outcome.courseCreatedCode && !summary.coursesCreated.includes(outcome.courseCreatedCode)) {
      summary.coursesCreated.push(outcome.courseCreatedCode);
    }
    if (outcome.status === "matched") {
      summary.linked += 1;
      if (outcome.publish) summary.published += 1;
    } else if (outcome.status === "duplicate") summary.duplicates += 1;
    else if (outcome.status === "invalid_course") summary.invalidCourse += 1;
    else if (outcome.status === "inconsistent") summary.inconsistent += 1;
  }
  if (summary.considered > 0) {
    // Counts only — never the student ID or any grade.
    await tx.query(
      `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       values ($1, 'results.auto_linked', $1, 'user', $1, $2::jsonb, now())`,
      [
        userId,
        JSON.stringify({
          considered: summary.considered,
          linked: summary.linked,
          published: summary.published,
          duplicates: summary.duplicates,
          invalidCourse: summary.invalidCourse,
          inconsistent: summary.inconsistent,
          coursesCreated: summary.coursesCreated.length,
        }),
      ],
    );
  }
  return summary;
}

/**
 * Generalised re-match for one existing upload, in the caller's
 * transaction: `unknown_student` + `invalid_course` records are
 * fully re-resolved (course auto-create from the raw code/title
 * included); `inconsistent` records only get their resolved ids
 * filled, status unchanged. Matched records on an already-published
 * upload stay unpublished-ready for the Admin's delta publish.
 * Ambiguous / duplicate / wrong-semester / missing-field records,
 * published records and voided records are never touched, and no
 * grade or raw field is ever changed (corrections preserved).
 */
export async function rematchPendingResultsForUpload(
  tx: DbPort,
  uploadId: string,
  actorUserId: string,
): Promise<RematchPendingSummary> {
  const summary: RematchPendingSummary = {
    considered: 0,
    matched: 0,
    unknownStudent: 0,
    invalidCourse: 0,
    inconsistent: 0,
    duplicate: 0,
    ambiguous: 0,
    missingField: 0,
    idsFilled: 0,
    coursesCreated: [],
  };
  const rows = await tx.query(
    `${RECORD_SELECT}
      where rr.result_upload_id = $1
        and rr.match_status in ('unknown_student', 'invalid_course', 'inconsistent')
        and not rr.is_voided
        and not rr.is_published
      order by rr.created_at, rr.id
      for update of rr`,
    [uploadId],
  );
  const courseCache = new Map<
    string,
    { id: string; credit: string | null; createdCode: string | null } | null
  >();
  for (const row of rows) {
    const rec = toPendingRecord(row);
    summary.considered += 1;
    const outcome = await resolvePendingRecord(tx, rec, {
      publishIfUploadPublished: false,
      courseCache,
    });
    if (outcome.courseCreatedCode && !summary.coursesCreated.includes(outcome.courseCreatedCode)) {
      summary.coursesCreated.push(outcome.courseCreatedCode);
    }
    if (rec.matchStatus === "inconsistent") {
      // Fill resolved ids only — the status (and the Admin's job of
      // fixing the grade pair) is unchanged. Parked attempt keeps
      // attempt 1 free and the unique index collision-free.
      const attemptNo = await parkedAttemptNo(
        tx,
        rec,
        outcome.studentUserId,
        outcome.courseId,
      );
      const filled =
        outcome.studentUserId !== rec.studentUserId || outcome.courseId !== rec.courseId;
      await tx.query(
        `update result_records
            set student_user_id = $2, course_id = $3, credit = $4,
                attempt_no = $5, updated_at = now()
          where id = $1`,
        [
          rec.id,
          outcome.studentUserId,
          outcome.courseId,
          outcome.credit === null ? null : Number(outcome.credit),
          attemptNo,
        ],
      );
      if (filled) summary.idsFilled += 1;
      summary.inconsistent += 1;
      continue;
    }
    await persistOutcome(tx, rec, outcome);
    if (outcome.status === "matched") summary.matched += 1;
    else if (outcome.status === "unknown_student") summary.unknownStudent += 1;
    else if (outcome.status === "invalid_course") summary.invalidCourse += 1;
    else if (outcome.status === "inconsistent") summary.inconsistent += 1;
    else if (outcome.status === "duplicate") summary.duplicate += 1;
    else if (outcome.status === "ambiguous") summary.ambiguous += 1;
    else if (outcome.status === "missing_field") summary.missingField += 1;
  }
  if (summary.considered > 0) {
    // Counts only — never student IDs or grades.
    await tx.query(
      `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       values ($1, 'results.pending_rematched', null, 'result_upload', $2, $3::jsonb, now())`,
      [actorUserId, uploadId, JSON.stringify({ ...summary })],
    );
    if (summary.coursesCreated.length > 0) {
      await tx.query(
        `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
         values ($1, 'results.courses_auto_created', null, 'result_upload', $2, $3::jsonb, now())`,
        [
          actorUserId,
          uploadId,
          JSON.stringify({
            count: summary.coursesCreated.length,
            codes: summary.coursesCreated,
            source: "rematch_pending",
          }),
        ],
      );
    }
  }
  return summary;
}
