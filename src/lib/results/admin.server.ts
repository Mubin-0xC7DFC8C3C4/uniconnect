/**
 * Result Admin — upload / extract / correct / validate / publish /
 * CGPA finalise (Phase 2 Stage B).
 *
 * Background-job contract (same as the Routine Admin): extraction runs
 * in a fire-and-forget async job on the long-lived Node server
 * (`startResultExtraction` returns immediately with status
 * `processing`); progress is persisted on the `result_uploads` row
 * (`status` + `extraction_summary.progress` / `pagesProcessed` /
 * `totalPages` / `recordsSoFar`), and the Admin UI polls
 * `getResultUpload` until the status leaves `processing`. OCR is slow
 * (~30 s/page, ~14 pages for the supplied PDF), so the job processes
 * one page at a time and writes that page's matched records before
 * moving on — a restart mid-run leaves completed pages stored and the
 * row at `processing` with a stale `updated_at`; the UI offers Retry,
 * which re-runs from page 1 and replaces the upload's records. OCR
 * runs in-process via tesseract.js (no server binary needed); an
 * extraction failure fails CLOSED: status `failed` with the
 * plain-language reason — never an empty result set presented as
 * success.
 *
 * Matching is by UNIQUE Student ID (Roll Number) only — never by name.
 * Ambiguous / unknown / duplicate records are never auto-published:
 * `publishResults` refuses while any stored record is not `matched`.
 * A retake is a NEW `attempt_no` row, never an overwrite; the DB
 * unique index is the backstop. CGPA finalisation is BLOCKED until
 * `grading_scale` + `pass_mark` + `retake_policy` are all configured
 * in `academic_policies` — no values are invented here.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DbPort } from "../registration/register.server.ts";
import { requireAdmin, type JsonValue } from "../admin/control-center.server.ts";
import {
  extractResultPdf,
  type ExtractedResultRecord,
  type ResultExtraction,
} from "./extract.server.ts";
import {
  createSqlResultDb,
  matchResultRecords,
  type ResultDb,
} from "./match.server.ts";
import { computeCgpa, parsePolicies } from "./cgpa.server.ts";
import { pairResultPages, type PairingReport } from "./pairing.ts";
import {
  REFERENCE_COURSE_CODES,
  isReferenceExamination,
} from "./result-schema.ts";
import {
  notifyResultsPublished,
  runNotificationBestEffort,
  type DispatchResult,
  type ResultsPublishedInput,
} from "../notifications.server.ts";

export type { DbPort };

const MAX_RESULT_PDF_BYTES = 30 * 1024 * 1024;

export interface ResultStorage {
  put(key: string, body: Uint8Array, contentType: string): Promise<unknown>;
  get(key: string): Promise<{ body: Uint8Array; contentType: string }>;
}

export interface ResultAdminDeps {
  db?: DbPort;
  storage?: ResultStorage;
  extractResult?: (
    pdfPath: string,
    options?: { pages?: number[] },
  ) => Promise<ResultExtraction>;
  resultDb?: ResultDb;
  /**
   * Test seam for the post-publish notification step. Defaults to the
   * real dispatcher (`notifyResultsPublished`). The publish itself
   * never depends on it: `publishResultsImpl` runs it through
   * `runNotificationBestEffort` AFTER the publication + audit rows
   * have committed, so a throwing/stubbed dispatcher cannot fail the
   * publish — the failure is only audited.
   */
  notifyPublished?: (
    db: DbPort,
    input: ResultsPublishedInput,
  ) => Promise<DispatchResult>;
}

async function resolveDb(deps: ResultAdminDeps): Promise<DbPort> {
  if (deps.db) return deps.db;
  const { getSql } = await import("../db.ts");
  const sql = await getSql();
  return { query: async (text, params = []) => sql.query(text, params) };
}

async function resolveStorage(deps: ResultAdminDeps): Promise<ResultStorage> {
  if (deps.storage) return deps.storage;
  const { getStorage } = await import("../storage.server.ts");
  return getStorage() as unknown as ResultStorage;
}

function toIso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return String(value);
}

function toNum(value: unknown): number | null {
  if (value == null) return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function sanitizeFilename(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120) || "result.pdf";
}

