/**
 * Routine Admin — upload / extract / correct / resolve / publish
 * (Phase 2 Stage B).
 *
 * Background-job contract (see the Stage B report): extraction runs in a
 * fire-and-forget async job on the long-lived Node server
 * (`startRoutineExtraction` returns immediately with status
 * `processing`); progress and the outcome are persisted on the
 * `routine_uploads` row (`status` + `extraction_summary`), and the Admin
 * UI polls `getRoutineUpload` until the status leaves `processing`.
 * Routine extraction is pure JavaScript (pdfjs-dist, no server binary)
 * and fast, so the job normally completes before the first poll. If the
 * server restarts mid-run the row stays `processing` with a stale `updated_at` — the UI surfaces
 * that and offers Retry, which re-runs the job. Nothing is ever
 * auto-published: `publishRoutine` re-validates from the stored rows
 * and refuses while any error-severity issue remains.
 *
 * PDF bytes arrive as base64 from the Admin upload form (the storage
 * adapter only takes bytes). The PDF is stored in private object storage
 * as the official source and written to a temp file only for the
 * extractor, then removed.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DbPort } from "../registration/register.server.ts";
import { withTransaction } from "../registration/register.server.ts";
import { requireAdmin, type JsonValue } from "../admin/control-center.server.ts";
import {
  extractRoutinePdf,
  type RoutineEntry,
  type RoutineExtraction,
} from "./extract.server.ts";
import {
  createRoutineDbFromPort,
  createSqlRoutineDb,
  liveRoutineMatchCounts,
  matchRoutineEntries,
  type RoutineDb,
  type RoutineMatchSummary,
} from "./match.server.ts";
import { seedRoutineAcademicStructure } from "./seed.server.ts";
import { deriveSession } from "../academic/session-from-pdf.ts";
import { findOrCreateAcademicSession, maybeActivateSession } from "../academic/session.server.ts";
import {
  conflictTypeSummaries,
  routineConflictsOverridden,
  summarizeIssueTypes,
  validateRoutineEntries,
  type RoutineIssueTypeSummary,
} from "./validate.server.ts";
import {
  buildRoutinePublishAccounting,
  markRoutinePublished,
  routineBlockedSummary,
  type RoutinePublishAccounting,
} from "../publish-accounting.ts";
import {
  notifyRoutinePublished,
  runNotificationBestEffort,
  type DispatchResult,
  type RoutinePublishedInput,
} from "../notifications.server.ts";

export type { DbPort };

const MAX_ROUTINE_PDF_BYTES = 20 * 1024 * 1024;

export interface RoutineStorage {
  put(key: string, body: Uint8Array, contentType: string): Promise<unknown>;
  get(key: string): Promise<{ body: Uint8Array; contentType: string }>;
}

export interface RoutineAdminDeps {
  db?: DbPort;
  /**
   * The Admin who started this extraction, for the seeding audit
   * row. `startRoutineExtractionImpl` sets it (the jobs resume path
   * goes through that function too); a direct `runRoutineExtraction`
   * call without it falls back to the upload's `uploaded_by`.
   */
  actorUserId?: string;
  storage?: RoutineStorage;
  extractRoutine?: (pdfPath: string) => Promise<RoutineExtraction>;
  routineDb?: RoutineDb;
  /**
   * Injectable transaction runner for the publish (tests). Defaults
   * to `withTransaction` (real Postgres pool in production, PGLite
   * fallback otherwise). Tests MUST inject a runner over their own
   * PGLite instance — the default would write to the shared preview
   * PGLite instead of the test DB (same rule as
   * `activation-otp.server.ts`).
   */
  tx?: <T>(fn: (db: DbPort) => Promise<T>) => Promise<T>;
  /**
   * Test seam for the post-publish notification step. Defaults to the
   * real dispatcher (`notifyRoutinePublished`). The publish itself
   * never depends on it: `publishRoutineImpl` runs it through
   * `runNotificationBestEffort` AFTER the version + audit rows have
   * committed, so a throwing/stubbed dispatcher cannot fail the
   * publish — the failure is only audited.
   */
  notifyPublished?: (
    db: DbPort,
    input: RoutinePublishedInput,
  ) => Promise<DispatchResult>;
  /**
   * Test seam for the post-publish course-workspace provisioning
   * (2026-12-13). Defaults to the real sync over the same DbPort;
   * best effort after commit, exactly like the notification step —
   * a sync failure is audited and swallowed, never fails the
   * publish, and the lazy sync on a faculty member's courses load
   * heals it.
   */
  syncWorkspaces?: (db: DbPort, actorUserId: string) => Promise<unknown>;
}

/**
 * Provision faculty course workspaces from the now-current routine
 * after a publish/restore commits. Best effort: failure is audited
 * (`faculty.workspaces_sync_failed`) and swallowed.
 */
async function syncWorkspacesBestEffort(
  deps: RoutineAdminDeps,
  db: DbPort,
  adminUserId: string,
): Promise<void> {
  try {
    if (deps.syncWorkspaces) {
      await deps.syncWorkspaces(db, adminUserId);
      return;
    }
    const { syncFacultyWorkspaces } = await import(
      "../faculty/services/workspace-sync.ts"
    );
    await syncFacultyWorkspaces(
      { query: (text, params = []) => db.query(text, params) },
      { actorUserId: adminUserId, auditAlways: true },
    );
  } catch (error) {
    try {
      await db.query(
        `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
         values ($1, 'faculty.workspaces_sync_failed', null, 'routine', null, $2::jsonb, now())`,
        [
          adminUserId,
          JSON.stringify({
            error: error instanceof Error ? error.message : String(error),
          }),
        ],
      );
    } catch {
      // Audit is best effort too; publish/restore already committed.
    }
  }
}

async function resolveDb(deps: RoutineAdminDeps): Promise<DbPort> {
  if (deps.db) return deps.db;
  const { getSql } = await import("../db.ts");
  const sql = await getSql();
  return { query: async (text, params = []) => sql.query(text, params) };
}

async function resolveStorage(deps: RoutineAdminDeps): Promise<RoutineStorage> {
  if (deps.storage) return deps.storage;
  const { getStorage } = await import("../storage.server.ts");
  return getStorage() as unknown as RoutineStorage;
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
  return name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 120) || "routine.pdf";
}

