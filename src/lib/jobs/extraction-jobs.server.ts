/**
 * Extraction background jobs — shared status + resume layer (Phase 2
 * Stage B, Agent 3).
 *
 * The actual workers already exist in the Routine/Result Admin modules
 * (`src/lib/routine/admin.server.ts` `runRoutineExtraction` /
 * `startRoutineExtractionImpl` and `src/lib/results/admin.server.ts`
 * `runResultExtraction` / `startResultExtractionImpl`): a fire-and-
 * forget async run on the long-lived Node server, progress persisted
 * on the upload row (`status` + `extraction_summary`), per-page
 * progress for results, records replaced on a fresh run. This module
 * does NOT duplicate them — it adds the two pieces the Admin UI needs
 * on top, in one place for both kinds:
 *
 *   1. A normalised job status (`getExtractionJobStatus`), including
 *      the explicit `stalled` state. The upload tables have no
 *      `queued`/`stalled` status values (their CHECK is
 *      `uploaded | processing | extracted | validated | published |
 *      failed` — migrations are read-only, so no new value can be
 *      added), so the job state is DERIVED:
 *        - `uploaded`            -> `queued`     (uploaded, not started)
 *        - `processing` + fresh `updated_at` -> `processing`
 *        - `processing` + `updated_at` older than STALLED_AFTER_MS
 *                                  -> `stalled`    (see below)
 *        - `extracted`/`validated`/`published`/`failed` -> as-is
 *      Progress lives in `extraction_summary` (`progress`,
 *      `pagesProcessed`, `totalPages`, `recordsSoFar`, `stage`,
 *      `error`); this module only reads it, never invents it.
 *   2. Resume (`resumeExtractionJob`): a stalled job CANNOT be
 *      restarted through `start*ExtractionImpl` — it rejects any
 *      `processing` row — so resume first marks the stalled row
 *      `failed` (preserving its summary, with `stage: "stalled"` and
 *      a plain-language error), then delegates to the existing start
 *      function. A retry re-runs from page 1 and REPLACES the
 *      upload's records/entries (the workers delete them first) —
 *      there is no resume-from-page-N, by design: rows carry no page
 *      number, so a partial resume could double-count.
 *
 * Instance-sleep reality (Render Free, honest version): the instance
 * sleeps after ~15 min without inbound traffic, and a sleeping
 * instance cannot finish a job — the in-memory run dies with it. The
 * persisted heartbeat (`updated_at`, refreshed per page for results,
 * at start/finish for routine) then goes stale, the job reads as
 * `stalled`, and an Admin presses Resume. Nothing auto-resumes on
 * wake: a surprise multi-minute OCR run after every deploy/restart
 * would be worse than an explicit click. (The keep-alive cron pings
 * /api/health every 10 min, which keeps the instance awake while the
 * cron runs — it does not resume jobs.) A second concurrent start is
 * rejected by the start functions while the row reads `processing`;
 * two resumes racing the same stalled row can both pass the check in
 * a narrow window — admin-only, and the second run replaces the
 * first's rows, so the outcome stays consistent.
 *
 * Polling contract for the Admin UI (routes are the Admin UI agent's;
 * these are the server-function shapes to call):
 *   - Poll `getExtractionJobStatus(kind, uploadId)` (or the upload
 *     preview, which carries the same row) every ~5 s while
 *     `jobState` is `queued`/`processing`; stop on `extracted`,
 *     `failed`, `stalled`, `validated`, `published`.
 *   - `stalled` -> show "Extraction stalled — the server stopped
 *     during the run" + a Resume button calling
 *     `resumeExtractionJob` (admin-only). `failed` -> show
 *     `summary.error` + the same Resume button.
 *   - `progress` is 0–100 (`recordsSoFar`/`pagesProcessed`/
 *     `totalPages` when present; routine has no per-page progress —
 *     it is one fast step, so it reads 0 then 100).
 *
 * Server-only. Never import from client code.
 */
import type { DbPort } from "../registration/register.server.ts";
import type { RoutineAdminDeps } from "../routine/admin.server.ts";
import type { ResultAdminDeps } from "../results/admin.server.ts";
import { startRoutineExtractionImpl } from "../routine/admin.server.ts";
import { startResultExtractionImpl } from "../results/admin.server.ts";

export type ExtractionJobKind = "routine" | "result";

export type ExtractionJobState =
  | "queued"
  | "processing"
  | "stalled"
  | "extracted"
  | "failed"
  | "validated"
  | "published";

/**
 * A `processing` job whose heartbeat is older than this is stalled:
 * the run died (instance sleep/restart/crash) without marking the row.
 * 10 minutes is far above a single result page (~13–30 s measured on
 * page 1 with the WASM backend) and above a whole routine run
 * (seconds), so a live job is never misread as stalled.
 */
export const STALLED_AFTER_MS = 10 * 60 * 1000;

export interface ExtractionJobStatus {
  uploadId: string;
  kind: ExtractionJobKind;
  /** Raw `status` column value. */
  status: string;
  /** Derived job state (see header). */
  jobState: ExtractionJobState;
  /** True when jobState is `stalled`. */
  stalled: boolean;
  /** 0–100 (routine: 0 while running, 100 when extracted). */
  progress: number;
  /** Stage string from the summary (`extracting`, `extracted`, `failed`, …). */
  stage: string | null;
  pagesProcessed: number | null;
  totalPages: number | null;
  recordsSoFar: number | null;
  /** Plain-language failure reason from the summary, if any. */
  error: string | null;
  /** Last heartbeat (`updated_at` of the upload row). */
  updatedAt: string | null;
  /** Whether Resume is allowed from this state. */
  resumable: boolean;
}

function tableFor(kind: ExtractionJobKind): string {
  return kind === "routine" ? "routine_uploads" : "result_uploads";
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function asNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Number(value);
  }
  return null;
}