export interface ResultUploadRow {
  id: string;
  originalFilename: string;
  storageKey: string;
  academicSessionId: string | null;
  semesterId: string | null;
  status: string;
  summary: Record<string, JsonValue>;
  publishedAt: string | null;
  publishedBy: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export function rowToResultUpload(r: Record<string, unknown>): ResultUploadRow {
  return {
    id: String(r.id),
    originalFilename: String(r.original_filename),
    storageKey: String(r.storage_key),
    academicSessionId: (r.academic_session_id as string | null) ?? null,
    semesterId: (r.semester_id as string | null) ?? null,
    status: String(r.status),
    summary:
      typeof r.extraction_summary === "object" && r.extraction_summary !== null
        ? (r.extraction_summary as unknown as Record<string, JsonValue>)
        : {},
    publishedAt: toIso(r.published_at),
    publishedBy: (r.published_by as string | null) ?? null,
    createdAt: toIso(r.created_at),
    updatedAt: toIso(r.updated_at),
  };
}

async function loadUpload(db: DbPort, uploadId: string): Promise<Record<string, unknown>> {
  const rows = await db.query(
    `select * from result_uploads where id = $1 limit 1`,
    [uploadId],
  );
  if (!rows[0]) throw new Error("NOT_FOUND: result upload not found.");
  return rows[0];
}

async function loadSemesterName(
  db: DbPort,
  semesterId: string | null,
): Promise<string | null> {
  if (!semesterId) return null;
  const rows = await db.query(`select name from semesters where id = $1 limit 1`, [
    semesterId,
  ]);
  return rows[0] ? String(rows[0].name) : null;
}

export async function createResultUploadImpl(
  adminUserId: string,
  input: {
    filename: string;
    base64: string;
    academicSessionId?: string | null;
    semesterId?: string | null;
  },
  deps: ResultAdminDeps = {},
): Promise<{ uploadId: string }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const filename = sanitizeFilename(input.filename || "result.pdf");
  if (!/\.pdf$/i.test(filename)) {
    throw new Error("INVALID_FILE: only PDF files can be uploaded as a result sheet.");
  }
  let body: Buffer;
  try {
    body = Buffer.from(input.base64, "base64");
  } catch {
    throw new Error("INVALID_FILE: the uploaded file could not be decoded.");
  }
  if (body.byteLength === 0 || body.byteLength > MAX_RESULT_PDF_BYTES) {
    throw new Error(
      `INVALID_FILE: result PDF must be between 1 byte and ${MAX_RESULT_PDF_BYTES / 1024 / 1024} MiB.`,
    );
  }
  if (body[0] !== 0x25 || body[1] !== 0x50 || body[2] !== 0x44 || body[3] !== 0x46) {
    throw new Error("INVALID_FILE: the uploaded file is not a PDF (missing %PDF header).");
  }
  const sessionId = input.academicSessionId?.trim() || null;
  const semesterId = input.semesterId?.trim() || null;
  if (sessionId) {
    const s = await db.query(
      `select id from academic_sessions where id = $1 limit 1`,
      [sessionId],
    );
    if (!s[0]) throw new Error("NOT_FOUND: academic session not found.");
  }
  if (semesterId) {
    const s = await db.query(`select id from semesters where id = $1 limit 1`, [
      semesterId,
    ]);
    if (!s[0]) throw new Error("NOT_FOUND: semester not found.");
  }
  const id = randomUUID();
  const storageKey = `result-uploads/${id}/${filename}`;
  const storage = await resolveStorage(deps);
  await storage.put(storageKey, new Uint8Array(body), "application/pdf");
  await db.query(
    `insert into result_uploads (id, uploaded_by, original_filename, storage_key, academic_session_id, semester_id, status)
     values ($1, $2, $3, $4, $5, $6, 'uploaded')`,
    [id, adminUserId, filename, storageKey, sessionId, semesterId],
  );
  return { uploadId: id };
}

export async function listResultUploadsImpl(
  adminUserId: string,
  deps: ResultAdminDeps = {},
): Promise<{ uploads: ResultUploadRow[] }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const rows = await db.query(
    `select * from result_uploads order by created_at desc limit 50`,
  );
  return { uploads: rows.map(rowToResultUpload) };
}