export interface RoutineUploadRow {
  id: string;
  originalFilename: string;
  storageKey: string;
  academicSessionId: string | null;
  status: string;
  summary: Record<string, JsonValue>;
  publishedAt: string | null;
  publishedBy: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export function rowToUpload(r: Record<string, unknown>): RoutineUploadRow {
  return {
    id: String(r.id),
    originalFilename: String(r.original_filename),
    storageKey: String(r.storage_key),
    academicSessionId: (r.academic_session_id as string | null) ?? null,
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

async function loadUpload(
  db: DbPort,
  uploadId: string,
): Promise<Record<string, unknown>> {
  const rows = await db.query(
    `select * from routine_uploads where id = $1 limit 1`,
    [uploadId],
  );
  if (!rows[0]) throw new Error("NOT_FOUND: routine upload not found.");
  return rows[0];
}

export async function createRoutineUploadImpl(
  adminUserId: string,
  input: { filename: string; base64: string },
  deps: RoutineAdminDeps = {},
): Promise<{ uploadId: string }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const filename = sanitizeFilename(input.filename || "routine.pdf");
  if (!/\.pdf$/i.test(filename)) {
    throw new Error("INVALID_FILE: only PDF files can be uploaded as a routine.");
  }
  let body: Buffer;
  try {
    body = Buffer.from(input.base64, "base64");
  } catch {
    throw new Error("INVALID_FILE: the uploaded file could not be decoded.");
  }
  if (body.byteLength === 0 || body.byteLength > MAX_ROUTINE_PDF_BYTES) {
    throw new Error(
      `INVALID_FILE: routine PDF must be between 1 byte and ${MAX_ROUTINE_PDF_BYTES / 1024 / 1024} MiB.`,
    );
  }
  if (body[0] !== 0x25 || body[1] !== 0x50 || body[2] !== 0x44 || body[3] !== 0x46) {
    throw new Error("INVALID_FILE: the uploaded file is not a PDF (missing %PDF header).");
  }
  // No session input (owner ruling 2026-12-11): the academic session
  // is derived from inside the PDF during extraction
  // (find-or-create), so the upload starts with no session.
  const id = randomUUID();
  const storageKey = `routine-uploads/${id}/${filename}`;
  const storage = await resolveStorage(deps);
  await storage.put(storageKey, new Uint8Array(body), "application/pdf");
  await db.query(
    `insert into routine_uploads (id, uploaded_by, original_filename, storage_key, academic_session_id, status)
     values ($1, $2, $3, $4, null, 'uploaded')`,
    [id, adminUserId, filename, storageKey],
  );
  return { uploadId: id };
}

export async function listRoutineUploadsImpl(
  adminUserId: string,
  deps: RoutineAdminDeps = {},
): Promise<{ uploads: RoutineUploadRow[] }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const rows = await db.query(
    `select * from routine_uploads order by created_at desc limit 50`,
  );
  return { uploads: rows.map(rowToUpload) };
}

/**
 * Run the extraction job for one upload (called fire-and-forget by
 * `startRoutineExtractionImpl`; tests call it directly and await it).
 * Idempotent on retry: previously stored entries for the upload are
 * replaced. An extraction failure fails CLOSED: status `failed` with
 * the plain-language reason in the summary — never an empty extraction
 * presented as success.
 */
export async function runRoutineExtraction(
  uploadId: string,
  deps: RoutineAdminDeps = {},
): Promise<{ status: string; total: number }> {
  const db = await resolveDb(deps);
  const upload = await loadUpload(db, uploadId);
  const storageKey = String(upload.storage_key);
  let extraction: RoutineExtraction | null = null;
  await db.query(
    `update routine_uploads set status = 'processing',
       extraction_summary = $2::jsonb, updated_at = now() where id = $1`,
    [uploadId, JSON.stringify({ progress: 0, stage: "extracting" })],
  );
  try {
    const storage = await resolveStorage(deps);
    const { body } = await storage.get(storageKey);
    const dir = await mkdtemp(join(tmpdir(), "routine-admin-"));
    const pdfPath = join(dir, "routine.pdf");
    try {
      await writeFile(pdfPath, body);
      const extract = deps.extractRoutine ?? extractRoutinePdf;
      extraction = await extract(pdfPath);
      // The academic session comes from inside the PDF (owner ruling
      // 2026-12-11) — never a manual selector. A PDF without an
      // unambiguous session fails the extraction here (the catch
      // marks the upload `failed` with the reason); nothing is
      // matched or stored for it. The session row is find-or-created
      // from the parsed term + year, and the upload is linked to it,
      // so publishing uses the derived session.
      const session = deriveSession(extraction.term, extraction.sessionYear);
      const found = await findOrCreateAcademicSession(db, session);
      const sessionId = found.id;
      await db.query(
        `update routine_uploads set academic_session_id = $2, updated_at = now() where id = $1`,
        [uploadId, sessionId],
      );
      // Auto-seed the academic structure the PDF names (owner
      // directive 2026-12-12): department/program/batches/sections/
      // courses/offerings are created if missing, so the matcher
      // below resolves the entries instead of flagging them unknown.
      // Idempotent — "Try reading again" on an existing upload seeds
      // whatever is still missing and re-matches. A seeding failure
      // (one course, or the whole step) must not lose the
      // extraction: the summary records it and the affected entries
      // simply stay unmatched for the Admin to see.
      let seeded: Record<string, unknown>;
      let seededProgramId: string | null = null;
      try {
        const seedSummary = await seedRoutineAcademicStructure(db, {
          uploadId,
          actorUserId: deps.actorUserId ?? ((upload.uploaded_by as string | null) ?? null),
          sessionId,
          entries: extraction.entries,
        });
        seeded = seedSummary as unknown as Record<string, unknown>;
        seededProgramId = seedSummary.programId;
      } catch (seedErr) {
        console.error(
          `[routine] academic seeding failed for upload ${uploadId}:`,
          seedErr instanceof Error ? seedErr.message : String(seedErr),
        );
        seeded = {
          error: seedErr instanceof Error ? seedErr.message : "Academic seeding failed.",
        };
      }
      const routineDb = deps.routineDb ?? createSqlRoutineDb();
      const { entries, summary } = await matchRoutineEntries(
        extraction.entries,
        routineDb,
        sessionId,
        { programId: seededProgramId },
      );
      const report = validateRoutineEntries(entries);
      await db.query(`delete from routine_entries where routine_upload_id = $1`, [
        uploadId,
      ]);
      for (const e of entries) {
        await db.query(
          `insert into routine_entries
             (routine_upload_id, course_offering_id, day_of_week, start_time, end_time,
              room, batch_id, section_id, faculty_profile_id,
              course_code_raw, course_short_form_raw, faculty_short_form_raw, room_raw,
              match_status, match_notes)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
          [
            uploadId,
            e.courseOfferingId,
            e.dayOfWeek,
            e.startTime,
            e.endTime,
            e.room,
            e.batchId,
            e.sectionId,
            e.facultyProfileId,
            null,
            e.courseShortForm,
            e.facultyShortForm,
            e.room,
            e.matchStatus,
            e.matchNotes,
          ],
        );
      }
      await db.query(
        `update routine_uploads set status = 'extracted',
           extraction_summary = $2::jsonb, updated_at = now() where id = $1`,
        [
          uploadId,
          JSON.stringify({
            progress: 100,
            stage: "extracted",
            total: summary.total,
            matched: summary.matched,
            unknownCourse: summary.unknownCourse,
            unknownFaculty: summary.unknownFaculty,
            missingBatchSection: summary.missingBatchSection,
            ambiguous: summary.ambiguous,
            seeded,
            warnings: extraction.warnings,
            validationErrors: report.errors,
            validationWarnings: report.warnings,
            publishable: report.publishable,
            university: extraction.university,
            sessionName: extraction.sessionName,
            days: extraction.days,
            slots: extraction.slots,
          }),
        ],
      );
      return { status: "extracted", total: summary.total };
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Routine extraction failed.";
    await db
      .query(
        `update routine_uploads set status = 'failed',
           extraction_summary = $2::jsonb, updated_at = now() where id = $1`,
        [
          uploadId,
          JSON.stringify({
            progress: 0,
            stage: "failed",
            error: message,
            // The extractor's warnings carry the detail (e.g. which
            // terms/years the header named when the session was
            // ambiguous); keep them on the failed summary so the
            // admin can see why without re-reading the PDF.
            warnings: extraction?.warnings ?? [],
          }),
        ],
      )
      .catch(() => undefined);
    throw err;
  }
}

export async function startRoutineExtractionImpl(
  adminUserId: string,
  uploadId: string,
  deps: RoutineAdminDeps = {},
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
  // Fire-and-forget on the long-lived Node server; the row carries the
  // outcome and the UI polls it. The promise never rejects unobserved.
  void runRoutineExtraction(uploadId, { ...deps, actorUserId: adminUserId }).catch((err: unknown) => {
    console.error(
      `[routine] background extraction failed for upload ${uploadId}:`,
      err instanceof Error ? err.message : String(err),
    );
  });
  return { uploadId, status: "processing" };
}

export interface RoutineEntryRow {
  id: string;
  dayOfWeek: number;
  startTime: string;
  endTime: string;
  room: string | null;
  batchNo: number | null;
  batchLabel: string | null;
  section: string | null;
  courseShortForm: string | null;
  facultyShortForm: string | null;
  courseOfferingId: string | null;
  facultyProfileId: string | null;
  /** Linked routine version (0026, A14) — null until the upload is published. */
  routineVersionId: string | null;
  matchStatus: string;
  matchNotes: string | null;
}

export interface RoutinePreview {
  upload: RoutineUploadRow;
  entries: RoutineEntryRow[];
  validation: ReturnType<typeof validateRoutineEntries>;
  /**
   * Match counts counted LIVE from the stored rows (the same source
   * the validator re-validates from), so the preview header agrees
   * with the error box and the per-entry notes. The stored
   * `extraction_summary` is NOT the source for these numbers: it is
   * written once at extraction time and never updated by corrections
   * or conflict resolutions, so on an upload extracted before a
   * counting fix it still holds the old counts.
   */
  matchSummary: RoutineMatchSummary;
  /**
   * Error issues grouped by type (from the same re-validation), so
   * the UI can show a breakdown that adds up to
   * `validation.errors` — the 8 genuine conflicts in the Autumn
   * 2026 routine used to be invisible (no category, past the
   * first-20 cutoff).
   */
  errorTypes: RoutineIssueTypeSummary[];
  /**
   * The conflict groups (duplicates + room / faculty overlaps) from
   * the same re-validation — warnings since 2026-12-12, shown as
   * badges in the preview header; they never block publishing.
   */
  conflictTypes: RoutineIssueTypeSummary[];
  /**
   * Completeness accounting (Part 3): every stored entry in exactly
   * one bucket — published, ready, waiting for review (by reason),
   * without a class offering, or removed by Admin — with the total.
   * The publish button and the publish summary read this, not the
   * per-problem validation counts: validation problems are counted
   * per problem, so they can never stand in for entries.
   */
  accounting: RoutinePublishAccounting;
  versions: {
    id: string;
    versionNo: number;
    publishedAt: string | null;
    publishedBy: string | null;
    isCurrent: boolean;
  }[];
}

export async function getRoutineUploadImpl(
  adminUserId: string,
  uploadId: string,
  deps: RoutineAdminDeps = {},
): Promise<RoutinePreview> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const upload = rowToUpload(await loadUpload(db, uploadId));
  const rows = await db.query(
    `select re.*, b.batch_no, s.name as section_name
     from routine_entries re
     left join batches b on b.id = re.batch_id
     left join sections s on s.id = re.section_id
     where re.routine_upload_id = $1
     order by re.day_of_week, re.start_time, b.batch_no, s.name`,
    [uploadId],
  );
  const entries: RoutineEntryRow[] = rows.map((r) => ({
    id: String(r.id),
    dayOfWeek: toNum(r.day_of_week) ?? 0,
    startTime: String(r.start_time),
    endTime: String(r.end_time),
    room: (r.room as string | null) ?? null,
    batchNo: toNum(r.batch_no),
    batchLabel:
      r.batch_no == null
        ? null
        : `${r.batch_no} ${(r.section_name as string | null) ?? ""}`.trim(),
    section: (r.section_name as string | null) ?? null,
    courseShortForm: (r.course_short_form_raw as string | null) ?? null,
    facultyShortForm: (r.faculty_short_form_raw as string | null) ?? null,
    courseOfferingId: (r.course_offering_id as string | null) ?? null,
    facultyProfileId: (r.faculty_profile_id as string | null) ?? null,
    routineVersionId: (r.routine_version_id as string | null) ?? null,
    matchStatus: String(r.match_status),
    matchNotes: (r.match_notes as string | null) ?? null,
  }));
  // Re-validate from the stored rows (the source of truth at publish
  // time, after any Admin corrections). Slot index is derived from the
  // distinct start times, since the table stores times, not indexes.
  // Removed entries (0045) are NOT re-validated: a class the Admin
  // removed must not raise conflicts or block publishing — it is
  // counted in the accounting instead, and nowhere else.
  const liveEntries = entries.filter((e) => e.matchStatus !== "removed");
  const slotOrder = [...new Set(liveEntries.map((e) => e.startTime))].sort();
  const validation = validateRoutineEntries(
    liveEntries.map((e) => ({
      // Entries whose batch/section did not resolve get a unique key:
      // they already carry a missing_batch_section error, and sharing
      // an empty key would false-report them as duplicates of each
      // other.
      batchNo: e.batchNo == null ? `unresolved-${e.id}` : String(e.batchNo),
      batchLabel: e.batchLabel ?? "",
      section: e.section ?? `unresolved-${e.id}`,
      studentCount: null,
      dayOfWeek: e.dayOfWeek,
      dayName: (["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday"] as const)[e.dayOfWeek] ?? "Sunday",
      slotIndex: slotOrder.indexOf(e.startTime),
      startTime: e.startTime,
      endTime: e.endTime,
      courseShortForm: e.courseShortForm ?? "",
      room: e.room,
      facultyShortForm: e.facultyShortForm,
      rawCourse: e.courseShortForm ?? "",
      rawRoom: e.room,
      rawFaculty: e.facultyShortForm,
      page: 1,
      matchStatus: e.matchStatus,
      matchNotes: e.matchNotes,
    })),
  );
  const versions: RoutinePreview["versions"] = [];
  if (upload.academicSessionId) {
    const vRows = await db.query(
      `select id, version_no, published_at, published_by, is_current
       from routine_versions where academic_session_id = $1 order by version_no desc`,
      [upload.academicSessionId],
    );
    for (const v of vRows) {
      versions.push({
        id: String(v.id),
        versionNo: toNum(v.version_no) ?? 0,
        publishedAt: toIso(v.published_at),
        publishedBy: (v.published_by as string | null) ?? null,
        isCurrent: v.is_current === true,
      });
    }
  }
  const errorTypes = summarizeIssueTypes(validation.issues);
  // Conflicts are warnings since 2026-12-12, so the header's
  // conflict groups come from the warning breakdown.
  const warningTypes = summarizeIssueTypes(validation.issues, "warning");
  // Completeness accounting over ALL stored rows (live + removed):
  // the invariant total = published + ready + pending + noOffering
  // + removed is checked inside the builder — a row that fits no
  // bucket fails the preview instead of vanishing silently.
  const accounting = buildRoutinePublishAccounting(
    entries.map((e) => ({
      matchStatus: e.matchStatus,
      courseOfferingId: e.courseOfferingId,
      isPublished: e.routineVersionId !== null,
    })),
    { validationErrors: validation.errors },
  );
  return {
    upload,
    entries,
    validation,
    matchSummary: liveRoutineMatchCounts(entries),
    errorTypes,
    conflictTypes: conflictTypeSummaries(warningTypes),
    accounting,
    versions,
  };
}

/**
 * Admin correction of one entry: the raw short forms are re-matched
 * against the academic DB, so a correction can only become `matched`
 * when the course and batch/section really exist. A teacher initial
 * that is not linked yet does not prevent `matched` (2026-12-12).
 * The correction is audited.
 */
export async function correctRoutineEntryImpl(
  adminUserId: string,
  input: {
    entryId: string;
    courseShortForm?: string;
    room?: string | null;
    facultyShortForm?: string | null;
    reason?: string;
  },
  deps: RoutineAdminDeps = {},
): Promise<{ entryId: string; matchStatus: string }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const rows = await db.query(
    `select re.*, ru.academic_session_id, b.batch_no, b.program_id as batch_program_id, s.name as section_name
     from routine_entries re
     join routine_uploads ru on ru.id = re.routine_upload_id
     left join batches b on b.id = re.batch_id
     left join sections s on s.id = re.section_id
     where re.id = $1 limit 1`,
    [input.entryId],
  );
  const row = rows[0];
  if (!row) throw new Error("NOT_FOUND: routine entry not found.");
  if (String(row.match_status) === "removed") {
    throw new Error("INVALID_STATUS: this class was removed while resolving a conflict — removed classes cannot be corrected. Upload the routine again to bring it back.");
  }
  if (String((await loadUpload(db, String(row.routine_upload_id))).status) === "published") {
    throw new Error("INVALID_STATUS: entries of a published upload cannot be corrected — upload a new routine instead.");
  }
  const course = (input.courseShortForm ?? String(row.course_short_form_raw ?? "")).trim();
  const room = input.room !== undefined ? (input.room?.trim() || null) : ((row.room as string | null) ?? null);
  const faculty = (input.facultyShortForm ?? String(row.faculty_short_form_raw ?? "")).trim() || null;
  if (!course) throw new Error("INVALID_INPUT: course short form is required.");
  const entry: RoutineEntry = {
    batchNo: String(row.batch_no ?? ""),
    batchLabel: `${row.batch_no ?? ""} ${(row.section_name as string | null) ?? ""}`.trim(),
    section: (row.section_name as string | null) ?? "",
    studentCount: null,
    dayOfWeek: toNum(row.day_of_week) ?? 0,
    dayName: (["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday"] as const)[toNum(row.day_of_week) ?? 0] ?? "Sunday",
    slotIndex: 0,
    startTime: String(row.start_time),
    endTime: String(row.end_time),
    courseShortForm: course,
    room,
    facultyShortForm: faculty,
    rawCourse: course,
    rawRoom: room,
    rawFaculty: faculty,
    page: 1,
  };
  const routineDb = deps.routineDb ?? createSqlRoutineDb();
  // Batch numbers are unique per program: scope the re-match to the
  // stored batch's program, or to the seeded BSc CSE program when
  // the entry's batch never resolved.
  let programId = (row.batch_program_id as string | null) ?? null;
  if (!programId) {
    const prog = await db.query(
      `select id from programs where upper(btrim(code)) = 'BSC-CSE' limit 1`,
    );
    programId = prog[0] ? String(prog[0].id) : null;
  }
  const { entries } = await matchRoutineEntries(
    [entry],
    routineDb,
    (row.academic_session_id as string | null) ?? null,
    { programId },
  );
  const matched = entries[0];
  await db.query(
    `update routine_entries
        set course_short_form_raw = $2, room = $3, room_raw = $3,
            faculty_short_form_raw = $4, faculty_profile_id = $5,
            course_offering_id = $6, batch_id = $7, section_id = $8,
            match_status = $9, match_notes = $10,
            corrected_by = $11, corrected_at = now()
      where id = $1`,
    [
      input.entryId,
      course,
      room,
      faculty,
      matched.facultyProfileId,
      matched.courseOfferingId,
      matched.batchId,
      matched.sectionId,
      matched.matchStatus,
      matched.matchNotes,
      adminUserId,
    ],
  );
  await db.query(
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
     values ($1, 'routine_entry.corrected', null, 'routine_entry', $2, $3::jsonb, now())`,
    [
      adminUserId,
      input.entryId,
      JSON.stringify({
        reason: (input.reason ?? "").trim() || null,
        courseShortForm: course,
        room,
        facultyShortForm: faculty,
        // Part 3: the correction overwrites the extracted values in
        // place, so the audit row keeps what was there before —
        // without this, the original is lost the moment an Admin
        // corrects a class.
        previous: {
          courseShortForm: (row.course_short_form_raw as string | null) ?? null,
          room: (row.room as string | null) ?? null,
          facultyShortForm: (row.faculty_short_form_raw as string | null) ?? null,
          matchStatus: (row.match_status as string | null) ?? null,
        },
      }),
    ],
  );
  return { entryId: input.entryId, matchStatus: matched.matchStatus };
}

/**
 * Resolve one validation conflict: delete the offending entry, or move
 * it to a different room. The entry (not the whole upload) is the unit
 * of resolution, and the resolution is audited with the reason.
 */
export async function resolveRoutineConflictImpl(
  adminUserId: string,
  input: { entryId: string; action: "delete_entry" | "change_room"; newRoom?: string; reason?: string },
  deps: RoutineAdminDeps = {},
): Promise<{ entryId: string; action: string }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const rows = await db.query(
    `select re.*, ru.status as upload_status, ru.id as upload_id,
            b.batch_no, s.name as section_name
     from routine_entries re
     join routine_uploads ru on ru.id = re.routine_upload_id
     left join batches b on b.id = re.batch_id
     left join sections s on s.id = re.section_id
     where re.id = $1 limit 1`,
    [input.entryId],
  );
  if (!rows[0]) throw new Error("NOT_FOUND: routine entry not found.");
  if (String(rows[0].upload_status) === "published") {
    throw new Error("INVALID_STATUS: entries of a published upload cannot be changed — upload a new routine instead.");
  }
  if (String(rows[0].match_status) === "removed") {
    throw new Error("INVALID_STATUS: this class was already removed.");
  }
  const reason = (input.reason ?? "").trim();
  // The entry being removed, in full: the row itself is kept (0045),
  // but the audit row also carries the snapshot, so what was removed
  // is readable without joining back to the entry table.
  const removedSnapshot = {
    courseShortForm: (rows[0].course_short_form_raw as string | null) ?? null,
    facultyShortForm: (rows[0].faculty_short_form_raw as string | null) ?? null,
    room: (rows[0].room as string | null) ?? null,
    dayOfWeek: toNum(rows[0].day_of_week),
    startTime: String(rows[0].start_time),
    endTime: String(rows[0].end_time),
    batchNo: toNum(rows[0].batch_no),
    section: (rows[0].section_name as string | null) ?? null,
    matchStatus: (rows[0].match_status as string | null) ?? null,
  };
  if (input.action === "delete_entry") {
    // Part 3 (0045): a removal RETAINS the row with match_status
    // 'removed' instead of hard-deleting it. A hard delete erased
    // the class from every total and left only its id in the audit
    // log — a publish after a removal reported a smaller total with
    // no trace of what had been removed.
    await db.query(
      `update routine_entries set match_status = 'removed', corrected_by = $2, corrected_at = now() where id = $1`,
      [input.entryId, adminUserId],
    );
  } else {
    const newRoom = (input.newRoom ?? "").trim();
    if (!newRoom) throw new Error("INVALID_INPUT: a new room is required to move the class.");
    await db.query(
      `update routine_entries set room = $2, room_raw = $2, corrected_by = $3, corrected_at = now() where id = $1`,
      [input.entryId, newRoom, adminUserId],
    );
  }
  await db.query(
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
     values ($1, 'routine_conflict.resolved', null, 'routine_entry', $2, $3::jsonb, now())`,
    [
      adminUserId,
      input.entryId,
      JSON.stringify({
        action: input.action,
        newRoom: input.newRoom ?? null,
        reason: reason || null,
        uploadId: String(rows[0].upload_id),
        // Part 3: what the class was before the resolution, so the
        // original is never lost to an in-place overwrite.
        previous: input.action === "change_room"
          ? { room: removedSnapshot.room }
          : removedSnapshot,
      }),
    ],
  );
  return { entryId: input.entryId, action: input.action };
}

/**
 * Publish: re-validate from the stored rows and refuse while any
 * error-severity issue remains (invalid time, unknown course,
 * missing batch/section), while any entry is unmatched, or while
 * any entry has no course offering. Double-booking conflicts are
 * warnings (owner ruling 2026-12-12 — the PDF is the official
 * master copy): they never block, and publishing over them is a
 * force publish, audited with the conflict counts overridden.
 * On success a new `routine_versions` row becomes the session's current
 * version; the previous current version stays in history.
 *
 * TRANSACTIONALITY: the five writes (version insert, current flip,
 * entry link, upload status, audit row) run in ONE transaction. Before
 * the fix they were five separate autocommits: a failure after the
 * flip left the new version live for students while the upload still
 * said `extracted`, with no audit row and no notification — and a
 * retry then created a second version while the entries stayed linked
 * to the orphan. The upload row is locked (`FOR UPDATE`) first, so a
 * concurrent second publish blocks, then re-reads the committed
 * status and reports ALREADY_PUBLISHED instead of a raw duplicate-key
 * error. Notifications still run AFTER the transaction commits
 * (`runNotificationBestEffort` below) — a dispatcher failure is
 * audited as `notification.failed` and can never roll the publish
 * back.
 */
export async function publishRoutineImpl(
  adminUserId: string,
  uploadId: string,
  deps: RoutineAdminDeps = {},
): Promise<{
  versionNo: number;
  entries: number;
  sessionActivated: boolean;
  accounting: RoutinePublishAccounting;
  forcePublished: boolean;
  conflictsOverridden: ReturnType<typeof routineConflictsOverridden>;
}> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const runTx = deps.tx ?? withTransaction;
  const result = await runTx(async (txDb) => {
    // Serialize concurrent publishes of the same upload and make the
    // status check see the committed state: a second publish blocks
    // on this lock, then finds `published` and reports
    // ALREADY_PUBLISHED. A missing upload is a 404 here, before any
    // validation read.
    const locked = await txDb.query(
      `select status from routine_uploads where id = $1 for update`,
      [uploadId],
    );
    if (!locked[0]) throw new Error("NOT_FOUND: routine upload not found.");
    if (String(locked[0].status) === "published") {
      throw new Error("ALREADY_PUBLISHED: this upload is already published.");
    }
    // Validation reads run on the same transaction, so the guard and
    // the writes see one consistent snapshot (a correction landing
    // mid-publish cannot slip between the check and the flip).
    const preview = await getRoutineUploadImpl(adminUserId, uploadId, { db: txDb });
    const { upload, entries, validation } = preview;
    // Part 3: the publish guard reads the completeness accounting,
    // and every refusal is RETURNED, not thrown — a throw would roll
    // the transaction back and take the `routine.publish_blocked`
    // audit row with it (same pattern as the results pair gate).
    // The caller writes the audit row on the outer connection and
    // then throws PUBLISH_BLOCKED with the full accounting.
    const blocked = (extraReasons: string[]): { blocked: true; accounting: RoutinePublishAccounting } => ({
      blocked: true as const,
      accounting: buildRoutinePublishAccounting(
        entries.map((e) => ({
          matchStatus: e.matchStatus,
          courseOfferingId: e.courseOfferingId,
          isPublished: e.routineVersionId !== null,
        })),
        { validationErrors: validation.errors, extraBlockedReasons: extraReasons },
      ),
    });
    // Part 3: never publish from an upload whose reading has not
    // finished. Extraction replaces the entry set (delete + insert);
    // a publish during `processing` could publish a half-written
    // set, and a publish after `failed` could publish the surviving
    // pages of a crashed run as if the file were complete. (An
    // `uploaded` upload has no entries in production — extraction
    // is the only writer of entries — so it is refused by the
    // empty check below, not here.)
    if (String(upload.status) === "processing") {
      return blocked(["Reading is still in progress — wait for it to finish before publishing."]);
    }
    if (String(upload.status) === "failed") {
      return blocked(["Reading this file failed, so the stored classes may be incomplete. Resume reading and wait for it to finish before publishing."]);
    }
    if (!upload.academicSessionId) {
      return blocked(["No academic session was derived from this routine PDF — the reading must determine the session from the PDF header before publishing."]);
    }
    if (entries.length === 0) {
      return blocked(["This upload has no classes to publish."]);
    }
    const liveEntries = entries.filter((e) => e.matchStatus !== "removed");
    if (liveEntries.length === 0) {
      return blocked(["Every class in this file was removed by Admin — there is nothing left to publish."]);
    }
    if (!validation.publishable) {
      return blocked([]);
    }
    const unmatched = entries.filter((e) => e.matchStatus !== "matched" && e.matchStatus !== "removed");
    if (unmatched.length > 0) {
      return blocked([]);
    }
    const noOffering = entries.filter((e) => e.matchStatus === "matched" && !e.courseOfferingId);
    if (noOffering.length > 0) {
      return blocked([]);
    }
    const maxRows = await txDb.query(
      `select coalesce(max(version_no), 0)::int as max_no from routine_versions where academic_session_id = $1`,
      [upload.academicSessionId],
    );
    const versionNo = (toNum(maxRows[0]?.max_no) ?? 0) + 1;
    // Insert the new version as NOT current first, then flip current in
    // ONE statement. The old sequence (clear-all-current, then insert)
    // left a window with no current version — and if the insert failed
    // (e.g. a concurrent publish won the same version_no), the session
    // was left with NO current version at all. With the flip, a failed
    // insert changes nothing and exactly one version is current.
    const inserted = await txDb.query(
      `insert into routine_versions (academic_session_id, routine_upload_id, version_no, published_by, is_current)
       values ($1, $2, $3, $4, false) returning id`,
      [upload.academicSessionId, uploadId, versionNo, adminUserId],
    );
    const newVersionId = String(inserted[0].id);
    await txDb.query(
      `update routine_versions set is_current = (id = $2) where academic_session_id = $1`,
      [upload.academicSessionId, newVersionId],
    );
    // A14 (0026): link this upload's entries to the new version. Entries
    // are created at extraction, before any version row exists, so they
    // start NULL; publish is the moment the link becomes knowable.
    // Rows left NULL (e.g. an older published upload's entries, or a
    // future re-extraction) keep working: readers derive the version via
    // the shared routine_upload_id as before. Removed entries (0045)
    // are NOT linked: they stay un-published and counted as removed.
    await txDb.query(
      `update routine_entries set routine_version_id = $2
        where routine_upload_id = $1 and routine_version_id is null and match_status <> 'removed'`,
      [uploadId, newVersionId],
    );
    await txDb.query(
      `update routine_uploads set status = 'published', published_at = now(), published_by = $2, updated_at = now() where id = $1`,
      [uploadId, adminUserId],
    );
    // D5: this publication may be the second milestone (a Result
    // already published for the session) — activate the session in
    // the SAME transaction, so the session never flips without the
    // publication that earned it. If another session is already
    // active, the session stays `upcoming` and activation is an
    // explicit Super Admin act; a replacement never touches status.
    const activation = await maybeActivateSession(txDb, upload.academicSessionId);
    // Part 3: the success accounting is the pre-publish accounting
    // with every ready class moved to published — it still adds up
    // to the same total, including any removed classes.
    const accounting = markRoutinePublished(preview.accounting);
    // Force publish (2026-12-12): conflicts are warnings, so this
    // publish may be overriding double-bookings. The audit row
    // records who published over how many conflicts of which types
    // (actor + created_at are on the row itself).
    const conflictsOverridden = routineConflictsOverridden(validation.issues);
    const forcePublished = conflictsOverridden.total > 0;
    await txDb.query(
      `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       values ($1, 'routine.published', null, 'routine_upload', $2, $3::jsonb, now())`,
      [
        adminUserId,
        uploadId,
        JSON.stringify({
          versionNo,
          entries: liveEntries.length,
          sessionId: upload.academicSessionId,
          accounting,
          forcePublished,
          conflictsOverridden,
        }),
      ],
    );
    return { versionNo, entries: liveEntries.length, sessionId: upload.academicSessionId, sessionActivated: activation.activated, accounting, forcePublished, conflictsOverridden };
  });
  // Blocked publish (see the NOTE at the guards above): the refusal
  // is audited on the outer connection so it survives, then refused
  // with the complete accounting — what is blocking it, and where
  // the Admin acts on each bucket.
  if ("blocked" in result) {
    await db
      .query(
        `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
         values ($1, 'routine.publish_blocked', null, 'routine_upload', $2, $3::jsonb, now())`,
        [
          adminUserId,
          uploadId,
          JSON.stringify({ accounting: result.accounting }),
        ],
      )
      .catch(() => undefined);
    throw new Error(`PUBLISH_BLOCKED: ${routineBlockedSummary(result.accounting)}`);
  }
  // Notification AFTER the publish committed (version + upload +
  // audit rows above). Best effort only: a dispatcher failure is
  // audited as `notification.failed` and swallowed — it can never
  // roll back or report this publish as failed.
  const notify = deps.notifyPublished ?? notifyRoutinePublished;
  await runNotificationBestEffort(
    db,
    () =>
      notify(db, {
        uploadId,
        versionNo: result.versionNo,
        entries: result.entries,
        sessionId: result.sessionId,
      }),
    {
      actorUserId: adminUserId,
      targetType: "routine_upload",
      targetId: uploadId,
      detail: `routine_published version ${result.versionNo}`,
    },
  );
  // Course-workspace auto-provisioning (2026-12-13): the published
  // routine's classes get their attendance workspaces now, so
  // /faculty/attendance is populated without manual assignments.
  await syncWorkspacesBestEffort(deps, db, adminUserId);
  return {
    versionNo: result.versionNo,
    entries: result.entries,
    sessionActivated: result.sessionActivated,
    accounting: result.accounting,
    forcePublished: result.forcePublished,
    conflictsOverridden: result.conflictsOverridden,
  };
}

// ---------------------------------------------------------------------------
// D6: restore an archived (non-current) Routine version (Owner Decision
// Resolution 2026-12-11). Super Admin only. The version's entries are
// REVALIDATED against the CURRENT academic data first — a course,
// batch/section or offering that no longer resolves blocks the
// restore (a teacher who is not linked yet does not, 2026-12-12),
// so a restore can never resurrect a routine the
// academic DB no longer supports. A successful restore creates a NEW
// version (new publication event, audited as `routine.restored`);
// history is never rewritten — the superseded versions keep their
// rows, their numbers and their published_at — and exactly one
// version is current afterwards (same one-statement flip as publish).
// The stored entries are NOT rewritten: revalidation is a check, not
// a correction. The session status is untouched (a restore is not a
// first publication — the Routine milestone was already met when the
// version first published — so D5 activation never applies here).
// ---------------------------------------------------------------------------

export async function restoreRoutineVersionImpl(
  adminUserId: string,
  versionId: string,
  deps: RoutineAdminDeps = {},
): Promise<{ versionNo: number; sourceVersionNo: number; entries: number; accounting: RoutinePublishAccounting }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const runTx = deps.tx ?? withTransaction;
  const result = await runTx(async (txDb) => {
    const locked = await txDb.query(
      `select id, academic_session_id, routine_upload_id, version_no, is_current
       from routine_versions where id = $1 for update`,
      [versionId],
    );
    const version = locked[0];
    if (!version) throw new Error("NOT_FOUND: routine version not found.");
    if (version.is_current === true) {
      throw new Error("INVALID_STATUS: this version is already the current routine — there is nothing to restore.");
    }
    const sessionId = String(version.academic_session_id);
    const uploadId = String(version.routine_upload_id);
    const sourceVersionNo = toNum(version.version_no) ?? 0;
    // The version's entries, read back exactly as the preview reads
    // them (raw short forms + batch/section joins), then re-matched
    // against the CURRENT academic data.
    const rows = await txDb.query(
      `select re.*, b.batch_no, b.program_id as batch_program_id, s.name as section_name
       from routine_entries re
       left join batches b on b.id = re.batch_id
       left join sections s on s.id = re.section_id
       where re.routine_upload_id = $1
       order by re.day_of_week, re.start_time, b.batch_no, s.name`,
      [uploadId],
    );
    if (rows.length === 0) {
      throw new Error("RESTORE_BLOCKED: this version has no entries to restore.");
    }
    // Part 3: removed entries (0045) are NOT restore candidates.
    // A class the Admin removed stays removed — re-matching it
    // here would silently resurrect it into the new version. The
    // removed rows are counted in the accounting, not in the
    // restored set.
    const removedCount = rows.filter((r) => String(r.match_status) === "removed").length;
    const liveRows = rows.filter((r) => String(r.match_status) !== "removed");
    if (liveRows.length === 0) {
      return {
        blocked: true as const,
        accounting: buildRoutinePublishAccounting(
          rows.map((r) => ({
            matchStatus: String(r.match_status),
            courseOfferingId: (r.course_offering_id as string | null) ?? null,
            isPublished: false,
          })),
          { extraBlockedReasons: ["Every class in this version was removed by Admin — there is nothing left to restore."] },
        ),
      };
    }
    // Slot index is derived from the distinct start times, as the
    // preview does — the table stores times, not indexes.
    const slotOrder = [...new Set(liveRows.map((r) => String(r.start_time)))].sort();
    const dayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday"] as const;
    const candidates: RoutineEntry[] = liveRows.map((r) => {
      const dayOfWeek = toNum(r.day_of_week) ?? 0;
      return {
        batchNo: r.batch_no == null ? "" : String(r.batch_no),
        batchLabel: r.batch_no == null ? "" : `${r.batch_no} ${String(r.section_name ?? "")}`.trim(),
        section: (r.section_name as string | null) ?? "",
        studentCount: null,
        dayOfWeek,
        dayName: dayNames[dayOfWeek] ?? "Sunday",
        slotIndex: slotOrder.indexOf(String(r.start_time)),
        startTime: String(r.start_time),
        endTime: String(r.end_time),
        courseShortForm: (r.course_short_form_raw as string | null) ?? "",
        room: (r.room as string | null) ?? null,
        facultyShortForm: (r.faculty_short_form_raw as string | null) ?? null,
        rawCourse: (r.course_short_form_raw as string | null) ?? "",
        rawRoom: (r.room_raw as string | null) ?? null,
        rawFaculty: (r.faculty_short_form_raw as string | null) ?? null,
        page: 1,
      };
    });
    // The matcher reads through the TRANSACTION's connection
    // (createRoutineDbFromPort): reading through the shared pool
    // from inside the transaction deadlocks PGlite (and would see
    // pre-transaction state on Postgres).
    const routineDb = createRoutineDbFromPort(txDb);
    // Scope batch lookup to the program the stored entries belong
    // to (batch numbers repeat across programs); fall back to the
    // seeded BSc CSE program.
    let restoreProgramId =
      (rows.find((r) => r.batch_program_id)?.batch_program_id as string | undefined) ?? null;
    if (!restoreProgramId) {
      const prog = await txDb.query(
        `select id from programs where upper(btrim(code)) = 'BSC-CSE' limit 1`,
      );
      restoreProgramId = prog[0] ? String(prog[0].id) : null;
    }
    const { entries: matched, summary } = await matchRoutineEntries(candidates, routineDb, sessionId, {
      programId: restoreProgramId,
    });
    // Conflict revalidation on the re-matched set (same validator
    // the publish guard uses): double-bookings are warnings and do
    // not block a restore either (2026-12-12); restoring over them
    // is audited with the conflict counts, like a force publish.
    const validation = validateRoutineEntries(matched);
    // Part 3: the restore accounting covers every stored row of the
    // version — the re-matched live rows plus the removed rows that
    // stay removed. A refusal is RETURNED, not thrown, so the
    // `routine.restore_blocked` audit row survives the rollback.
    const preAccounting = buildRoutinePublishAccounting(
      [
        ...matched.map((e) => ({
          matchStatus: e.matchStatus,
          courseOfferingId: e.courseOfferingId,
          isPublished: false,
        })),
        ...Array.from({ length: removedCount }, () => ({
          matchStatus: "removed" as const,
          courseOfferingId: null as string | null,
          isPublished: false,
        })),
      ],
      { validationErrors: validation.errors },
    );
    const blocked = (): { blocked: true; accounting: RoutinePublishAccounting } => ({
      blocked: true as const,
      accounting: preAccounting,
    });
    const unresolved = matched.filter((e) => e.matchStatus !== "matched");
    if (unresolved.length > 0) {
      return blocked();
    }
    const noOffering = matched.filter((e) => !e.courseOfferingId);
    if (noOffering.length > 0) {
      return blocked();
    }
    if (!validation.publishable) {
      return blocked();
    }
    const maxRows = await txDb.query(
      `select coalesce(max(version_no), 0)::int as max_no from routine_versions where academic_session_id = $1`,
      [sessionId],
    );
    const versionNo = (toNum(maxRows[0]?.max_no) ?? 0) + 1;
    const inserted = await txDb.query(
      `insert into routine_versions (academic_session_id, routine_upload_id, version_no, published_by, is_current)
       values ($1, $2, $3, $4, false) returning id`,
      [sessionId, uploadId, versionNo, adminUserId],
    );
    const newVersionId = String(inserted[0].id);
    await txDb.query(
      `update routine_versions set is_current = (id = $2) where academic_session_id = $1`,
      [sessionId, newVersionId],
    );
    await txDb.query(
      `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       values ($1, 'routine.restored', null, 'routine_version', $2, $3::jsonb, now())`,
      [
        adminUserId,
        newVersionId,
        JSON.stringify({
          sourceVersionId: versionId,
          sourceVersionNo,
          versionNo,
          entries: matched.length,
          sessionId,
          uploadId,
          unknownCourse: summary.unknownCourse,
          unknownFaculty: summary.unknownFaculty,
          ambiguous: summary.ambiguous,
          forcePublished: routineConflictsOverridden(validation.issues).total > 0,
          conflictsOverridden: routineConflictsOverridden(validation.issues),
          accounting: markRoutinePublished(preAccounting),
        }),
      ],
    );
    return { versionNo, sourceVersionNo, entries: matched.length, sessionId, uploadId, newVersionId, accounting: markRoutinePublished(preAccounting) };
  });
  // Blocked restore (see the NOTE at the guards above): audited on
  // the outer connection so it survives, then refused with the
  // complete accounting.
  if ("blocked" in result) {
    await db
      .query(
        `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
         values ($1, 'routine.restore_blocked', null, 'routine_version', $2, $3::jsonb, now())`,
        [
          adminUserId,
          versionId,
          JSON.stringify({ accounting: result.accounting }),
        ],
      )
      .catch(() => undefined);
    throw new Error(`RESTORE_BLOCKED: ${routineBlockedSummary(result.accounting)}`);
  }
  // Notify AFTER the restore committed — the students' current
  // routine changed, so this is a new publication event for them
  // too. The entity carries the restore marker so the dispatcher
  // dedup does not swallow it behind the original publish notice
  // for the same upload (same pattern as the D7 corrected-result
  // notice). Best effort only — it can never fail the restore.
  const notify = deps.notifyPublished ?? notifyRoutinePublished;
  await runNotificationBestEffort(
    db,
    () =>
      notify(db, {
        uploadId: result.uploadId,
        versionNo: result.versionNo,
        entries: result.entries,
        sessionId: result.sessionId,
        entityId: `${result.uploadId}#restore:${result.newVersionId}`,
      }),
    {
      actorUserId: adminUserId,
      targetType: "routine_version",
      targetId: result.newVersionId,
      detail: `routine.restored version ${result.versionNo} (from v${result.sourceVersionNo})`,
    },
  );
  await syncWorkspacesBestEffort(deps, db, adminUserId);
  return { versionNo: result.versionNo, sourceVersionNo: result.sourceVersionNo, entries: result.entries, accounting: result.accounting };
}
