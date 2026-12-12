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
 * Courses printed on the sheet auto-create (guarded, see
 * `../academic/course.server.ts`); records match only ACTIVE
 * students, and a record for a not-yet-registered student stays
 * pending/invisible and auto-links on activation
 * (`./auto-link.server.ts`). Publishing is partial + delta: only
 * `matched` records publish, non-matched records stay pending and
 * unpublished, and publishing again releases whatever has matched
 * since. Ambiguous / inconsistent / duplicate records are never
 * auto-published. A retake is a NEW `attempt_no` row, never an
 * overwrite; the DB unique index is the backstop. The parser reads
 * no printed GPA/CGPA; CGPA is calculated on the owner-directed
 * standard 4.00 scale (2026-12-12, see `cgpa.server.ts`) over
 * course credits (owner rule: lab 1.5, theory 3, Admin-editable).
 */
import { randomUUID } from "node:crypto";
import { withTransaction } from "../registration/register.server.ts";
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
import { deriveSessionFromResultHeader } from "../academic/session-from-pdf.ts";
import {
  findOrCreateAcademicSession,
  findOrCreateSemester,
} from "../academic/session.server.ts";
import {
  checkPairPublishGate,
  persistPairRows,
  recomputePairForUpload,
} from "./pairing-rows.server.ts";
import {
  REFERENCE_COURSE_CODES,
  isReferenceExamination,
  validateGradePair,
} from "./result-schema.ts";
import {
  notifyResultsCorrected,
  notifyResultsPublished,
  runNotificationBestEffort,
  type DispatchResult,
  type ResultsCorrectedInput,
  type ResultsPublishedInput,
} from "../notifications.server.ts";
import {
  buildResultPublishAccounting,
  markResultsPublished,
  resultsBlockedSummary,
  type ResultPublishAccounting,
} from "../publish-accounting.ts";
import { maybeActivateSession } from "../academic/session.server.ts";
import { findOrCreateCourses } from "../academic/course.server.ts";
import {
  rematchPendingResultsForUpload,
  type RematchPendingSummary,
} from "./auto-link.server.ts";

export type { RematchPendingSummary };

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
  /**
   * Test seam for the post-publish CORRECTED-result notification
   * step. Defaults to the real dispatcher
   * (`notifyResultsCorrected`). Same after-commit, best-effort
   * contract as `notifyPublished`; it runs only when this publication
   * superseded at least one previously published (student, course)
   * pair, and never for a failed/rolled-back publication.
   */
  notifyCorrected?: (
    db: DbPort,
    input: ResultsCorrectedInput,
  ) => Promise<DispatchResult>;
  /**
   * Transaction runner (same pattern as Routine Admin
   * `publishRoutineImpl`). Defaults to `withTransaction` (real
   * Postgres pool in production, PGLite fallback when no
   * DATABASE_URL is set). Tests inject a runner over their own
   * PGLite — the global fallback would run against a DIFFERENT
   * database than the test's, so a test that calls
   * `publishResultsImpl` without `tx` is a bug, not a shortcut.
   */
  tx?: <T>(fn: (db: DbPort) => Promise<T>) => Promise<T>;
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
  // No session/semester input (owner ruling 2026-12-11): both are
  // derived from inside the PDF during extraction (find-or-create),
  // so the upload starts with neither.
  const id = randomUUID();
  const storageKey = `result-uploads/${id}/${filename}`;
  const storage = await resolveStorage(deps);
  await storage.put(storageKey, new Uint8Array(body), "application/pdf");
  await db.query(
    `insert into result_uploads (id, uploaded_by, original_filename, storage_key, academic_session_id, semester_id, status)
     values ($1, $2, $3, $4, null, null, 'uploaded')`,
    [id, adminUserId, filename, storageKey],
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
  pageNo: number,
): Promise<void> {
  // Parking (owner directive 2026-12-12): EVERY non-matched record
  // is stored at a parked attempt number >= 1001, continuing above
  // the highest parked number already stored for this upload (so
  // later pages never re-use a number) and above every attempt of
  // its own identity. The unique index on (student, course,
  // semester, session, attempt type, attempt_no) is NULLS NOT
  // DISTINCT, so two pending records with null keys would collide
  // at attempt 1 — and a pending record must never occupy attempt 1
  // either: that slot belongs to the clean record that auto-link /
  // re-match / correction will produce. A parked number is never
  // published (publish flips only `matched` records); resolving a
  // record renumbers it to attempt 1 (or the next free real attempt
  // for a confirmed retake / duplicate).
  const baseRows = await db.query(
    `select coalesce(max(attempt_no), 1000)::int as max_no from result_records
      where result_upload_id = $1 and match_status <> 'matched'`,
    [uploadId],
  );
  let parkSeq = Math.max(1000, Number(baseRows[0]?.max_no ?? 1000));
  for (const r of records) {
    let attemptNo = r.attemptNo;
    let matchNotes = r.matchNotes;
    if (r.matchStatus !== "matched") {
      parkSeq += 1;
      attemptNo = parkSeq;
      if (r.studentUserId !== null && r.courseId !== null) {
        // Next-free for this identity too: a parked record from an
        // earlier upload may already hold a higher number.
        const maxRows = await db.query(
          `select coalesce(max(attempt_no), 0)::int as max_no from result_records
            where student_user_id = $1 and course_id = $2
              and semester_id is not distinct from $3
              and academic_session_id is not distinct from $4
              and status = $5`,
          [r.studentUserId, r.courseId, semesterId, sessionId, r.status],
        );
        const identityMax = Number(maxRows[0]?.max_no ?? 0);
        if (identityMax >= attemptNo) {
          attemptNo = identityMax + 1;
          parkSeq = attemptNo;
        }
      }
      if (r.matchStatus === "duplicate") {
        matchNotes = `${matchNotes ?? ""} Stored parked pending Admin confirmation as a retake.`.trim();
      }
    }
    await db.query(
      `insert into result_records
         (result_upload_id, student_user_id, student_id_raw, course_id, course_code_raw,
          course_title_raw, credit, letter_grade, grade_point, status,
          semester_id, academic_session_id, attempt_no, ocr_confidence,
          match_status, match_notes, source_page)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`,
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
        r.matchStatus,
        matchNotes,
        pageNo,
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
      // CB-2: pair rows from an earlier run go with them — they are
      // re-persisted below once the new pairing report is computed.
      await db.query(`delete from result_page_pairs where upload_id = $1`, [uploadId]);
      const first = await extract(pdfPath, { pages: [1] });
      const totalPages = first.header.pageCount ?? 1;
      // The academic session + semester come from inside the PDF
      // (owner ruling 2026-12-11) — never a manual selector. A
      // header without an unambiguous session/semester fails the
      // extraction here (the catch marks the upload `failed` with
      // the reason); nothing is matched or stored for it. Both rows
      // are find-or-created from the parsed header, and the upload
      // is linked to them, so publishing uses the derived session
      // and semester. The target semester IS the header's semester
      // by construction, so the wrong-semester check cannot
      // false-fire on a derived upload.
      const derived = deriveSessionFromResultHeader(first.header);
      const foundSession = await findOrCreateAcademicSession(db, derived.session);
      const foundSemester = await findOrCreateSemester(db, foundSession.id, derived.semester);
      const sessionId = foundSession.id;
      const semesterId = foundSemester.id;
      const targetSemesterName = derived.semester.name;
      await db.query(
        `update result_uploads set academic_session_id = $2, semester_id = $3, updated_at = now() where id = $1`,
        [uploadId, sessionId, semesterId],
      );
      let header = first.header;
      let courses = first.courses;
      let recordsSoFar = 0;
      const warnings = [...first.warnings];
      // Phase 2D pairing: keep every page's extracted records and
      // per-page course lists in memory so the odd/even pairing +
      // course-schema report can be computed once all pages are in.
      // Nothing here is published — the report lands in
      // `extraction_summary` for the Admin preview. Publication is
      // partial: only `matched` records publish, the rest stay
      // pending (unknown students auto-link on activation).
      const allExtracted: ExtractedResultRecord[] = [];
      const coursesByPage: Record<number, string[]> = {};
      coursesByPage[1] = first.courses.map((c) => c.code);
      // Course auto-seeding (owner directive 2026-12-12): the
      // courses printed on each page are find-or-created BEFORE that
      // page is matched, so records link to real course rows without
      // anyone pre-creating the academic structure. Guarded (see
      // course.server.ts): reference-sheet codes/titles are
      // official-only, other sheets need a printed title, and an
      // existing course is never overwritten. Creations are audited
      // per page and accumulated into the extraction summary.
      const coursesAutoCreated: string[] = [];
      const uploadedBy = String(upload.uploaded_by ?? "") || null;
      const seedPageCourses = async (
        pageCourses: { code: string; title: string }[],
        pageNo: number,
      ) => {
        // Also seed from the records themselves: a page whose header
        // course list OCR missed a column still carries code+title
        // on every record of that column.
        const { created } = await findOrCreateCourses(db, pageCourses, {
          referenceExamination: isReferenceExamination(
            header.examination,
            header.yearTerm,
          ),
        });
        if (created.length > 0) {
          for (const c of created) {
            if (!coursesAutoCreated.includes(c.code)) coursesAutoCreated.push(c.code);
          }
          await db.query(
            `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
             values ($1, 'results.courses_auto_created', null, 'result_upload', $2, $3::jsonb, now())`,
            [
              uploadedBy,
              uploadId,
              JSON.stringify({
                count: created.length,
                codes: created.map((c) => c.code),
                page: pageNo,
                source: "extraction",
              }),
            ],
          );
        }
      };
      const matchAndStore = async (
        recs: ExtractedResultRecord[],
        pageNo: number,
        pageCourses: { code: string; title: string }[],
      ) => {
        allExtracted.push(...recs);
        const seedInputs = [...pageCourses];
        const seenCodes = new Set(seedInputs.map((c) => c.code.trim().toUpperCase()));
        for (const r of recs) {
          const code = (r.courseCodeRaw ?? "").trim().toUpperCase();
          if (code && !seenCodes.has(code)) {
            seenCodes.add(code);
            seedInputs.push({ code: r.courseCodeRaw, title: r.courseTitleRaw });
          }
        }
        await seedPageCourses(seedInputs, pageNo);
        const { records } = await matchResultRecords(recs, resultDb, {
          semesterId,
          academicSessionId: sessionId,
          expectedSemesterName: header.yearTerm,
          targetSemesterName,
        });
        await storeMatchedRecords(db, uploadId, records, semesterId, sessionId, pageNo);
        recordsSoFar += records.length;
        return records;
      };
      await matchAndStore(first.records, 1, first.courses);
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
            coursesAutoCreated,
          }),
        ],
      );
      for (let page = 2; page <= totalPages; page += 1) {
        const pageRes = await extract(pdfPath, { pages: [page] });
        warnings.push(...pageRes.warnings);
        coursesByPage[page] = pageRes.courses.map((c) => c.code);
        if (!header.programme && pageRes.header.programme) header = pageRes.header;
        if (courses.length === 0) courses = pageRes.courses;
        await matchAndStore(pageRes.records, page, pageRes.courses);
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
              coursesAutoCreated,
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
      // CB-2 / 0031: persist the pairs as rows and link each stored
      // record to its pair (via source_page). The publish gate reads
      // these rows; the JSON report below stays for the preview UI.
      const expectedForPairs = isReferenceExamination(header.examination, header.yearTerm)
        ? REFERENCE_COURSE_CODES
        : null;
      await persistPairRows(db, uploadId, pairing, expectedForPairs);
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
            coursesAutoCreated,
            // Partial publish: any matched record is publishable
            // (the pair gate in the preview/publish path is the
            // authoritative check); pending records never block.
            publishable: (byStatus.matched ?? 0) > 0,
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
  /** 0032 voided state: a voided record is kept for audit but never published or counted. */
  isVoided: boolean;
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
  /**
   * Part 3: records the Admin set aside as spurious. They are kept
   * for audit but excluded from `total` and from every other count
   * here — and counted here, so they are never invisible.
   */
  voided: number;
  publishable: boolean;
}