async function storeMatchedRecords(
  db: DbPort,
  uploadId: string,
  records: Awaited<ReturnType<typeof matchResultRecords>>["records"],
  semesterId: string | null,
  sessionId: string | null,
): Promise<void> {
  // The unique index on (student, course, semester, session, attempt_no)
  // is NULLS NOT DISTINCT, so two unmatched records (null student and/or
  // null course) would collide at attempt 1. Park null-keyed records at
  // distinct attempt numbers (>= 1000), continuing from the highest
  // attempt already stored for this upload so later pages never
  // re-use a number; correction resets a record to attempt 1 once it
  // matches (see correctResultRecordImpl). A parked number is never
  // published — publish requires status `matched`.
  const baseRows = await db.query(
    `select coalesce(max(attempt_no), 1000)::int as max_no from result_records where result_upload_id = $1`,
    [uploadId],
  );
  let nullKeySeq = Number(baseRows[0]?.max_no ?? 1000);
  for (const r of records) {
    if (r.studentUserId === null || r.courseId === null) {
      nullKeySeq += 1;
    }
    // A `duplicate` record cannot be stored at attempt 1: the DB unique
    // index on (student, course, semester, session, attempt_no) would
    // collide with the attempt that already exists. Park it at the next
    // free attempt number with status `duplicate` — it stays unpublished
    // until Admin confirms it as a retake or corrects it away.
    let attemptNo = r.attemptNo;
    let matchStatus = r.matchStatus;
    let matchNotes = r.matchNotes;
    if (r.studentUserId === null || r.courseId === null) {
      attemptNo = nullKeySeq;
    } else if (matchStatus === "duplicate") {
      const maxRows = await db.query(
        `select coalesce(max(attempt_no), 0)::int as max_no from result_records
          where student_user_id = $1 and course_id = $2
            and semester_id is not distinct from $3
            and academic_session_id is not distinct from $4`,
        [r.studentUserId, r.courseId, semesterId, sessionId],
      );
      const maxNo = Number(maxRows[0]?.max_no ?? 0);
      attemptNo = maxNo + 1;
      matchNotes = `${matchNotes ?? ""} Stored as attempt ${attemptNo} pending Admin confirmation as a retake.`.trim();
    }
    await db.query(
      `insert into result_records
         (result_upload_id, student_user_id, student_id_raw, course_id, course_code_raw,
          course_title_raw, credit, letter_grade, grade_point, status,
          semester_id, academic_session_id, attempt_no, ocr_confidence,
          match_status, match_notes)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        uploadId,
        r.studentUserId,
        r.studentIdRaw,
        r.courseId,
        r.courseCodeRaw,
        r.courseTitleRaw,
        r.credit === null ? null : Number(r.credit),
        r.letterGrade,
        r.gradePoint === null ? null : Number(r.gradePoint),
        r.status,
        semesterId,
        sessionId,
        attemptNo,
        r.ocrConfidence,
        matchStatus,
        matchNotes,
      ],
    );
  }
}

/**
 * Run the extraction job for one upload, one page at a time (tests call
 * this directly and await it; `startResultExtractionImpl` fires it
 * without awaiting). Page 1 establishes the total page count from the
 * PDF header; each completed page's matched records are stored and the
 * progress summary updated before the next page starts.
 */
export async function runResultExtraction(
  uploadId: string,
  deps: ResultAdminDeps = {},
): Promise<{ status: string; totalRecords: number }> {
  const db = await resolveDb(deps);
  const upload = await loadUpload(db, uploadId);
  const sessionId = (upload.academic_session_id as string | null) ?? null;
  const semesterId = (upload.semester_id as string | null) ?? null;
  const targetSemesterName = await loadSemesterName(db, semesterId);
  const storageKey = String(upload.storage_key);
  const resultDb = deps.resultDb ?? createSqlResultDb();
  const extract = deps.extractResult ?? extractResultPdf;
  await db.query(
    `update result_uploads set status = 'processing',
       extraction_summary = $2::jsonb, updated_at = now() where id = $1`,
    [
      uploadId,
      JSON.stringify({ progress: 0, stage: "extracting", pagesProcessed: 0, totalPages: null, recordsSoFar: 0 }),
    ],
  );
  try {
    const storage = await resolveStorage(deps);
    const { body } = await storage.get(storageKey);
    const dir = await mkdtemp(join(tmpdir(), "result-admin-"));
    const pdfPath = join(dir, "result.pdf");
    try {
      await writeFile(pdfPath, body);
      // Fresh run: drop records from any earlier (partial) run of this upload.
      await db.query(`delete from result_records where result_upload_id = $1`, [uploadId]);
      const first = await extract(pdfPath, { pages: [1] });
      const totalPages = first.header.pageCount ?? 1;
      let header = first.header;
      let courses = first.courses;
      let recordsSoFar = 0;
      const warnings = [...first.warnings];
      // Phase 2D pairing: keep every page's extracted records and
      // per-page course lists in memory so the odd/even pairing +
      // course-schema report can be computed once all pages are in.
      // Nothing here is published — the report lands in
      // `extraction_summary` for the Admin preview, and publication
      // still requires every stored record to be `matched`.
      const allExtracted: ExtractedResultRecord[] = [];
      const coursesByPage: Record<number, string[]> = {};
      coursesByPage[1] = first.courses.map((c) => c.code);
      const matchAndStore = async (recs: ExtractedResultRecord[], pageNo: number) => {
        allExtracted.push(...recs);
        const { records } = await matchResultRecords(recs, resultDb, {
          semesterId,
          academicSessionId: sessionId,
          expectedSemesterName: header.yearTerm,
          targetSemesterName,
        });
        await storeMatchedRecords(db, uploadId, records, semesterId, sessionId);
        recordsSoFar += records.length;
        return records;
      };
      await matchAndStore(first.records, 1);
      await db.query(
        `update result_uploads set extraction_summary = $2::jsonb, updated_at = now() where id = $1`,
        [
          uploadId,
          JSON.stringify({
            progress: Math.round((1 / totalPages) * 100),
            stage: "extracting",
            pagesProcessed: 1,
            totalPages,
            recordsSoFar,
            header,
            courses,
            warnings,
          }),
        ],
      );
      for (let page = 2; page <= totalPages; page += 1) {
        const pageRes = await extract(pdfPath, { pages: [page] });
        warnings.push(...pageRes.warnings);
        coursesByPage[page] = pageRes.courses.map((c) => c.code);
        if (!header.programme && pageRes.header.programme) header = pageRes.header;
        if (courses.length === 0) courses = pageRes.courses;
        await matchAndStore(pageRes.records, page);
        await db.query(
          `update result_uploads set extraction_summary = $2::jsonb, updated_at = now() where id = $1`,
          [
            uploadId,
            JSON.stringify({
              progress: Math.round((page / totalPages) * 100),
              stage: "extracting",
              pagesProcessed: page,
              totalPages,
              recordsSoFar,
              header,
              courses,
              warnings,
            }),
          ],
        );
      }
      const counts = await db.query(
        `select match_status, count(*)::int as n from result_records where result_upload_id = $1 group by match_status`,
        [uploadId],
      );
      const byStatus: Record<string, number> = {};
      for (const c of counts) byStatus[String(c.match_status)] = toNum(c.n) ?? 0;
      // Odd/even pairing + course-schema report (Phase 2D). The
      // reference 10-course schema is applied ONLY when the header
      // identifies the Spring 2026 3rd-year-1st-term sheet; any other
      // examination gets structural checks only (roll-set alignment,
      // duplicates), so a different semester is never false-blocked
      // by this sheet's course list.
      const pairing = pairResultPages(
        allExtracted,
        coursesByPage,
        isReferenceExamination(header.examination, header.yearTerm)
          ? REFERENCE_COURSE_CODES
          : null,
      );
      if (!pairing.clean) {
        warnings.push(
          `page pairing: ${pairing.misalignedPairs} misaligned pair(s), ` +
            `${pairing.singleSideStudents.length} single-side student(s), ` +
            `${pairing.duplicateKeys.length} duplicate identit(ies), ` +
            `${pairing.unknownCourses.length} unknown course code(s) — see the pairing report before publishing`,
        );
      }
      await db.query(
        `update result_uploads set status = 'extracted',
           extraction_summary = $2::jsonb, updated_at = now() where id = $1`,
        [
          uploadId,
          JSON.stringify({
            progress: 100,
            stage: "extracted",
            pagesProcessed: totalPages,
            totalPages,
            recordsSoFar,
            header,
            courses,
            warnings,
            byStatus,
            pairing,
            publishable: recordsSoFar > 0 && (byStatus.matched ?? 0) === recordsSoFar,
          }),
        ],
      );
      return { status: "extracted", totalRecords: recordsSoFar };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Result extraction failed.";
    await db
      .query(
        `update result_uploads set status = 'failed',
           extraction_summary = $2::jsonb, updated_at = now() where id = $1`,
        [uploadId, JSON.stringify({ progress: 0, stage: "failed", error: message })],
      )
      .catch(() => undefined);
    throw err;
  }
}

export async function startResultExtractionImpl(
  adminUserId: string,
  uploadId: string,
  deps: ResultAdminDeps = {},
): Promise<{ uploadId: string; status: string }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const upload = await loadUpload(db, uploadId);
  const status = String(upload.status);
  if (!["uploaded", "failed", "extracted"].includes(status)) {
    throw new Error(
      `INVALID_STATUS: extraction can only start from an uploaded, failed or extracted upload (current: ${status}).`,
    );
  }
  void runResultExtraction(uploadId, deps).catch((err: unknown) => {
    console.error(
      `[results] background extraction failed for upload ${uploadId}:`,
      err instanceof Error ? err.message : String(err),
    );
  });
  return { uploadId, status: "processing" };
}

export interface ResultRecordRow {
  id: string;
  studentIdRaw: string;
  studentUserId: string | null;
  courseCodeRaw: string | null;
  courseTitleRaw: string | null;
  credit: number | null;
  letterGrade: string | null;
  gradePoint: number | null;
  status: string;
  attemptNo: number;
  ocrConfidence: number | null;
  matchStatus: string;
  matchNotes: string | null;
  isPublished: boolean;
  page: number | null;
}

export interface ResultValidation {
  total: number;
  matched: number;
  ambiguous: number;
  unknownStudent: number;
  duplicate: number;
  missingField: number;
  invalidCourse: number;
  wrongSemester: number;
  inconsistent: number;
  publishable: boolean;
}

export interface PublicationSummary {
  /** Stored records in this upload. */
  totalRecords: number;
  /** Distinct Roll Numbers in this upload. */
  distinctStudents: number;
  /** Distinct students whose every record is `matched`. */
  studentsAllMatched: number;
  /** Distinct students with at least one non-`matched` record. */
  studentsWithIssues: number;
  /** (student, course) identities appearing more than once in this upload. */
  duplicateIdentities: number;
  /** Records whose letter grade / grade point do not agree. */
  invalidGrades: number;
  /** Records flagged ambiguous (low OCR confidence or repaired glyphs). */
  ambiguousValues: number;
  /** Blank course cells from the pairing report (null when the upload predates pairing). */
  missingCourseCells: number | null;
}

export interface ResultPreview {
  upload: ResultUploadRow;
  records: ResultRecordRow[];
  validation: ResultValidation;
  /** Odd/even page-pairing report from extraction (null for uploads extracted before Phase 2D). */
  pairing: PairingReport | null;
  publication: PublicationSummary;
  publications: {
    id: string;
    publishedAt: string | null;
    publishedBy: string | null;
    isCurrent: boolean;
  }[];
  policiesMissing: string[];
}

export async function getResultUploadImpl(
  adminUserId: string,
  uploadId: string,
  deps: ResultAdminDeps = {},
): Promise<ResultPreview> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const upload = rowToResultUpload(await loadUpload(db, uploadId));
  const rows = await db.query(
    `select * from result_records where result_upload_id = $1
     order by student_id_raw, course_code_raw, attempt_no`,
    [uploadId],
  );
  const records: ResultRecordRow[] = rows.map((r) => ({
    id: String(r.id),
    studentIdRaw: String(r.student_id_raw),
    studentUserId: (r.student_user_id as string | null) ?? null,
    courseCodeRaw: (r.course_code_raw as string | null) ?? null,
    courseTitleRaw: (r.course_title_raw as string | null) ?? null,
    credit: toNum(r.credit),
    letterGrade: (r.letter_grade as string | null) ?? null,
    gradePoint: toNum(r.grade_point),
    status: String(r.status),
    attemptNo: toNum(r.attempt_no) ?? 1,
    ocrConfidence: toNum(r.ocr_confidence),
    matchStatus: String(r.match_status),
    matchNotes: (r.match_notes as string | null) ?? null,
    isPublished: r.is_published === true,
    page: null,
  }));
  const validation: ResultValidation = {
    total: records.length,
    matched: 0,
    ambiguous: 0,
    unknownStudent: 0,
    duplicate: 0,
    missingField: 0,
    invalidCourse: 0,
    wrongSemester: 0,
    inconsistent: 0,
    publishable: false,
  };
  for (const r of records) {
    if (r.matchStatus === "matched") validation.matched += 1;
    else if (r.matchStatus === "ambiguous") validation.ambiguous += 1;
    else if (r.matchStatus === "unknown_student") validation.unknownStudent += 1;
    else if (r.matchStatus === "duplicate") validation.duplicate += 1;
    else if (r.matchStatus === "missing_field") validation.missingField += 1;
    else if (r.matchStatus === "invalid_course") validation.invalidCourse += 1;
    else if (r.matchStatus === "wrong_semester") validation.wrongSemester += 1;
    else if (r.matchStatus === "inconsistent") validation.inconsistent += 1;
  }
  validation.publishable = records.length > 0 && validation.matched === records.length;
  // Publication readiness (Phase 2D): student-level counts the
  // record table alone does not show, plus the pairing report the
  // extraction stored in `extraction_summary` (null for uploads
  // extracted before Phase 2D — those keep working, they simply
  // have no pairing report to show).
  const summaryRaw = (upload.summary?.pairing ?? null) as unknown;
  const pairing =
    summaryRaw && typeof summaryRaw === "object"
      ? (summaryRaw as PairingReport)
      : null;
  const byStudent = new Map<string, ResultRecordRow[]>();
  for (const r of records) {
    const list = byStudent.get(r.studentIdRaw) ?? [];
    list.push(r);
    byStudent.set(r.studentIdRaw, list);
  }
  let studentsAllMatched = 0;
  for (const list of byStudent.values()) {
    if (list.every((r) => r.matchStatus === "matched")) studentsAllMatched += 1;
  }
  const identityGroups = new Map<string, number>();
  for (const r of records) {
    const key = `${r.studentIdRaw} :: ${r.courseCodeRaw ?? ""}`;
    identityGroups.set(key, (identityGroups.get(key) ?? 0) + 1);
  }
  let duplicateIdentities = 0;
  for (const n of identityGroups.values()) if (n > 1) duplicateIdentities += 1;
  const publication: PublicationSummary = {
    totalRecords: records.length,
    distinctStudents: byStudent.size,
    studentsAllMatched,
    studentsWithIssues: byStudent.size - studentsAllMatched,
    duplicateIdentities,
    invalidGrades: validation.inconsistent,
    ambiguousValues: validation.ambiguous,
    missingCourseCells: pairing ? pairing.missingCourseCells : null,
  };
  const pubRows = await db.query(
    `select id, published_at, published_by, is_current
     from result_publications where result_upload_id = $1 order by published_at desc`,
    [uploadId],
  );
  const policyRows = await db.query(
    `select key from academic_policies where key in ('grading_scale','pass_mark','retake_policy')`,
  );
  const have = new Set(policyRows.map((r) => String(r.key)));
  return {
    upload,
    records,
    validation,
    pairing,
    publication,
    publications: pubRows.map((p) => ({
      id: String(p.id),
      publishedAt: toIso(p.published_at),
      publishedBy: (p.published_by as string | null) ?? null,
      isCurrent: p.is_current === true,
    })),
    policiesMissing: ["grading_scale", "pass_mark", "retake_policy"].filter(
      (k) => !have.has(k),
    ),
  };
}

/**
 * Admin correction of one record: the edited fields are re-matched
 * (Student ID is the key — a corrected ID must resolve to a real
 * student profile, never to a name guess). `confirmRetake` moves a
 * `duplicate` record to the next free `attempt_no` instead of
 * overwriting attempt 1. Every changed field is written to
 * `result_corrections` as an audit trail.
 */
export async function correctResultRecordImpl(
  adminUserId: string,
  input: {
    recordId: string;
    studentIdRaw?: string;
    courseCodeRaw?: string;
    letterGrade?: string | null;
    gradePoint?: string | null;
    confirmRetake?: boolean;
    reason?: string;
  },
  deps: ResultAdminDeps = {},
): Promise<{ recordId: string; matchStatus: string; attemptNo: number }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const rows = await db.query(
    `select * from result_records where id = $1 limit 1`,
    [input.recordId],
  );
  const row = rows[0];
  if (!row) throw new Error("NOT_FOUND: result record not found.");
  if (row.is_published === true) {
    throw new Error("INVALID_STATUS: a published record cannot be corrected here — use a correction workflow, not an overwrite.");
  }
  const studentIdRaw = (input.studentIdRaw ?? String(row.student_id_raw)).trim();
  const courseCodeRaw = (input.courseCodeRaw ?? String(row.course_code_raw ?? "")).trim();
  const letterGrade =
    input.letterGrade !== undefined
      ? input.letterGrade?.trim() || null
      : ((row.letter_grade as string | null) ?? null);
  const gradePoint =
    input.gradePoint !== undefined
      ? input.gradePoint === null || input.gradePoint === ""
        ? null
        : Number(input.gradePoint)
      : toNum(row.grade_point);
  if (!studentIdRaw || !courseCodeRaw) {
    throw new Error("INVALID_INPUT: student ID and course code are required.");
  }
  if (letterGrade === null && gradePoint === null) {
    throw new Error("INVALID_INPUT: a record needs a letter grade or a grade point.");
  }
  const semesterId = (row.semester_id as string | null) ?? null;
  const sessionId = (row.academic_session_id as string | null) ?? null;
  const targetSemesterName = await loadSemesterName(db, semesterId);
  const resultDb = deps.resultDb ?? createSqlResultDb();
  const candidate: ExtractedResultRecord = {
    studentIdRaw,
    courseCodeRaw,
    courseTitleRaw: (row.course_title_raw as string | null) ?? "",
    letterGrade,
    gradePoint: gradePoint === null ? null : String(gradePoint),
    status: String(row.status) as "regular" | "retake" | "supplementary",
    ocrConfidence: toNum(row.ocr_confidence),
    ambiguous: false,
    page: 1,
  };
  const { records } = await matchResultRecords([candidate], resultDb, {
    semesterId,
    academicSessionId: sessionId,
    expectedSemesterName: null,
    targetSemesterName,
  });
  let matched = records[0];
  let attemptNo = toNum(row.attempt_no) ?? 1;
  const isSelf =
    matched.studentUserId !== null &&
    matched.courseId !== null &&
    (row.student_user_id as string | null) === matched.studentUserId &&
    (row.course_id as string | null) === matched.courseId &&
    (row.semester_id as string | null) === semesterId &&
    (row.academic_session_id as string | null) === sessionId;
  if (matched.matchStatus === "duplicate" && isSelf) {
    // The matcher flags the record as a duplicate of ITSELF (the
    // existing-attempt check does not exclude the record being
    // corrected) — a grade-only correction of an already-matched
    // record. Keep its attempt number and matched status.
    matched = { ...matched, matchStatus: "matched" };
  } else if (matched.matchStatus === "matched") {
    // A freshly matched record takes attempt 1 (the matcher already
    // verified no attempt 1 exists for it) — this also resets any
    // parking number (>= 1000) it was stored under while unmatched.
    attemptNo = 1;
  } else if (matched.matchStatus === "duplicate" && matched.studentUserId && matched.courseId) {
    // The corrected record collides with an existing attempt 1 (that is
    // why it is a duplicate) — the DB unique index forbids storing it
    // at attempt 1. Park it at the next free attempt number and keep
    // status `duplicate` until Admin confirms the retake; confirming
    // flips it to `matched` at that same attempt number.
    const maxRows = await db.query(
      `select coalesce(max(attempt_no), 0)::int as max_no from result_records
        where student_user_id = $1 and course_id = $2
          and semester_id is not distinct from $3
          and academic_session_id is not distinct from $4
          and id <> $5`,
      [matched.studentUserId, matched.courseId, semesterId, sessionId, input.recordId],
    );
    attemptNo = (toNum(maxRows[0]?.max_no) ?? 0) + 1;
    matched = {
      ...matched,
      attemptNo,
      matchNotes: `${matched.matchNotes ?? ""} Stored as attempt ${attemptNo} pending Admin confirmation as a retake.`.trim(),
    };
  }
  if (input.confirmRetake && matched.matchStatus === "duplicate") {
    matched = { ...matched, matchStatus: "matched", attemptNo, matchNotes: `confirmed retake — new attempt ${attemptNo}` };
  }
  const reason = (input.reason ?? "").trim();
  const changes: { field: string; oldValue: string | null; newValue: string | null }[] = [];
  const track = (field: string, oldV: unknown, newV: unknown) => {
    if (String(oldV ?? "") !== String(newV ?? "")) {
      changes.push({ field, oldValue: oldV == null ? null : String(oldV), newValue: newV == null ? null : String(newV) });
    }
  };
  track("student_id_raw", row.student_id_raw, studentIdRaw);
  track("course_code_raw", row.course_code_raw, courseCodeRaw);
  track("letter_grade", row.letter_grade, letterGrade);
  track("grade_point", row.grade_point, gradePoint);
  if (attemptNo !== (toNum(row.attempt_no) ?? 1)) {
    track("attempt_no", row.attempt_no, attemptNo);
  }
  await db.query(
    `update result_records
        set student_user_id = $2, student_id_raw = $3, course_id = $4,
            course_code_raw = $5, credit = $6, letter_grade = $7, grade_point = $8,
            attempt_no = $9, match_status = $10, match_notes = $11,
            corrected_by = $12, corrected_at = now(), updated_at = now()
      where id = $1`,
    [
      input.recordId,
      matched.studentUserId,
      studentIdRaw,
      matched.courseId,
      courseCodeRaw,
      matched.credit === null ? null : Number(matched.credit),
      letterGrade,
      gradePoint,
      attemptNo,
      matched.matchStatus,
      matched.matchNotes,
      adminUserId,
    ],
  );
  for (const c of changes) {
    await db.query(
      `insert into result_corrections (result_record_id, corrected_by, field, old_value, new_value, reason)
       values ($1, $2, $3, $4, $5, $6)`,
      [input.recordId, adminUserId, c.field, c.oldValue, c.newValue, reason || null],
    );
  }
  return { recordId: input.recordId, matchStatus: matched.matchStatus, attemptNo };
}

/**
 * Publish: refuses while any stored record is not `matched` — ambiguous
 * records (17/52 on page 1 of the supplied PDF) and the record with no
 * letter grade must be corrected or confirmed first. Published records
 * are flagged `is_published`; a new `result_publications` row becomes
 * current for the session+semester. Previous semesters are untouched.
 */
export async function publishResultsImpl(
  adminUserId: string,
  uploadId: string,
  deps: ResultAdminDeps = {},
): Promise<{ published: number }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const preview = await getResultUploadImpl(adminUserId, uploadId, { db });
  const { upload, records, validation } = preview;
  if (upload.status === "published") {
    throw new Error("ALREADY_PUBLISHED: this upload is already published.");
  }
  if (!upload.academicSessionId || !upload.semesterId) {
    throw new Error("PUBLISH_BLOCKED: an academic session and a semester are required before publishing results.");
  }
  if (!validation.publishable) {
    throw new Error(
      `PUBLISH_BLOCKED: ${validation.total - validation.matched} of ${validation.total} records are not matched ` +
        `(ambiguous ${validation.ambiguous}, unknown student ${validation.unknownStudent}, duplicate ${validation.duplicate}, ` +
        `missing field ${validation.missingField}, invalid course ${validation.invalidCourse}, ` +
        `wrong semester ${validation.wrongSemester}, inconsistent ${validation.inconsistent}) — correct them before publishing.`,
    );
  }
  // Insert the new publication as NOT current first, then flip
  // current in ONE statement (same reason as publishRoutineImpl:
  // the old clear-then-insert left a window with no current
  // publication, and a failed insert — e.g. a concurrent publish —
  // could strand the session+semester with none at all).
  const inserted = await db.query(
    `insert into result_publications (academic_session_id, semester_id, result_upload_id, published_by, is_current)
     values ($1, $2, $3, $4, false) returning id`,
    [upload.academicSessionId, upload.semesterId, uploadId, adminUserId],
  );
  const newPublicationId = String(inserted[0].id);
  await db.query(
    `update result_publications set is_current = (id = $3)
      where academic_session_id = $1 and semester_id is not distinct from $2`,
    [upload.academicSessionId, upload.semesterId, newPublicationId],
  );
  await db.query(
    `update result_records set is_published = true, published_at = now(), updated_at = now()
      where result_upload_id = $1`,
    [uploadId],
  );
  await db.query(
    `update result_uploads set status = 'published', published_at = now(), published_by = $2, updated_at = now() where id = $1`,
    [uploadId, adminUserId],
  );
  await db.query(
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
     values ($1, 'results.published', null, 'result_upload', $2, $3::jsonb, now())`,
    [
      adminUserId,
      uploadId,
      JSON.stringify({ records: records.length, sessionId: upload.academicSessionId, semesterId: upload.semesterId }),
    ],
  );
  // Notification AFTER the publish committed (publication + records
  // + audit rows above). Best effort only: a dispatcher failure is
  // audited as `notification.failed` and swallowed — it can never
  // roll back or report this publish as failed.
  const notify = deps.notifyPublished ?? notifyResultsPublished;
  await runNotificationBestEffort(
    db,
    () =>
      notify(db, {
        uploadId,
        published: records.length,
        sessionId: upload.academicSessionId,
        semesterId: upload.semesterId,
      }),
    {
      actorUserId: adminUserId,
      targetType: "result_upload",
      targetId: uploadId,
      detail: `result_published ${records.length} records`,
    },
  );
  return { published: records.length };
}

/**
 * Finalise CGPA for one session+semester from the PUBLISHED records.
 * BLOCKED until grading_scale + pass_mark + retake_policy are all
 * configured — the error names the missing policies. Failing grades
 * stay in history and do not count as completed credit (the policy's
 * passing grades decide); retakes count per the policy.
 */
export async function finalizeCgpaImpl(
  adminUserId: string,
  input: { academicSessionId: string; semesterId: string },
  deps: ResultAdminDeps = {},
): Promise<{ students: number; finalized: number }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const policyRows = await db.query(
    `select key, value from academic_policies where key in ('grading_scale','pass_mark','retake_policy')`,
  );
  const policies = parsePolicies(
    policyRows.map((r) => ({ key: String(r.key), value: r.value as unknown })),
  );
  if (!policies.gradingScale || policies.missing.length > 0) {
    throw new Error(
      `CGPA_BLOCKED: CGPA finalisation is blocked until the grading policies are configured — missing: ${policies.missing.join(", ")}. Configure them in Academic management before finalising.`,
    );
  }
  const rows = await db.query(
    `select rr.student_user_id, rr.course_id, c.credit, rr.letter_grade, rr.grade_point, rr.attempt_no
     from result_records rr
     left join courses c on c.id = rr.course_id
     where rr.academic_session_id = $1 and rr.semester_id is not distinct from $2
       and rr.is_published and rr.student_user_id is not null and rr.course_id is not null`,
    [input.academicSessionId, input.semesterId],
  );
  const byStudent = new Map<string, typeof rows>();
  for (const r of rows) {
    const key = String(r.student_user_id);
    const list = byStudent.get(key) ?? [];
    list.push(r);
    byStudent.set(key, list);
  }
  let finalized = 0;
  for (const [studentUserId, list] of byStudent) {
    const result = computeCgpa(
      list.map((r) => ({
        studentUserId,
        courseId: String(r.course_id),
        credit: toNum(r.credit) ?? 0,
        letterGrade: (r.letter_grade as string | null) ?? null,
        gradePoint: toNum(r.grade_point),
        attemptNo: toNum(r.attempt_no) ?? 1,
      })),
      policies.gradingScale,
    );
    await db.query(
      `insert into cgpa_records
         (student_user_id, academic_session_id, semester_id, credits_attempted, credits_completed,
          gpa, cgpa, is_finalized, finalized_by, finalized_at, policy_version)
       values ($1,$2,$3,$4,$5,$6,$7,true,$8,now(),$9)
       on conflict (student_user_id, academic_session_id, semester_id) do update
         set credits_attempted = excluded.credits_attempted,
             credits_completed = excluded.credits_completed,
             gpa = excluded.gpa, cgpa = excluded.cgpa, is_finalized = true,
             finalized_by = excluded.finalized_by, finalized_at = now(),
             policy_version = excluded.policy_version, updated_at = now()`,
      [
        studentUserId,
        input.academicSessionId,
        input.semesterId,
        result.creditsAttempted,
        result.creditsCompleted,
        result.gpa,
        result.cgpa,
        adminUserId,
        JSON.stringify(policies.gradingScale.scale),
      ],
    );
    finalized += 1;
  }
  await db.query(
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
     values ($1, 'cgpa.finalized', null, 'academic_session', $2, $3::jsonb, now())`,
    [
      adminUserId,
      input.academicSessionId,
      JSON.stringify({ semesterId: input.semesterId, students: finalized }),
    ],
  );
  return { students: byStudent.size, finalized };
}