function toIso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return String(value);
}

/** Read one upload row and derive its job status. */
export async function getExtractionJobStatus(
  db: DbPort,
  kind: ExtractionJobKind,
  uploadId: string,
): Promise<ExtractionJobStatus> {
  const rows = await db.query(
    `select id, status, extraction_summary, updated_at from ${tableFor(kind)} where id = $1 limit 1`,
    [uploadId],
  );
  const row = rows[0] as Record<string, unknown> | undefined;
  if (!row) {
    throw new Error(`NOT_FOUND: ${kind} upload not found.`);
  }
  const status = String(row.status);
  const summary = asRecord(row.extraction_summary);
  const updatedAt = toIso(row.updated_at);
  const updatedMs = updatedAt ? Date.parse(updatedAt) : NaN;
  const heartbeatStale =
    status === "processing" &&
    Number.isFinite(updatedMs) &&
    Date.now() - updatedMs > STALLED_AFTER_MS;
  // A processing row with an unreadable timestamp is treated as live,
  // never as stalled — stalling a live job would let a second run
  // start on top of it.
  const stalled = heartbeatStale;
  let jobState: ExtractionJobState;
  if (stalled) jobState = "stalled";
  else if (status === "uploaded") jobState = "queued";
  else if (status === "processing") jobState = "processing";
  else if (status === "extracted") jobState = "extracted";
  else if (status === "failed") jobState = "failed";
  else if (status === "validated") jobState = "validated";
  else if (status === "published") jobState = "published";
  else jobState = "processing";
  const progress =
    asNumber(summary.progress) ??
    (jobState === "extracted" || jobState === "validated" || jobState === "published" ? 100 : 0);
  return {
    uploadId: String(row.id),
    kind,
    status,
    jobState,
    stalled,
    progress,
    stage: typeof summary.stage === "string" ? summary.stage : null,
    pagesProcessed: asNumber(summary.pagesProcessed),
    totalPages: asNumber(summary.totalPages),
    recordsSoFar: asNumber(summary.recordsSoFar) ?? asNumber(summary.total),
    error: typeof summary.error === "string" ? summary.error : null,
    updatedAt,
    resumable:
      jobState === "queued" ||
      jobState === "failed" ||
      jobState === "stalled" ||
      jobState === "extracted",
  };
}

/**
 * Mark a stalled `processing` row as `failed` (stage `stalled`,
 * plain-language error, previous summary preserved). Returns true
 * when a row was marked, false when it was not stalled. The UPDATE
 * is conditional on the row still being stale-`processing`, so two
 * concurrent resumes cannot both mark it.
 */
export async function markStalledJobAsFailed(
  db: DbPort,
  kind: ExtractionJobKind,
  uploadId: string,
): Promise<boolean> {
  const rows = await db.query(
    `select status, extraction_summary, updated_at from ${tableFor(kind)} where id = $1 limit 1`,
    [uploadId],
  );
  const row = rows[0] as Record<string, unknown> | undefined;
  if (!row || String(row.status) !== "processing") return false;
  const updatedAt = toIso(row.updated_at);
  const updatedMs = updatedAt ? Date.parse(updatedAt) : NaN;
  if (!Number.isFinite(updatedMs) || Date.now() - updatedMs <= STALLED_AFTER_MS) return false;
  const summary = asRecord(row.extraction_summary);
  const next = {
    ...summary,
    stage: "stalled",
    error:
      "Extraction stalled: the server stopped during the run (instance sleep, restart, or crash) " +
      "before the job finished. No records were published. Resume to re-run the extraction from the start.",
  };
  await db.query(
    `update ${tableFor(kind)} set status = 'failed', extraction_summary = $2::jsonb, updated_at = now()
      where id = $1 and status = 'processing' and updated_at < $3::timestamptz`,
    [uploadId, JSON.stringify(next), new Date(Date.now() - STALLED_AFTER_MS).toISOString()],
  );
  // DbPort.query returns rows, not a row count — re-read to confirm.
  const after = await db.query(`select status from ${tableFor(kind)} where id = $1 limit 1`, [uploadId]);
  return (after[0] as Record<string, unknown> | undefined)?.status === "failed";
}

/**
 * Resume an extraction job (admin-only, via the existing start
 * functions). Accepts `queued` (uploaded), `failed`, `stalled` and
 * `extracted` (re-run) rows; a live `processing` job is refused.
 * Returns immediately with `processing` — poll
 * `getExtractionJobStatus` for the outcome.
 */
export async function resumeExtractionJob(
  db: DbPort,
  kind: ExtractionJobKind,
  uploadId: string,
  adminUserId: string,
  deps: RoutineAdminDeps | ResultAdminDeps = {},
): Promise<{ uploadId: string; status: string; resumedFrom: ExtractionJobState }> {
  const current = await getExtractionJobStatus(db, kind, uploadId);
  if (current.jobState === "processing") {
    throw new Error(
      `INVALID_STATUS: extraction is already running for this upload (started ${current.updatedAt ?? "recently"}). Wait for it to finish or stall before resuming.`,
    );
  }
  if (current.jobState === "validated" || current.jobState === "published") {
    throw new Error(
      `INVALID_STATUS: extraction cannot resume from a ${current.jobState} upload.`,
    );
  }
  if (current.jobState === "stalled") {
    await markStalledJobAsFailed(db, kind, uploadId);
  }
  if (kind === "routine") {
    await startRoutineExtractionImpl(adminUserId, uploadId, deps as RoutineAdminDeps);
  } else {
    await startResultExtractionImpl(adminUserId, uploadId, deps as ResultAdminDeps);
  }
  return { uploadId, status: "processing", resumedFrom: current.jobState };
}