export interface PublicationSummary {
  /** Stored records in this upload. */
  totalRecords: number;
  /** Records the Admin set aside as spurious (kept, never published). */
  voided: number;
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
  /**
   * Completeness accounting (Part 3): every stored record in exactly
   * one bucket — published, ready, waiting for review (by reason),
   * or set aside (voided) — with the total. The publish button and
   * the publish summary read this.
   */
  accounting: ResultPublishAccounting;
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
    page: r.source_page === null || r.source_page === undefined ? null : Number(r.source_page),
    isVoided: r.is_voided === true,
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
    voided: 0,
    publishable: false,
  };
  // 0032: voided records are kept for audit but never counted and
  // never publishable — they are excluded from every count below,
  // and counted in `voided` so they are never invisible (Part 3:
  // before this, no count anywhere named them — the buckets summed
  // to the live total while the header total included them).
  for (const r of records) {
    if (r.isVoided) {
      validation.voided += 1;
      continue;
    }
    if (r.matchStatus === "matched") validation.matched += 1;
    else if (r.matchStatus === "ambiguous") validation.ambiguous += 1;
    else if (r.matchStatus === "unknown_student") validation.unknownStudent += 1;
    else if (r.matchStatus === "duplicate") validation.duplicate += 1;
    else if (r.matchStatus === "missing_field") validation.missingField += 1;
    else if (r.matchStatus === "invalid_course") validation.invalidCourse += 1;
    else if (r.matchStatus === "wrong_semester") validation.wrongSemester += 1;
    else if (r.matchStatus === "inconsistent") validation.inconsistent += 1;
  }
  const liveRecords = records.filter((r) => !r.isVoided);
  validation.total = liveRecords.length;
  // Partial publish (owner directive 2026-12-12): publishable means
  // at least one matched record is ready and the pair gate passes
  // (set from the accounting below) — pending records never block.
  validation.publishable = false;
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
  // Part 3: student-level counts run over LIVE records only — a
  // voided record must not keep its student in "with issues" (or
  // count toward a duplicate identity) after the Admin set it aside.
  for (const r of liveRecords) {
    const list = byStudent.get(r.studentIdRaw) ?? [];
    list.push(r);
    byStudent.set(r.studentIdRaw, list);
  }
  let studentsAllMatched = 0;
  for (const list of byStudent.values()) {
    if (list.every((r) => r.matchStatus === "matched")) studentsAllMatched += 1;
  }
  const identityGroups = new Map<string, number>();
  for (const r of liveRecords) {
    const key = `${r.studentIdRaw} :: ${r.courseCodeRaw ?? ""}`;
    identityGroups.set(key, (identityGroups.get(key) ?? 0) + 1);
  }
  let duplicateIdentities = 0;
  for (const n of identityGroups.values()) if (n > 1) duplicateIdentities += 1;
  const publication: PublicationSummary = {
    totalRecords: records.length,
    voided: records.filter((r) => r.isVoided).length,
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
    `select key, value from academic_policies where key in ('grading_scale','pass_mark','retake_policy')`,
  );
  // Owner ruling 2026-12-12: the standard 4.00 scale is the default
  // policy, so nothing is "missing" unless a configured policy is
  // malformed (parsePolicies fails closed only then).
  const policies = parsePolicies(
    policyRows.map((r) => ({ key: String(r.key), value: r.value as unknown })),
  );
  // Part 3: completeness accounting over ALL stored rows (live +
  // voided), with the live pair-gate blockers counted alongside —
  // the invariant total = published + ready + pending + voided is
  // checked inside the builder.
  const pairGate = await checkPairPublishGate(db, uploadId);
  const accounting = buildResultPublishAccounting(
    records.map((r) => ({
      matchStatus: r.matchStatus,
      isPublished: r.isPublished,
      isVoided: r.isVoided,
    })),
    {
      pairBlockers: pairGate.blockers.length,
      missingCourseCells: pairing ? pairing.missingCourseCells : null,
    },
  );
  // validation.publishable = something is ready; the accounting's
  // publishable additionally requires the pair gate to pass (the
  // publish path checks the pair gate itself for the detailed
  // blocker list + audit).
  validation.publishable = accounting.ready > 0;
  return {
    upload,
    records,
    validation,
    pairing,
    publication,
    accounting,
    publications: pubRows.map((p) => ({
      id: String(p.id),
      publishedAt: toIso(p.published_at),
      publishedBy: (p.published_by as string | null) ?? null,
      isCurrent: p.is_current === true,
    })),
    policiesMissing: policies.missing,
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
    /**
     * D1: the Admin selects the attempt type when the PDF did not
     * determine it (or determined it wrong). Changing the type
     * re-keys the record's identity — it is tracked in
     * `result_corrections` like any other field change.
     */
    attemptType?: "regular" | "retake" | "supplementary";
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
  const attemptType =
    input.attemptType ?? (String(row.status) as "regular" | "retake" | "supplementary");
  if (!["regular", "retake", "supplementary"].includes(attemptType)) {
    throw new Error("INVALID_INPUT: attempt type must be regular, retake or supplementary.");
  }
  const candidate: ExtractedResultRecord = {
    studentIdRaw,
    courseCodeRaw,
    courseTitleRaw: (row.course_title_raw as string | null) ?? "",
    letterGrade,
    gradePoint: gradePoint === null ? null : String(gradePoint),
    status: attemptType,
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
    // The corrected record collides with an existing attempt (that is
    // why it is a duplicate) — the DB unique index forbids storing it
    // at that attempt number. Park it at the next free attempt number
    // FOR ITS ATTEMPT TYPE (D1) and keep status `duplicate` until
    // Admin confirms the retake; confirming flips it to `matched` at
    // that same attempt number.
    const maxRows = await db.query(
      `select coalesce(max(attempt_no), 0)::int as max_no from result_records
        where student_user_id = $1 and course_id = $2
          and semester_id is not distinct from $3
          and academic_session_id is not distinct from $4
          and status = $5
          and id <> $6`,
      [matched.studentUserId, matched.courseId, semesterId, sessionId, matched.status, input.recordId],
    );
    attemptNo = (toNum(maxRows[0]?.max_no) ?? 0) + 1;
    matched = {
      ...matched,
      attemptNo,
      matchNotes: `${matched.matchNotes ?? ""} Stored as attempt ${attemptNo} pending Admin confirmation as a retake.`.trim(),
    };
  }
  if (matched.matchStatus !== "matched" && matched.matchStatus !== "duplicate") {
    // Park every other non-matched outcome at >= 1001 / next-free
    // (same rule as extraction storage): a corrected record that
    // now carries both ids must not collide with — or occupy —
    // attempt 1 while it is still pending.
    const parkRows = await db.query(
      `select coalesce(max(attempt_no), 1000)::int as max_no from result_records
        where result_upload_id = $1 and match_status <> 'matched' and id <> $2`,
      [String(row.result_upload_id), input.recordId],
    );
    let parked = Math.max(1001, (toNum(parkRows[0]?.max_no) ?? 1000) + 1);
    if (matched.studentUserId && matched.courseId) {
      const idRows = await db.query(
        `select coalesce(max(attempt_no), 0)::int as max_no from result_records
          where student_user_id = $1 and course_id = $2
            and semester_id is not distinct from $3
            and academic_session_id is not distinct from $4
            and status = $5 and id <> $6`,
        [matched.studentUserId, matched.courseId, semesterId, sessionId, matched.status, input.recordId],
      );
      parked = Math.max(parked, (toNum(idRows[0]?.max_no) ?? 0) + 1);
    }
    // Keep an already-parked number when it cannot collide.
    attemptNo = attemptNo >= 1001 && attemptNo >= parked - 1 ? attemptNo : parked;
    if (attemptNo < 1001) attemptNo = parked;
  }
  if (input.confirmRetake && matched.matchStatus === "duplicate") {
    // Confirming a retake renumbers a parked duplicate (>= 1001)
    // to the next free REAL attempt number for its identity.
    if (attemptNo >= 1001 && matched.studentUserId && matched.courseId) {
      const takenRows = await db.query(
        `select attempt_no from result_records
          where student_user_id = $1 and course_id = $2
            and semester_id is not distinct from $3
            and academic_session_id is not distinct from $4
            and status = $5 and id <> $6`,
        [matched.studentUserId, matched.courseId, semesterId, sessionId, matched.status, input.recordId],
      );
      const taken = new Set(takenRows.map((r) => toNum(r.attempt_no) ?? 0));
      attemptNo = 1;
      while (taken.has(attemptNo)) attemptNo += 1;
    }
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
  track("status", row.status, matched.status);
  if (attemptNo !== (toNum(row.attempt_no) ?? 1)) {
    track("attempt_no", row.attempt_no, attemptNo);
  }
  await db.query(
    `update result_records
        set student_user_id = $2, student_id_raw = $3, course_id = $4,
            course_code_raw = $5, credit = $6, letter_grade = $7, grade_point = $8,
            attempt_no = $9, match_status = $10, match_notes = $11,
            corrected_by = $12, corrected_at = now(), updated_at = now(),
            status = $13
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
      matched.status,
    ],
  );
  for (const c of changes) {
    await db.query(
      `insert into result_corrections (result_record_id, corrected_by, field, old_value, new_value, reason)
       values ($1, $2, $3, $4, $5, $6)`,
      [input.recordId, adminUserId, c.field, c.oldValue, c.newValue, reason || null],
    );
  }
  // Spec gap (audit): corrections previously had NO `audit_logs`
  // row — the trail lived only in `result_corrections`. Record the
  // correction itself, with the changed fields (never the grades
  // of other students).
  if (changes.length > 0) {
    await db.query(
      `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       values ($1, 'results.record_corrected', null, 'result_record', $2, $3::jsonb, now())`,
      [
        adminUserId,
        input.recordId,
        JSON.stringify({
          fields: changes.map((c) => c.field),
          matchStatus: matched.matchStatus,
          attemptNo,
          reason: reason || null,
        }),
      ],
    );
  }
  // CB-2: a correction can change a pair's roll set (a corrected
  // Student ID moves the record to another roll, or a corrected
  // course code changes the pair's unknown-course state) — recompute
  // the affected pair from the live records. The correction itself
  // is not transactional (pre-existing shape: update + corrections
  // inserts are sequential on the same connection), so the recompute
  // is sequential too, on the same connection.
  const pairRows = await db.query(
    `select page_pair_id from result_records where id = $1 limit 1`,
    [input.recordId],
  );
  const pairId = (pairRows[0] as Record<string, unknown> | undefined)?.page_pair_id;
  if (typeof pairId === "string" && pairId) {
    await recomputePairForUpload(db, pairId);
  }
  return { recordId: input.recordId, matchStatus: matched.matchStatus, attemptNo };
}

/**
 * Void one record (0032 voided state, admin-only).
 *
 * An UNPUBLISHED record that turns out to be spurious (an OCR
 * ghost, a row that belongs to another sheet) is voided rather
 * than deleted: the row is kept for audit (`is_voided = true`),
 * excluded from validation counts and from publication, and no
 * longer counts against its pair (the pair is recomputed in the
 * same step). A PUBLISHED record cannot be voided here — a
 * published record goes through republication (supersession),
 * never a silent void. Voiding is recorded in `result_corrections`
 * (field `is_voided`) and in `audit_logs`
 * (`results.record_voided`).
 */
export async function voidResultRecordImpl(
  adminUserId: string,
  input: { recordId: string; reason: string },
  deps: ResultAdminDeps = {},
): Promise<{ recordId: string; isVoided: true }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const reason = (input.reason ?? "").trim();
  if (!reason) {
    throw new Error("REASON_REQUIRED: a reason is required to void a result record.");
  }
  const rows = await db.query(
    `select id, page_pair_id, is_published, is_voided from result_records where id = $1 limit 1`,
    [input.recordId],
  );
  const row = rows[0];
  if (!row) throw new Error("NOT_FOUND: result record not found.");
  if (row.is_published === true) {
    throw new Error("INVALID_STATUS: a published record cannot be voided — use republication, not a void.");
  }
  if (row.is_voided === true) return { recordId: input.recordId, isVoided: true as const };
  await db.query(
    `update result_records set is_voided = true, corrected_by = $2, corrected_at = now(), updated_at = now()
      where id = $1`,
    [input.recordId, adminUserId],
  );
  await db.query(
    `insert into result_corrections (result_record_id, corrected_by, field, old_value, new_value, reason)
     values ($1, $2, 'is_voided', 'false', 'true', $3)`,
    [input.recordId, adminUserId, reason],
  );
  await db.query(
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
     values ($1, 'results.record_voided', null, 'result_record', $2, $3::jsonb, now())`,
    [adminUserId, input.recordId, JSON.stringify({ reason })],
  );
  const pairId = row.page_pair_id;
  if (typeof pairId === "string" && pairId) {
    await recomputePairForUpload(db, pairId);
  }
  return { recordId: input.recordId, isVoided: true as const };
}

/**
 * Publish (partial + delta, owner directive 2026-12-12): only
 * `matched`, unpublished records flip to `is_published`. Every
 * non-matched record is non-blocking pending — it stays unpublished
 * and invisible (`unknown_student` auto-links on activation; the
 * rest wait for Admin correction / re-match). Publishing an
 * already-published upload again is a DELTA publish releasing
 * whatever has matched since; `ALREADY_PUBLISHED` is reported only
 * when nothing is ready. Blockers are exactly: reading still
 * processing/failed, no derived session/semester, zero ready
 * records, the page-pair gate, and the D7 same-identity guard. A
 * new `result_publications` row becomes current for the
 * session+semester. Previous semesters are untouched.
 *
 * NO SUPERSESSION ON PUBLISH (D1 + D7, Owner Decision Resolution
 * 2026-12-11): publishing a new attempt never demotes an older
 * attempt — Regular, Retake and Improvement attempts coexist and the
 * Student Profile shows ALL attempts separately. A record whose
 * identity matches an already-published record is refused by the D7
 * guard (it can only be replaced through the replacement-approval
 * flow, `approveReplacementImpl`). The old pair-based supersession
 * was removed with D1/D7: it demoted a Regular attempt 1 when a
 * Retake attempt 2 was published, hiding the first attempt.
 *
 * D5: publishing may be the session's second milestone — if a
 * Routine has also been published for the session, it becomes
 * `active` in this same transaction (`maybeActivateSession`).
 *
 * TRANSACTIONALITY (owner decision 2026-12-10, §3.2): the whole write
 * set — publication insert, current flip, new records' publish flags,
 * upload status, session activation, audit rows — runs in ONE
 * transaction (same shape as `publishRoutineImpl`: upload row
 * `FOR UPDATE` + in-transaction status re-check + validation reads
 * on the transaction). A failure anywhere rolls every write back: no
 * partial publication, and a concurrent second publish blocks on the
 * lock, then either delta-publishes newly matched records or
 * reports `ALREADY_PUBLISHED` when nothing is ready. Notifications
 * still run AFTER the transaction commits, best-effort (the
 * notification dedup key is the upload, so a delta publish notifies
 * newly matched students without re-notifying earlier ones).
 *
 * CGPA staleness on replacement lives in `approveReplacementImpl`
 * (D7): a replacement approval marks the affected student's
 * finalized CGPA stale in the same transaction.
 */
export async function publishResultsImpl(
  adminUserId: string,
  uploadId: string,
  deps: ResultAdminDeps = {},
): Promise<{ published: number; accounting: ResultPublishAccounting }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const runTx = deps.tx ?? withTransaction;
  const result = await runTx(async (txDb) => {
    // Serialize concurrent publishes of the same upload and make the
    // status check see the committed state. A missing upload is a
    // 404 here, before any validation read. An already-published
    // upload is NOT refused here: it may delta-publish newly
    // matched records (checked below, once readiness is known).
    const locked = await txDb.query(
      `select status from result_uploads where id = $1 for update`,
      [uploadId],
    );
    if (!locked[0]) throw new Error("NOT_FOUND: result upload not found.");
    const alreadyPublished = String(locked[0].status) === "published";
    // Validation reads run on the same transaction, so the guard and
    // the writes see one consistent snapshot (a correction landing
    // mid-publish cannot slip between the check and the flip).
    const preview = await getResultUploadImpl(adminUserId, uploadId, { db: txDb });
    const { upload, records, validation } = preview;
    // Part 3: validation / D7 / status refusals are RETURNED, not
    // thrown — a throw would roll the transaction back and take the
    // `results.publish_blocked` audit row with it (same pattern as
    // the pair gate below). The caller writes the audit row on the
    // outer connection and then throws PUBLISH_BLOCKED with the
    // complete accounting.
    const blocked = (extraReasons: string[]): { blocked: true; accounting: ResultPublishAccounting } => ({
      blocked: true as const,
      accounting: buildResultPublishAccounting(
        records.map((r) => ({
          matchStatus: r.matchStatus,
          isPublished: r.isPublished,
          isVoided: r.isVoided,
        })),
        {
          pairBlockers: preview.accounting.pairBlockers,
          missingCourseCells: preview.accounting.missingCourseCells,
          extraBlockedReasons: extraReasons,
        },
      ),
    });
    // Part 3: never publish from an upload whose reading has not
    // finished. Extraction stores one page at a time; a publish
    // during `processing` could publish the pages read so far, and
    // a publish after `failed` could publish the surviving pages of
    // a crashed run as if the sheet were complete. (An `uploaded`
    // upload has no records in production — extraction is the only
    // writer of records — so it is refused by the publishable check
    // below, not here.)
    if (String(upload.status) === "processing") {
      return blocked(["Reading is still in progress — wait for it to finish before publishing."]);
    }
    if (String(upload.status) === "failed") {
      return blocked(["Reading this file failed, so the stored records may be incomplete. Resume reading and wait for it to finish before publishing."]);
    }
    if (!upload.academicSessionId || !upload.semesterId) {
      return blocked(["No academic session and semester were derived from this result PDF — the reading must determine them from the PDF header before publishing results."]);
    }
    if (!validation.publishable) {
      // Delta rule: an already-published upload with nothing ready
      // is ALREADY_PUBLISHED (a plain re-click), not a blocked
      // publish. With ready records it proceeds below. A pair-gate
      // block on a published upload with ready records still
      // reports as blocked, with the accounting.
      if (alreadyPublished && preview.accounting.ready === 0) {
        throw new Error(
          "ALREADY_PUBLISHED: this upload is already published and no newly matched records are ready to release.",
        );
      }
      return blocked([]);
    }
    // D7 guard: a record in this upload must never silently replace
    // an already-published record with the SAME identity (student,
    // course, semester, session, attempt type, attempt number). The
    // matcher normally flags such records `duplicate`, but a
    // correction or a race can still present one as `matched` — so
    // the guard re-checks in this transaction and refuses, pointing
    // the Admin at the replacement-approval flow. The old published
    // result stays live until a replacement is approved.
    const collisions = await txDb.query(
      `select nw.id as id from result_records nw
        join result_records old
          on old.student_user_id = nw.student_user_id
         and old.course_id = nw.course_id
         and old.semester_id is not distinct from nw.semester_id
         and old.academic_session_id is not distinct from nw.academic_session_id
         and old.status = nw.status
         and old.attempt_no = nw.attempt_no
       where nw.result_upload_id = $1 and not nw.is_voided
         and nw.match_status = 'matched' and not nw.is_published
         and old.is_published and old.result_upload_id <> $1
       limit 1`,
      [uploadId],
    );
    if (collisions.length > 0) {
      return blocked([
        "This upload contains a record for an attempt that is already published — a published result can only be replaced through the replacement-approval flow (request a replacement for the published record and wait for Super Admin approval).",
      ]);
    }
    // CB-2 / 0031 pair gate (in-transaction): duplicate keys /
    // unknown course codes / a roll split
    // across two pairs / a truncated pair without an override all
    // block; a misaligned pair needs a per-pair audited override.
    // Pre-0031 uploads have no pair rows and pass trivially.
    // NOTE: a refusal is RETURNED, not thrown, from this
    // transaction — a throw would roll the transaction back and
    // take the `results.publish_refused` audit row with it. The
    // caller writes the audit row on the outer connection and
    // then throws PUBLISH_BLOCKED.
    const { blockers } = await checkPairPublishGate(txDb, uploadId);
    if (blockers.length > 0) {
      return { blocked: true as const, blockers };
    }
    // D1 + D7: publishing NEVER supersedes another record. A new
    // attempt (different type or number) coexists with the old
    // attempts — the Student Profile shows ALL attempts separately —
    // and a same-identity record is refused by the D7 guard above,
    // so the only way an old published result is replaced is the
    // replacement-approval flow (`approveReplacementImpl`), which
    // supersedes it in its own transaction with an audit row. The
    // old pair-based supersession was removed with the D1/D7
    // approval (2026-12-11): it demoted a Regular attempt 1 when a
    // Retake attempt 2 was published, hiding the first attempt.
    // Insert the new publication as NOT current first, then flip
    // current in ONE statement (same reason as publishRoutineImpl:
    // the old clear-then-insert left a window with no current
    // publication, and a failed insert — e.g. a concurrent publish —
    // could strand the session+semester with none at all).
    const inserted = await txDb.query(
      `insert into result_publications (academic_session_id, semester_id, result_upload_id, published_by, is_current)
       values ($1, $2, $3, $4, false) returning id`,
      [upload.academicSessionId, upload.semesterId, uploadId, adminUserId],
    );
    const newPublicationId = String(inserted[0].id);
    await txDb.query(
      `update result_publications set is_current = (id = $3)
        where academic_session_id = $1 and semester_id is not distinct from $2`,
      [upload.academicSessionId, upload.semesterId, newPublicationId],
    );
    // Partial/delta flip: ONLY matched, not-yet-published records
    // publish. Pending records (unknown student, ambiguous,
    // inconsistent, duplicate, …) and voided records stay
    // unpublished and invisible.
    const flipped = await txDb.query(
      `update result_records set is_published = true, published_at = now(), updated_at = now()
        where result_upload_id = $1 and not is_voided
          and match_status = 'matched' and not is_published
        returning id`,
      [uploadId],
    );
    const publishedNow = flipped.length;
    await txDb.query(
      `update result_uploads set status = 'published', published_at = now(), published_by = $2, updated_at = now() where id = $1`,
      [uploadId, adminUserId],
    );
    // D5: this publication may be the second milestone for the
    // session — if a Routine has also been published for it, the
    // session becomes `active` in this same transaction. A
    // replacement never changes session status, and a publication
    // never deactivates anything.
    const activation = await maybeActivateSession(txDb, upload.academicSessionId);
    // The success accounting is the preview accounting with every
    // ready record moved to published — pending and voided records
    // stay in their buckets, and the total still adds up.
    const accounting = markResultsPublished(preview.accounting);
    await txDb.query(
      `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       values ($1, 'results.published', null, 'result_upload', $2, $3::jsonb, now())`,
      [
        adminUserId,
        uploadId,
        JSON.stringify({
          records: publishedNow,
          delta: alreadyPublished,
          sessionId: upload.academicSessionId,
          semesterId: upload.semesterId,
          sessionActivated: activation.activated,
          accounting,
        }),
      ],
    );
    // CGPA staleness (2026-12-10 §3.2, kept under D1/D7): this
    // publication adds published records for students whose CGPA
    // was already finalized in this session+semester — the old
    // finalized numbers must not silently remain authoritative.
    // Mark those rows stale in this same transaction;
    // re-finalization is an explicit admin act afterwards. A new
    // attempt does not demote the old one (D1), but it does change
    // the numbers the CGPA is computed from.
    const publishedStudentIds = [
      ...new Set(
        records
          .filter(
            (r) =>
              !r.isVoided &&
              !r.isPublished &&
              r.matchStatus === "matched" &&
              r.studentUserId,
          )
          .map((r) => r.studentUserId as string),
      ),
    ];
    let staleCgpa = 0;
    if (publishedStudentIds.length > 0) {
      const staleRows = await txDb.query(
        `update cgpa_records set is_finalized = false, updated_at = now()
          where is_finalized
            and academic_session_id = $1
            and semester_id is not distinct from $2
            and student_user_id = any($3)
          returning student_user_id`,
        [upload.academicSessionId, upload.semesterId, publishedStudentIds],
      );
      staleCgpa = staleRows.length;
      if (staleCgpa > 0) {
        await txDb.query(
          `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
           values ($1, 'cgpa.stale_after_correction', null, 'academic_session', $2, $3::jsonb, now())`,
          [
            adminUserId,
            upload.academicSessionId,
            JSON.stringify({
              semesterId: upload.semesterId,
              uploadId,
              students: staleRows.map((r) => String(r.student_user_id)),
            }),
          ],
        );
      }
    }
    return {
      published: publishedNow,
      supersededPairs: [] as { studentUserId: string; courseId: string }[],
      supersededCount: 0,
      staleCgpaCount: staleCgpa,
      sessionId: upload.academicSessionId,
      semesterId: upload.semesterId,
      sessionActivated: activation.activated,
      accounting,
    };
  });
  // CB-2 refusal (see the NOTE at the pair gate): the gate returned
  // `blocked` instead of throwing so this audit row survives. Write
  // it on the outer connection, then refuse.
  if ("blocked" in result && result.blocked && "blockers" in result) {
    await db
      .query(
        `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
         values ($1, 'results.publish_refused', null, 'result_upload', $2, $3::jsonb, now())`,
        [
          adminUserId,
          uploadId,
          JSON.stringify({ blockers: result.blockers.map((b) => b.reason) }),
        ],
      )
      .catch(() => undefined);
    throw new Error(
      `PUBLISH_BLOCKED: page pairing blocks publication — ${result.blockers.map((b) => b.reason).join("; ")}`,
    );
  }
  // Part 3 refusal (validation / D7 / status): audited the same way,
  // with the complete accounting — what is blocking it, and where
  // the Admin acts on each bucket.
  if ("blocked" in result && result.blocked) {
    await db
      .query(
        `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
         values ($1, 'results.publish_blocked', null, 'result_upload', $2, $3::jsonb, now())`,
        [
          adminUserId,
          uploadId,
          JSON.stringify({ accounting: result.accounting }),
        ],
      )
      .catch(() => undefined);
    throw new Error(`PUBLISH_BLOCKED: ${resultsBlockedSummary(result.accounting)}`);
  }
  // Notifications AFTER the publish committed (publication + records
  // + audit rows above). Best effort only: a dispatcher failure is
  // audited as `notification.failed` and swallowed — it can never
  // roll back or report this publish as failed. Publish sends the
  // initial-publication notification (Q-004) to everyone on the
  // upload. The corrected-result notification now fires from the
  // replacement-approval flow (`approveReplacementImpl`, D7) — a
  // publish never supersedes anything, so there is no corrected
  // set to notify here.
  const notify = deps.notifyPublished ?? notifyResultsPublished;
  await runNotificationBestEffort(
    db,
    () =>
      notify(db, {
        uploadId,
        published: result.published,
        sessionId: result.sessionId,
        semesterId: result.semesterId,
        excludeUserIds: [],
      }),
    {
      actorUserId: adminUserId,
      targetType: "result_upload",
      targetId: uploadId,
      detail: `result_published ${result.published} records`,
    },
  );
  return { published: result.published, accounting: result.accounting };
}

/**
 * Finalise CGPA for one session+semester from the PUBLISHED records
 * on the owner-directed standard 4.00 scale (2026-12-12; a
 * configured policy wins, a malformed one fails closed). Effective
 * result per course = latest attempt (retake/supplementary updates
 * it, history preserved); F credit stays in the attempted
 * denominator at 0 points and does not count as completed.
 * Records whose course credit is not set yet are excluded and
 * counted (`skippedNoCredit`); the Admin sets the credit in
 * Academic management and re-finalises. (Auto-seeded courses carry
 * the owner credit rule — lab 1.5, theory 3 — so this now only
 * bites when a credit was deliberately cleared.)
 */
export async function finalizeCgpaImpl(
  adminUserId: string,
  input: { academicSessionId: string; semesterId: string },
  deps: ResultAdminDeps = {},
): Promise<{ students: number; finalized: number; skippedNoCredit: number }> {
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
      `CGPA_BLOCKED: the configured grading policy is malformed — ${policies.missing.join(", ")}. Fix it in Academic management before finalising.`,
    );
  }
  const rows = await db.query(
    `select rr.student_user_id, rr.course_id, c.credit, rr.letter_grade, rr.grade_point,
            rr.attempt_no, rr.status, rr.published_at, rr.created_at
     from result_records rr
     left join courses c on c.id = rr.course_id
     where rr.academic_session_id = $1 and rr.semester_id is not distinct from $2
       and rr.is_published and not rr.is_voided
       and rr.student_user_id is not null and rr.course_id is not null
     order by rr.published_at nulls first, rr.created_at`,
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
  let skippedNoCredit = 0;
  for (const [studentUserId, list] of byStudent) {
    // Known-credit records only; sequence = publication order so a
    // Retake attempt 1 correctly supersedes a Regular attempt 1 as
    // the effective result (attempt numbers alone cannot order
    // different attempt types).
    const known = list.filter((r) => (toNum(r.credit) ?? 0) > 0);
    skippedNoCredit += list.length - known.length;
    if (known.length === 0) continue;
    const result = computeCgpa(
      known.map((r, i) => ({
        studentUserId,
        courseId: String(r.course_id),
        credit: toNum(r.credit) ?? 0,
        letterGrade: (r.letter_grade as string | null) ?? null,
        gradePoint: toNum(r.grade_point),
        attemptNo: toNum(r.attempt_no) ?? 1,
        sequence: i,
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
      JSON.stringify({
        semesterId: input.semesterId,
        students: finalized,
        skippedNoCredit,
        usingStandardDefaults: policies.usingStandardDefaults,
      }),
    ],
  );
  return { students: byStudent.size, finalized, skippedNoCredit };
}

// ---------------------------------------------------------------------------
// D7: same-attempt replacement approval (Owner Decision Resolution
// 2026-12-11). A published result can only be replaced through this
// flow: the Admin requests a replacement (proposed new values), a
// Super Admin approves or rejects it, and the published result stays
// live and unchanged until approval. Publishing never supersedes
// anything (see publishResultsImpl).
// ---------------------------------------------------------------------------

export interface ReplacementRequestRow {
  id: string;
  resultRecordId: string;
  sourceRecordId: string | null;
  proposedLetterGrade: string | null;
  proposedGradePoint: number | null;
  requestedBy: string;
  requestReason: string | null;
  status: string;
  decisionReason: string | null;
  decidedBy: string | null;
  requestedAt: string | null;
  decidedAt: string | null;
  /** The published record being replaced (for the Admin list). */
  studentIdRaw: string | null;
  courseCodeRaw: string | null;
  currentLetterGrade: string | null;
  currentGradePoint: number | null;
  attemptNo: number | null;
  attemptType: string | null;
}

export async function listReplacementRequestsImpl(
  adminUserId: string,
  deps: ResultAdminDeps = {},
): Promise<{ requests: ReplacementRequestRow[] }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const rows = await db.query(
    `select rpl.id, rpl.result_record_id, rpl.source_record_id,
            rpl.proposed_letter_grade, rpl.proposed_grade_point,
            rpl.requested_by, rpl.request_reason, rpl.status,
            rpl.decision_reason, rpl.decided_by, rpl.requested_at, rpl.decided_at,
            rr.student_id_raw, rr.course_code_raw, rr.letter_grade, rr.grade_point,
            rr.attempt_no, rr.status as attempt_type
       from result_replacements rpl
       join result_records rr on rr.id = rpl.result_record_id
      order by (rpl.status = 'pending') desc, rpl.requested_at desc
      limit 100`,
    [],
  );
  return {
    requests: rows.map((r) => ({
      id: String(r.id),
      resultRecordId: String(r.result_record_id),
      sourceRecordId: (r.source_record_id as string | null) ?? null,
      proposedLetterGrade: (r.proposed_letter_grade as string | null) ?? null,
      proposedGradePoint: toNum(r.proposed_grade_point),
      requestedBy: String(r.requested_by),
      requestReason: (r.request_reason as string | null) ?? null,
      status: String(r.status),
      decisionReason: (r.decision_reason as string | null) ?? null,
      decidedBy: (r.decided_by as string | null) ?? null,
      requestedAt: toIso(r.requested_at),
      decidedAt: toIso(r.decided_at),
      studentIdRaw: (r.student_id_raw as string | null) ?? null,
      courseCodeRaw: (r.course_code_raw as string | null) ?? null,
      currentLetterGrade: (r.letter_grade as string | null) ?? null,
      currentGradePoint: toNum(r.grade_point),
      attemptNo: toNum(r.attempt_no),
      attemptType: (r.attempt_type as string | null) ?? null,
    })),
  };
}

/**
 * Request a replacement for a published result.
 *
 * Two entry points: (a) from a parked `duplicate` record — the
 * published record it collides with is found by identity (same
 * student, course, semester, session, attempt type, attempt 1; the
 * matcher only ever collides with attempt 1) and the proposed
 * values default to the duplicate's grades; (b) with an explicit
 * published `resultRecordId` and explicit proposed values (a Direct
 * Edit of a published record, gated by approval). The proposed
 * values must differ from the published ones. The request reason
 * is required. At most one PENDING request per published record
 * (partial unique index) — a second request is a clean conflict.
 */
export async function requestReplacementImpl(
  adminUserId: string,
  input: {
    resultRecordId?: string;
    sourceRecordId?: string;
    proposedLetterGrade?: string | null;
    proposedGradePoint?: number | null;
    reason: string;
  },
  deps: ResultAdminDeps = {},
): Promise<{ requestId: string }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const reason = (input.reason ?? "").trim();
  if (!reason) {
    throw new Error("REASON_REQUIRED: a reason is required to request a replacement.");
  }
  let published: Record<string, unknown> | null = null;
  let source: Record<string, unknown> | null = null;
  let proposedLetterGrade = input.proposedLetterGrade?.trim() || null;
  let proposedGradePoint =
    input.proposedGradePoint === null || input.proposedGradePoint === undefined
      ? null
      : Number(input.proposedGradePoint);
  if (input.sourceRecordId) {
    const sRows = await db.query(
      `select * from result_records where id = $1 limit 1`,
      [input.sourceRecordId],
    );
    source = sRows[0] ?? null;
    if (!source) throw new Error("NOT_FOUND: source record not found.");
    if (source.is_published === true) {
      throw new Error("INVALID_STATUS: the source record is already published — it is not a replacement candidate.");
    }
    if (source.is_voided === true) {
      throw new Error("INVALID_STATUS: the source record is voided.");
    }
    const pRows = await db.query(
      `select * from result_records
        where student_user_id = $1 and course_id = $2
          and semester_id is not distinct from $3
          and academic_session_id is not distinct from $4
          and status = $5 and attempt_no = 1 and is_published
        limit 1`,
      [
        source.student_user_id,
        source.course_id,
        source.semester_id,
        source.academic_session_id,
        source.status,
      ],
    );
    published = pRows[0] ?? null;
    if (!published) {
      throw new Error(
        "NOT_FOUND: no published record exists for this attempt — there is nothing to replace (confirm it as a retake instead).",
      );
    }
    if (proposedLetterGrade === null && proposedGradePoint === null) {
      proposedLetterGrade = (source.letter_grade as string | null) ?? null;
      proposedGradePoint = toNum(source.grade_point);
    }
  } else if (input.resultRecordId) {
    const pRows = await db.query(
      `select * from result_records where id = $1 limit 1`,
      [input.resultRecordId],
    );
    published = pRows[0] ?? null;
    if (!published) throw new Error("NOT_FOUND: result record not found.");
    if (published.is_published !== true) {
      throw new Error("INVALID_STATUS: only a published record can be replaced — this record is not published.");
    }
  } else {
    throw new Error("INVALID_INPUT: a source record or a published record is required.");
  }
  if (proposedLetterGrade === null && proposedGradePoint === null) {
    throw new Error("INVALID_INPUT: a proposed letter grade or grade point is required.");
  }
  const oldGrade = (published.letter_grade as string | null) ?? null;
  const oldPoint = toNum(published.grade_point);
  const newGrade = proposedLetterGrade ?? oldGrade;
  const newPoint = proposedGradePoint ?? oldPoint;
  if (newGrade === oldGrade && newPoint === oldPoint) {
    throw new Error("INVALID_INPUT: the proposed values are identical to the published result — nothing to replace.");
  }
  if (newGrade !== null && newPoint !== null) {
    const pair = validateGradePair(newGrade, newPoint);
    if (!pair.ok) {
      throw new Error(`INVALID_INPUT: ${pair.reason ?? "letter grade and grade point do not agree"}.`);
    }
  }
  const id = randomUUID();
  try {
    await db.query(
      `insert into result_replacements
         (id, result_record_id, source_record_id, proposed_letter_grade, proposed_grade_point, requested_by, request_reason)
       values ($1, $2, $3, $4, $5, $6, $7)`,
      [
        id,
        String(published.id),
        source ? String(source.id) : null,
        newGrade,
        newPoint,
        adminUserId,
        reason,
      ],
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    if (/result_replacements_one_pending_per_record/.test(message)) {
      throw new Error("CONFLICT: a replacement is already pending for this published record — decide it first.");
    }
    throw err;
  }
  await db.query(
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
     values ($1, 'results.replacement_requested', null, 'result_record', $2, $3::jsonb, now())`,
    [
      adminUserId,
      String(published.id),
      JSON.stringify({
        requestId: id,
        reason,
        proposedLetterGrade: newGrade,
        proposedGradePoint: newPoint,
      }),
    ],
  );
  return { requestId: id };
}

/**
 * Approve a replacement request (Super Admin only — publishing is
 * Super Admin-only, and replacement approval is a publishing act).
 *
 * In ONE transaction: the published record's grades are updated in
 * place (old values kept in `result_corrections` + `audit_logs`;
 * the identity never changes and `published_at` is preserved), the
 * parked duplicate that supplied the values is voided (kept for
 * audit) so it no longer blocks its upload, the request is marked
 * approved, and the student's finalized CGPA (if any) is marked
 * stale. The corrected-result notification runs AFTER the commit,
 * best-effort. A second approval, or approval of a decided request,
 * is refused.
 */
export async function approveReplacementImpl(
  adminUserId: string,
  input: { requestId: string; reason: string },
  deps: ResultAdminDeps = {},
): Promise<{ requestId: string; recordId: string }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const reason = (input.reason ?? "").trim();
  if (!reason) {
    throw new Error("REASON_REQUIRED: a reason is required to approve a replacement.");
  }
  const runTx = deps.tx ?? withTransaction;
  const result = await runTx(async (txDb) => {
    const reqRows = await txDb.query(
      `select * from result_replacements where id = $1 for update`,
      [input.requestId],
    );
    const req = reqRows[0];
    if (!req) throw new Error("NOT_FOUND: replacement request not found.");
    if (String(req.status) !== "pending") {
      throw new Error(`INVALID_STATUS: this replacement request is already ${String(req.status)}.`);
    }
    const recRows = await txDb.query(
      `select * from result_records where id = $1 for update`,
      [req.result_record_id],
    );
    const rec = recRows[0];
    if (!rec) throw new Error("NOT_FOUND: the published record no longer exists.");
    if (rec.is_published !== true) {
      throw new Error("INVALID_STATUS: the record is no longer published — it cannot be replaced.");
    }
    const oldGrade = (rec.letter_grade as string | null) ?? null;
    const oldPoint = toNum(rec.grade_point);
    const newGrade = (req.proposed_letter_grade as string | null) ?? oldGrade;
    const newPoint = toNum(req.proposed_grade_point) ?? oldPoint;
    const changes: { field: string; oldValue: string | null; newValue: string | null }[] = [];
    if (String(oldGrade ?? "") !== String(newGrade ?? "")) {
      changes.push({ field: "letter_grade", oldValue: oldGrade, newValue: newGrade });
    }
    if (String(oldPoint ?? "") !== String(newPoint ?? "")) {
      changes.push({
        field: "grade_point",
        oldValue: oldPoint === null ? null : String(oldPoint),
        newValue: newPoint === null ? null : String(newPoint),
      });
    }
    for (const c of changes) {
      await txDb.query(
        `insert into result_corrections (result_record_id, corrected_by, field, old_value, new_value, reason)
         values ($1, $2, $3, $4, $5, $6)`,
        [rec.id, adminUserId, c.field, c.oldValue, c.newValue, reason],
      );
    }
    await txDb.query(
      `update result_records set letter_grade = $2, grade_point = $3, corrected_by = $4, corrected_at = now(), updated_at = now()
        where id = $1`,
      [rec.id, newGrade, newPoint, adminUserId],
    );
    if (req.source_record_id) {
      const srcRows = await txDb.query(
        `select id, is_published, is_voided, page_pair_id from result_records where id = $1 for update`,
        [req.source_record_id],
      );
      const src = srcRows[0];
      if (src && src.is_published !== true && src.is_voided !== true) {
        await txDb.query(
          `update result_records set is_voided = true, corrected_by = $2, corrected_at = now(), updated_at = now()
            where id = $1`,
          [src.id, adminUserId],
        );
        await txDb.query(
          `insert into result_corrections (result_record_id, corrected_by, field, old_value, new_value, reason)
           values ($1, $2, 'is_voided', 'false', 'true', $3)`,
          [src.id, adminUserId, `consumed by approved replacement ${String(req.id)}`],
        );
        const pairId = (src as Record<string, unknown>).page_pair_id;
        if (typeof pairId === "string" && pairId) {
          await recomputePairForUpload(txDb, pairId);
        }
      }
    }
    await txDb.query(
      `update result_replacements set status = 'approved', decided_by = $2, decided_at = now(), decision_reason = $3, updated_at = now()
        where id = $1`,
      [req.id, adminUserId, reason],
    );
    await txDb.query(
      `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       values ($1, 'results.replacement_approved', null, 'result_record', $2, $3::jsonb, now())`,
      [
        adminUserId,
        String(rec.id),
        JSON.stringify({
          requestId: String(req.id),
          oldLetterGrade: oldGrade,
          newLetterGrade: newGrade,
          oldGradePoint: oldPoint,
          newGradePoint: newPoint,
          reason,
        }),
      ],
    );
    // CGPA staleness: the student's finalized CGPA (if any) was
    // computed on the old grade — it must not silently remain
    // authoritative. Mark it stale in this same transaction;
    // re-finalization is an explicit admin act afterwards.
    const staleRows = await txDb.query(
      `update cgpa_records set is_finalized = false, updated_at = now()
        where is_finalized
          and academic_session_id = $1
          and semester_id is not distinct from $2
          and student_user_id = $3
        returning student_user_id`,
      [rec.academic_session_id, rec.semester_id, rec.student_user_id],
    );
    if (staleRows.length > 0) {
      await txDb.query(
        `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
         values ($1, 'cgpa.stale_after_correction', null, 'academic_session', $2, $3::jsonb, now())`,
        [
          adminUserId,
          String(rec.academic_session_id),
          JSON.stringify({
            semesterId: rec.semester_id,
            requestId: String(req.id),
            students: staleRows.map((r) => String(r.student_user_id)),
          }),
        ],
      );
    }
    return {
      requestId: String(req.id),
      recordId: String(rec.id),
      studentUserId: String(rec.student_user_id),
      courseId: String(rec.course_id),
      sessionId: String(rec.academic_session_id),
      semesterId: (rec.semester_id as string | null) ?? null,
      uploadId: String(rec.result_upload_id),
    };
  });
  // Corrected-result notification AFTER the approval committed
  // (Q-004). Best effort only — a failure is audited and never
  // rolls the approval back. The entity is per-approval
  // (`<uploadId>#replacement:<requestId>`): the corrected records
  // belong to the ORIGINAL upload, whose initial publication
  // notification already occupies the (type, entity, user) dedup
  // key — reusing the upload id would silently swallow this notice
  // as a replay (see `ResultsCorrectedInput.entityId`).
  const notifyCorrected = deps.notifyCorrected ?? notifyResultsCorrected;
  await runNotificationBestEffort(
    db,
    () =>
      notifyCorrected(db, {
        uploadId: result.uploadId,
        supersededPairs: [{ studentUserId: result.studentUserId, courseId: result.courseId }],
        sessionId: result.sessionId,
        semesterId: result.semesterId,
        entityId: `${result.uploadId}#replacement:${result.requestId}`,
      }),
    {
      actorUserId: adminUserId,
      targetType: "result_record",
      targetId: result.recordId,
      detail: `result_replacement_approved ${result.recordId}`,
    },
  );
  return { requestId: result.requestId, recordId: result.recordId };
}

/**
 * Reject a replacement request (Super Admin only). The published
 * result is untouched, and the source record is untouched — the
 * Admin may correct the proposal and request again. The rejection
 * is recorded with its reason and retained for audit.
 */
export async function rejectReplacementImpl(
  adminUserId: string,
  input: { requestId: string; reason: string },
  deps: ResultAdminDeps = {},
): Promise<{ requestId: string }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const reason = (input.reason ?? "").trim();
  if (!reason) {
    throw new Error("REASON_REQUIRED: a reason is required to reject a replacement.");
  }
  const rows = await db.query(
    `select * from result_replacements where id = $1 for update`,
    [input.requestId],
  );
  const req = rows[0];
  if (!req) throw new Error("NOT_FOUND: replacement request not found.");
  if (String(req.status) !== "pending") {
    throw new Error(`INVALID_STATUS: this replacement request is already ${String(req.status)}.`);
  }
  await db.query(
    `update result_replacements set status = 'rejected', decided_by = $2, decided_at = now(), decision_reason = $3, updated_at = now()
      where id = $1`,
    [req.id, adminUserId, reason],
  );
  await db.query(
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
     values ($1, 'results.replacement_rejected', null, 'result_record', $2, $3::jsonb, now())`,
    [
      adminUserId,
      String(req.result_record_id),
      JSON.stringify({ requestId: String(req.id), reason }),
    ],
  );
  return { requestId: String(req.id) };
}

// ---------------------------------------------------------------------------
// D4: skipped-record recovery (Owner Decision Resolution 2026-12-11).
// Unknown-course records are retained in `result_records` with
// match_status 'invalid_course' — never discarded. Once the course
// is created or linked, re-matching updates the same row in place.
// ---------------------------------------------------------------------------

export interface SkippedResultRecordRow {
  id: string;
  uploadId: string;
  uploadFilename: string;
  studentIdRaw: string;
  courseCodeRaw: string | null;
  courseTitleRaw: string | null;
  letterGrade: string | null;
  gradePoint: number | null;
  matchNotes: string | null;
  page: number | null;
}

/**
 * The Skipped Records list: every retained `invalid_course` record,
 * with its original extracted data, the skip reason, and the source
 * PDF reference. Admin-only. Filter by upload, or across all
 * uploads when no upload is given.
 */
export async function listSkippedResultRecordsImpl(
  adminUserId: string,
  input: { uploadId?: string | null } = {},
  deps: ResultAdminDeps = {},
): Promise<{ records: SkippedResultRecordRow[] }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const rows = await db.query(
    `select rr.id, rr.result_upload_id, ru.original_filename,
            rr.student_id_raw, rr.course_code_raw, rr.course_title_raw,
            rr.letter_grade, rr.grade_point, rr.match_notes, rr.source_page
       from result_records rr
       join result_uploads ru on ru.id = rr.result_upload_id
      where rr.match_status = 'invalid_course'
        and not rr.is_voided
        and ($1::text is null or rr.result_upload_id = $1)
      order by ru.created_at desc, rr.student_id_raw, rr.course_code_raw`,
    [input.uploadId ?? null],
  );
  return {
    records: rows.map((r) => ({
      id: String(r.id),
      uploadId: String(r.result_upload_id),
      uploadFilename: String(r.original_filename),
      studentIdRaw: String(r.student_id_raw),
      courseCodeRaw: (r.course_code_raw as string | null) ?? null,
      courseTitleRaw: (r.course_title_raw as string | null) ?? null,
      letterGrade: (r.letter_grade as string | null) ?? null,
      gradePoint: toNum(r.grade_point),
      matchNotes: (r.match_notes as string | null) ?? null,
      page: r.source_page === null || r.source_page === undefined ? null : Number(r.source_page),
    })),
  };
}

/**
 * Re-match one stored record (recovery after the missing course or
 * student was created or linked). Reuses the correction flow, so
 * the row is updated in place — never a duplicate row — and the
 * pair is recomputed when the match changes. Refuses published or
 * voided records (a published record goes through the
 * replacement-approval flow).
 */
export async function rematchResultRecordImpl(
  adminUserId: string,
  input: { recordId: string; reason?: string },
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
    throw new Error("INVALID_STATUS: a published record cannot be re-matched — use the replacement-approval flow.");
  }
  if (row.is_voided === true) {
    throw new Error("INVALID_STATUS: a voided record cannot be re-matched.");
  }
  return correctResultRecordImpl(
    adminUserId,
    {
      recordId: input.recordId,
      studentIdRaw: String(row.student_id_raw),
      courseCodeRaw: String(row.course_code_raw ?? ""),
      reason: input.reason ?? "re-match after the missing course or student was created or linked",
    },
    deps,
  );
}

/**
 * Generalised re-match of one upload's pending records ("Re-match
 * pending", owner directive 2026-12-12): `unknown_student` +
 * `invalid_course` records are fully re-resolved in ONE
 * transaction — courses auto-create from the raw printed
 * code/title, students match by ID against active profiles, grade
 * pairs re-validate — and `inconsistent` records get their
 * resolved ids filled without a status change. This is how an
 * upload extracted before auto-seeding (e.g. the existing
 * 877-record upload) seeds itself without re-upload or re-OCR.
 * Ambiguous / duplicate / wrong-semester / missing-field records
 * are never touched; corrections and voids are preserved; matched
 * records on a published upload stay ready for a delta publish.
 */
export async function rematchPendingRecordsImpl(
  adminUserId: string,
  input: { uploadId: string },
  deps: ResultAdminDeps = {},
): Promise<RematchPendingSummary> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const upload = await loadUpload(db, input.uploadId);
  const status = String(upload.status);
  if (status === "processing" || status === "failed") {
    throw new Error(
      `INVALID_STATUS: pending records can only be re-matched after reading has finished (current: ${status}).`,
    );
  }
  const runTx = deps.tx ?? withTransaction;
  return runTx((txDb) =>
    rematchPendingResultsForUpload(txDb, input.uploadId, adminUserId),
  );
}

/**
 * Back-compatible bulk re-match entry point (D4): now delegates to
 * the generalised pending re-match above, so skipped
 * (`invalid_course`) records recover through the same guarded
 * course auto-create as every other pending record.
 */
export async function rematchSkippedRecordsImpl(
  adminUserId: string,
  input: { uploadId: string },
  deps: ResultAdminDeps = {},
): Promise<{ rematched: number; matched: number; stillSkipped: number }> {
  const summary = await rematchPendingRecordsImpl(adminUserId, input, deps);
  return {
    rematched: summary.considered,
    matched: summary.matched,
    stillSkipped: summary.considered - summary.matched,
  };
}
