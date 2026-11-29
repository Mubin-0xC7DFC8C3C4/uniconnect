/**
 * Partial-registration document recovery (server-only, Stream A).
 *
 * THE GAP THIS CLOSES: registration creates the account + verification
 * request in one transaction and uploads the two ID images in a separate
 * step (`submitRegistration` in `./registration.functions.ts`). When the
 * upload fails (storage unconfigured, R2 down, network cut mid-upload),
 * the account exists with NO documents and — until now — no way back:
 * the resubmit path (`./resubmit.server.ts`) only covers REJECTED
 * requests, and a fresh registration is blocked by the duplicate
 * email / student-ID guards. The applicant was stuck: told the
 * registration "failed", unable to re-register, with no resume link.
 *
 * WHAT THIS MODULE DOES: a pending applicant whose documents are missing
 * (or whose verification failed retryably) can re-upload front/back and,
 * once both are present and valid, queue a fresh verification attempt —
 * against the SAME account and the SAME verification request. Nothing
 * here ever creates a second account, profile, or request row.
 *
 * AUTH — token OR session, never applicationId alone:
 * - Status token: the SAME token issued at registration (SHA-256 hashed,
 *   scoped to one verification request, 7-day expiry — see
 *   `./verification-status.server.ts`). Recovery does NOT consume it:
 *   uploading documents is not a terminal delivery, so the token stays
 *   live for status polling afterwards.
 * - Signed-in session: the applicant can sign in — a `pending_review`
 *   profile is NOT blocked from signing in (the session gate routes them
 *   to /verification) — so the session path is the fallback when the
 *   token was lost or never issued (the partial-registration case: the
 *   token is only issued AFTER a successful upload).
 * - Unknown token, another applicant's token, expired/consumed token ->
 *   the SAME 404 `VERIFICATION_NOT_FOUND` as an unknown application
 *   (no oracle for guessing). No protected access is granted in any
 *   non-active state: recovery only ever writes the caller's own
 *   documents and re-queues their own verification.
 *
 * STATES (derived from the existing rows — NO schema change was needed):
 * - PENDING_DOCUMENTS: request open, one or both ID images missing.
 * - PENDING_REVIEW: both images present, verification attempted
 *   (`ocr_json` set) or routed to manual review; the admin queue owns it.
 * - PENDING_REVIEW + verificationNeverRan: both images present but
 *   `ocr_json` is NULL — Gemini never ran (e.g. it 503'd at registration
 *   time). Retryable via `retryVerification`.
 * - PROCESSING: a verification retry was started (audit marker) within
 *   the last 5 minutes and no verdict has landed yet. Transient; the
 *   durable state underneath is still PENDING_REVIEW.
 * - FAILED_RETRYABLE: request status `verification_failed` (set by the
 *   admin decision path). Re-upload and/or retry are both allowed.
 * - VERIFIED: profile `active` + request `auto_verified`/`approved`.
 * - REJECTED: request `rejected` — recovery does NOT apply; the
 *   resubmit path (`./resubmit.server.ts`) owns that case.
 * - SUSPENDED: profile `suspended` — contact an admin, no self-service.
 *
 * IDEMPOTENCY: the storage key is deterministic
 * (`id-documents/<userId>/<requestId>/<side>`, same as registration), so
 * a re-upload overwrites the same object, and the `id_documents` write
 * is an UPSERT on the unique `(verification_request_id, side)` pair —
 * replacing a failed upload never creates a duplicate row or a duplicate
 * verification request. A storage failure after the first side is saved
 * leaves the DB untouched (the upsert runs only after BOTH sides are
 * stored), so the next attempt converges on the same key/row.
 *
 * RACES: the guard checks (recoverable state, duplicate-verified-ID,
 * no other open request) run inside ONE transaction with the request row
 * locked (`FOR UPDATE`) and are re-checked in the write transaction, so
 * two concurrent recoveries cannot create conflicting state. The
 * duplicate-verified-ID guard is the same one `resubmit.server.ts` and
 * `decideAndRecordVerification` use: only a DIFFERENT `active` student
 * holding this student ID blocks recovery.
 *
 * IDENTITY: recovery accepts NO name / student-ID / email / password
 * input at all, so the registered originals are never overwritten or
 * lost. The stored student ID is normalised (`normalizeStudentId`) only
 * for the duplicate comparison.
 *
 * RATE LIMIT: mutations are limited to 5 attempts per user per 15
 * minutes (in-memory sliding window; injectable for tests). It is a
 * per-instance best-effort limit on Workers — the durable abuse trail
 * is the `audit_logs` rows every attempt writes. Reads
 * (`getRecoveryState*`) are NOT rate-limited: status polling must keep
 * working.
 *
 * FAILURE SEMANTICS (never a false success, never a stuck account):
 * - Storage down / unconfigured -> 503 `STORAGE_NOT_CONFIGURED` /
 *   `STORAGE_UPLOAD_FAILED`; documents stay missing, state stays
 *   PENDING_DOCUMENTS, retry works.
 * - Gemini 503/unavailable during the post-upload verification attempt
 *   -> the upload itself still SUCCEEDS (documents saved, request back
 *   to `pending_review`); the result reports
 *   `verification: { attempted: true, outcome: "unavailable" }` and the
 *   page offers a verification retry. A retry-only call whose Gemini
 *   attempt 503s returns 503 `VERIFICATION_UNAVAILABLE` — the state
 *   stays retryable.
 * - Verification failure recorded as `verification_failed` -> state
 *   FAILED_RETRYABLE, re-upload / retry both allowed.
 *
 * NO NEW MIGRATION: every state above is derived from
 * `verification_requests` / `student_profiles` / `id_documents` /
 * `verification_status_tokens` / `audit_logs` as created by migrations
 * 0001–0004. No `migrations/0005` file is added.
 */
import { randomUUID } from "node:crypto";
import {
  ID_CARD_SAME_IMAGE,
  RegistrationError,
  STUDENT_ID_TAKEN,
  validateIdImage,
  withTransaction,
  type DbPort,
  type IdImageInput,
  type StoragePort,
} from "./register.server.ts";
import {
  hashStatusToken,
  isStatusTokenLive,
  type StatusTokenRow,
} from "./verification-status.server.ts";
import {
  normalizeStudentId,
  type VerificationDecisionResult,
} from "../verification/verify-id.server.ts";
import type { RunVerificationFn } from "./resubmit.server.ts";

export const RECOVERY_NOT_FOUND = "VERIFICATION_NOT_FOUND";
export const RECOVERY_NOT_ALLOWED = "RECOVERY_NOT_ALLOWED";
export const RECOVERY_RATE_LIMITED = "RECOVERY_RATE_LIMITED";
export const STORAGE_UPLOAD_FAILED = "STORAGE_UPLOAD_FAILED";

/** How long a started-but-unfinished verification retry counts as in-flight. */
export const RECOVERY_PROCESSING_WINDOW_MS = 5 * 60 * 1000;

/** Recovery mutations allowed per user inside the rate-limit window. */
export const RECOVERY_RATE_LIMIT_MAX_ATTEMPTS = 5;
/** Rate-limit window for recovery mutations. */
export const RECOVERY_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;

/** Durable recovery state, derived from the existing rows (see header). */
export type RecoveryState =
  | "PENDING_DOCUMENTS"
  | "PENDING_REVIEW"
  | "PROCESSING"
  | "VERIFIED"
  | "REJECTED"
  | "FAILED_RETRYABLE"
  | "SUSPENDED";

/** Internal document info (server-only): the storage key is needed to re-read
 *  stored images for verification retries. It must never leave the server —
 *  see RecoveryDocumentSummary, the public shape returned to the browser. */
export type RecoveryDocumentInfo = {
  side: "front" | "back";
  storageKey: string;
  uploadedAt: string | null;
};

/** Public document info returned to the browser: presence + upload time only,
 *  never the storage key (Wave 1 follow-up to the storage-key disclosure fix;
 *  keys are predictable `id-documents/<userId>/<requestId>/<side>` and grant
 *  nothing alone, but there is no reason for the browser to know them). */
export type RecoveryDocumentSummary = {
  side: "front" | "back";
  uploadedAt: string | null;
};

export type RecoveryTarget = {
  userId: string;
  verificationRequestId: string;
  requestStatus: string;
  studentStatus: string | null;
  decisionReason: string | null;
  submittedAt: string | null;
  /** Full name / student ID as registered (raw, trimmed) — never edited here. */
  fullName: string;
  studentId: string;
  department: string | null;
  batch: string | null;
  /**
   * Explicit Gemini consent recorded with the request (2026-11-29).
   * The recovery retry gates on it together with
   * GEMINI_ID_VERIFICATION_ENABLED; false means manual review only.
   */
  geminiConsent: boolean;
  documents: { front: RecoveryDocumentInfo | null; back: RecoveryDocumentInfo | null };
  /** True when Gemini has never recorded a verdict for this request. */
  verificationNeverRan: boolean;
  /** True when a verification retry started recently and no verdict landed. */
  retryInFlight: boolean;
  state: RecoveryState;
};

export type RecoveryStateResult = {
  verificationRequestId: string;
  state: RecoveryState;
  requestStatus: string;
  studentStatus: string | null;
  decisionReason: string | null;
  submittedAt: string | null;
  documents: { front: RecoveryDocumentSummary | null; back: RecoveryDocumentSummary | null };
  verificationNeverRan: boolean;
  canUploadDocuments: boolean;
  canRetryVerification: boolean;
};

/** True when the state allows a document re-upload. */
export function canUploadDocuments(
  state: RecoveryState,
  verificationNeverRan = false,
): boolean {
  if (state === "PENDING_DOCUMENTS" || state === "FAILED_RETRYABLE") return true;
  // Docs complete but no verdict yet (e.g. Gemini 503'd): replacing the
  // photos before any decision is harmless and keeps a repeated upload
  // idempotent. Once a verdict exists (plain PENDING_REVIEW) or a retry
  // is in flight (PROCESSING), the admin queue / running check owns it.
  return state === "PENDING_REVIEW" && verificationNeverRan;
}

/** True when the state allows a verification retry without re-uploading. */
export function canRetryVerification(
  state: RecoveryState,
  verificationNeverRan: boolean,
): boolean {
  if (state === "FAILED_RETRYABLE") return true;
  return state === "PENDING_REVIEW" && verificationNeverRan;
}

// ── Rate limiter (in-memory sliding window, injectable) ────────────────────

export type RecoveryRateLimiter = {
  check: (userId: string) => { allowed: boolean; retryAfterSeconds?: number };
};

/**
 * Sliding-window limiter: at most `maxAttempts` checks per `userId` per
 * `windowMs`. Pure in-memory — per-instance on Workers, so it is a
 * best-effort abuse brake, not a durable quota (see header).
 */
export function createRecoveryRateLimiter(
  options: {
    maxAttempts?: number;
    windowMs?: number;
    now?: () => number;
  } = {},
): RecoveryRateLimiter & { reset: (userId?: string) => void } {
  const maxAttempts = options.maxAttempts ?? RECOVERY_RATE_LIMIT_MAX_ATTEMPTS;
  const windowMs = options.windowMs ?? RECOVERY_RATE_LIMIT_WINDOW_MS;
  const now = options.now ?? Date.now;
  const attempts = new Map<string, number[]>();
  return {
    check(userId: string) {
      const at = now();
      const recent = (attempts.get(userId) ?? []).filter((t) => at - t < windowMs);
      if (recent.length >= maxAttempts) {
        const oldest = Math.min(...recent);
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil((oldest + windowMs - at) / 1000)),
        };
      }
      recent.push(at);
      attempts.set(userId, recent);
      return { allowed: true };
    },
    reset(userId?: string) {
      if (userId) attempts.delete(userId);
      else attempts.clear();
    },
  };
}

const defaultRateLimiter = createRecoveryRateLimiter();

// ── Target resolution ───────────────────────────────────────────────────────

type RequestRow = {
  id: string;
  user_id: string;
  status: string;
  decision_reason: string | null;
  ocr_json: unknown;
  gemini_consent: boolean | null;
  submitted_at: unknown;
};

type ProfileRow = {
  user_id: string;
  full_name: string;
  student_id: string;
  personal_email: string;
  department: string | null;
  batch: string | null;
  status: string;
};

type DocumentRow = {
  side: string;
  storage_key: string;
  uploaded_at: unknown;
};

function toIso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  return typeof value === "string" ? value : String(value);
}

/**
 * True when a verification retry for this request is currently in flight:
 * the latest recovery audit event for the request is a `..._started`
 * within the processing window, with no `..._finished` / `..._failed`
 * after it. Best-effort: any query failure means "not processing".
 */
async function recentRetryInFlight(db: DbPort, verificationRequestId: string): Promise<boolean> {
  try {
    const rows = await db.query(
      `select action, created_at from audit_logs
        where target_id = $1
          and action in ('document_recovery.verification_retry_started',
                         'document_recovery.verification_retry_finished',
                         'document_recovery.verification_retry_failed')
        order by created_at desc limit 1`,
      [verificationRequestId],
    );
    if (rows.length === 0) return false;
    const row = rows[0] as { action: unknown; created_at: unknown };
    if (row.action !== "document_recovery.verification_retry_started") return false;
    const at = row.created_at instanceof Date ? row.created_at : new Date(String(row.created_at));
    return Date.now() - at.getTime() < RECOVERY_PROCESSING_WINDOW_MS;
  } catch {
    return false;
  }
}

/** Derive the recovery state from the loaded rows (pure). */
export function deriveRecoveryState(input: {
  requestStatus: string;
  studentStatus: string | null;
  hasFront: boolean;
  hasBack: boolean;
  verificationNeverRan: boolean;
  retryInFlight: boolean;
}): RecoveryState {
  const { requestStatus, studentStatus } = input;
  if (studentStatus === "suspended") return "SUSPENDED";
  if (
    (requestStatus === "auto_verified" || requestStatus === "approved") &&
    studentStatus === "active"
  ) {
    return "VERIFIED";
  }
  if (requestStatus === "rejected") return "REJECTED";
  if (requestStatus === "verification_failed") return "FAILED_RETRYABLE";
  if (requestStatus === "pending_review" || requestStatus === "manual_review") {
    if (!input.hasFront || !input.hasBack) return "PENDING_DOCUMENTS";
    if (input.retryInFlight && input.verificationNeverRan) return "PROCESSING";
    return "PENDING_REVIEW";
  }
  // Unknown request status: fail closed — nothing recoverable here.
  return "PENDING_REVIEW";
}

async function loadTarget(
  db: DbPort,
  verificationRequestId: string,
): Promise<RecoveryTarget> {
  const requests = (await db.query(
    `select id, user_id, status, decision_reason, ocr_json, gemini_consent, submitted_at
       from verification_requests where id = $1 limit 1`,
    [verificationRequestId],
  )) as unknown as RequestRow[];
  if (requests.length === 0) {
    throw new RegistrationError(
      RECOVERY_NOT_FOUND,
      404,
      "No verification request found for this application",
    );
  }
  const request = requests[0];
  const profiles = (await db.query(
    `select user_id, full_name, student_id, personal_email, department, batch, status
       from student_profiles where user_id = $1 limit 1`,
    [request.user_id],
  )) as unknown as ProfileRow[];
  if (profiles.length === 0) {
    throw new RegistrationError(
      RECOVERY_NOT_FOUND,
      404,
      "No student profile found for this account",
    );
  }
  const profile = profiles[0];
  const docRows = (await db.query(
    `select side, storage_key, uploaded_at from id_documents
       where verification_request_id = $1 order by side`,
    [verificationRequestId],
  )) as unknown as DocumentRow[];
  const documents: RecoveryTarget["documents"] = { front: null, back: null };
  for (const row of docRows) {
    if (row.side !== "front" && row.side !== "back") continue;
    documents[row.side] = {
      side: row.side,
      storageKey: String(row.storage_key),
      uploadedAt: toIso(row.uploaded_at),
    };
  }
  const verificationNeverRan = request.ocr_json == null;
  const retryInFlight = await recentRetryInFlight(db, verificationRequestId);
  const state = deriveRecoveryState({
    requestStatus: request.status,
    studentStatus: profile.status,
    hasFront: documents.front !== null,
    hasBack: documents.back !== null,
    verificationNeverRan,
    retryInFlight,
  });
  return {
    userId: String(request.user_id),
    verificationRequestId: String(request.id),
    requestStatus: request.status,
    studentStatus: profile.status,
    decisionReason: request.decision_reason ?? null,
    submittedAt: toIso(request.submitted_at),
    fullName: String(profile.full_name ?? ""),
    studentId: String(profile.student_id ?? ""),
    department: (profile.department as string | null) ?? null,
    batch: (profile.batch as string | null) ?? null,
    // NULL in rows written before migration 0012 means "no consent".
    geminiConsent: request.gemini_consent === true,
    documents,
    verificationNeverRan,
    retryInFlight,
    state,
  };
}

async function resolveByToken(db: DbPort, token: string): Promise<RecoveryTarget> {
  const tokenHash = hashStatusToken(token);
  const tokenRows = (await db.query(
    `select token_hash, verification_request_id, expires_at, consumed_at
       from verification_status_tokens where token_hash = $1 limit 1`,
    [tokenHash],
  )) as unknown as StatusTokenRow[];
  const tokenRow = tokenRows[0] ?? null;
  // Unknown / expired / consumed token -> the same 404 as an unknown
  // application (no oracle). The token is NOT consumed by a recovery
  // lookup — uploading documents is not a terminal delivery.
  if (!tokenRow || !isStatusTokenLive(tokenRow)) {
    throw new RegistrationError(
      RECOVERY_NOT_FOUND,
      404,
      "No verification request found for this application",
    );
  }
  return loadTarget(db, String(tokenRow.verification_request_id));
}

async function resolveByUserId(db: DbPort, userId: string): Promise<RecoveryTarget> {
  const requests = (await db.query(
    `select id, user_id, status, decision_reason, ocr_json, submitted_at
       from verification_requests where user_id = $1
       order by submitted_at desc limit 1`,
    [userId],
  )) as unknown as RequestRow[];
  if (requests.length === 0) {
    throw new RegistrationError(
      RECOVERY_NOT_FOUND,
      404,
      "No verification request found for this user",
    );
  }
  return loadTarget(db, String(requests[0].id));
}

function targetToResult(target: RecoveryTarget): RecoveryStateResult {
  // Strip storage keys at the boundary: the browser only needs presence +
  // upload time (see RecoveryDocumentSummary). Internal retries keep using
  // target.documents (with keys) via loadTarget, never this result.
  const summarize = (
    doc: RecoveryDocumentInfo | null,
  ): RecoveryDocumentSummary | null =>
    doc === null ? null : { side: doc.side, uploadedAt: doc.uploadedAt };
  return {
    verificationRequestId: target.verificationRequestId,
    state: target.state,
    requestStatus: target.requestStatus,
    studentStatus: target.studentStatus,
    decisionReason: target.decisionReason,
    submittedAt: target.submittedAt,
    documents: {
      front: summarize(target.documents.front),
      back: summarize(target.documents.back),
    },
    verificationNeverRan: target.verificationNeverRan,
    canUploadDocuments: canUploadDocuments(target.state, target.verificationNeverRan),
    canRetryVerification: canRetryVerification(target.state, target.verificationNeverRan),
  };
}

export type RecoveryDb = {
  query: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
};

function defaultDb(): Promise<DbPort> {
  return (async (): Promise<DbPort> => {
    const { getSql } = await import("../db.ts");
    const sql = await getSql();
    return { query: async (text, params = []) => sql.query(text, params) };
  })();
}

/**
 * Read-only recovery state, by status token (no session required) or by
 * signed-in user id. Exactly one of `token` / `userId` must be given.
 * Guessing another applicant's token returns 404, same as unknown.
 */
export async function getRecoveryState(
  input: { token?: string; userId?: string },
  deps: { db?: DbPort } = {},
): Promise<RecoveryStateResult> {
  if ((input.token && input.userId) || (!input.token && !input.userId)) {
    throw new RegistrationError(
      "INVALID_INPUT",
      400,
      "Recovery lookup needs exactly one of a status token or a signed-in session",
    );
  }
  const db = deps.db ?? (await defaultDb());
  const target = input.token
    ? await resolveByToken(db, input.token)
    : await resolveByUserId(db, input.userId as string);
  return targetToResult(target);
}

// ── Shared guards (run inside a transaction, request row locked) ───────────

/**
 * Re-check, inside the write transaction, that this request is still in a
 * recoverable state and that no other VERIFIED student holds the
 * applicant's (normalised) student ID. Also refuses when a DIFFERENT
 * request for the same user is already open (the one-open-per-user rule).
 * The request row is locked `FOR UPDATE` so two concurrent recoveries
 * serialise on it.
 */
async function guardRecoverableInTransaction(
  db: DbPort,
  target: RecoveryTarget,
  opts: { allowUpload: boolean; allowRetry: boolean },
): Promise<void> {
  const locked = (await db.query(
    `select id, status, ocr_json from verification_requests where id = $1 for update limit 1`,
    [target.verificationRequestId],
  )) as unknown as { id: string; status: string; ocr_json: unknown }[];
  if (locked.length === 0) {
    throw new RegistrationError(
      RECOVERY_NOT_FOUND,
      404,
      "No verification request found for this application",
    );
  }
  const currentStatus = String(locked[0].status);
  // Reload the documents + verdict marker INSIDE the guarded transaction
  // (Wave 1 fix 13): the `target` snapshot was loaded before the lock,
  // so a concurrent upload / verdict that landed in between would make
  // the guard decide on stale state. Fresh rows are the authority here.
  const freshDocs = (await db.query(
    `select side from id_documents where verification_request_id = $1`,
    [target.verificationRequestId],
  )) as unknown as { side: string }[];
  const hasFront = freshDocs.some((d) => d.side === "front");
  const hasBack = freshDocs.some((d) => d.side === "back");
  const verificationNeverRan = locked[0].ocr_json == null;
  const docsMissing = !hasFront || !hasBack;
  const docsComplete = !docsMissing;
  // Uploadable: failed requests, missing documents, or complete documents
  // with no verdict yet (idempotent re-upload — see `canUploadDocuments`).
  // Never while a retry is in flight: the running check owns those bytes.
  const uploadable =
    !target.retryInFlight &&
    (currentStatus === "verification_failed" ||
      ((currentStatus === "pending_review" || currentStatus === "manual_review") &&
        (docsMissing || verificationNeverRan)));
  const retryable =
    !target.retryInFlight &&
    (currentStatus === "verification_failed" ||
      ((currentStatus === "pending_review" || currentStatus === "manual_review") &&
        docsComplete &&
        verificationNeverRan));
  if (opts.allowUpload && !uploadable) {
    throw new RegistrationError(
      RECOVERY_NOT_ALLOWED,
      409,
      "This application cannot accept new ID documents in its current state",
    );
  }
  if (opts.allowRetry && !retryable) {
    throw new RegistrationError(
      RECOVERY_NOT_ALLOWED,
      409,
      "Verification cannot be retried for this application in its current state",
    );
  }
  if (target.studentStatus === "suspended") {
    throw new RegistrationError(
      RECOVERY_NOT_ALLOWED,
      409,
      "This account is suspended. Please contact the university admin.",
    );
  }
  if (target.studentStatus === "active") {
    throw new RegistrationError(
      RECOVERY_NOT_ALLOWED,
      409,
      "This account is already verified",
    );
  }
  const open = await db.query(
    `select id from verification_requests
      where user_id = $1 and id <> $2
        and status in ('pending_review', 'manual_review') limit 1`,
    [target.userId, target.verificationRequestId],
  );
  if (open.length > 0) {
    throw new RegistrationError(
      RECOVERY_NOT_ALLOWED,
      409,
      "Another verification request is already in progress for this account",
    );
  }
  // Duplicate-verified-ID guard: only a DIFFERENT active student blocks.
  // The applicant's own ID never blocks, and neither does any unverified
  // holder. The stored ID is normalised before comparing (the profile
  // keeps the registered original; only the comparison is normalised).
  const duplicates = await db.query(
    `select user_id from student_profiles
      where student_id = $1 and status = 'active' and user_id <> $2 limit 1`,
    [normalizeStudentId(target.studentId), target.userId],
  );
  if (duplicates.length > 0) {
    throw new RegistrationError(
      STUDENT_ID_TAKEN,
      409,
      "This student ID is already verified for another student",
    );
  }
}

async function writeAudit(
  db: DbPort,
  target: RecoveryTarget,
  action: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  await db.query(
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
     values ($1, $2, $1, 'verification_request', $3, $4::jsonb, $5)`,
    [
      target.userId,
      action,
      target.verificationRequestId,
      JSON.stringify(metadata),
      new Date().toISOString(),
    ],
  );
}

// ── Document re-upload ──────────────────────────────────────────────────────

export type RecoverDocumentsInput = {
  token?: string;
  userId?: string;
  front: IdImageInput;
  back: IdImageInput;
};

export type RecoverDocumentsResult = {
  userId: string;
  verificationRequestId: string;
  state: RecoveryState;
  status: "pending_review";
  documents: { side: "front" | "back"; sha256: string }[];
  /**
   * Present only when the caller supplied `runVerification`: the outcome
   * of the fresh verification attempt. `unavailable` means Gemini could
   * not run (503) — the documents ARE saved and the request stays
   * `pending_review`; the applicant can retry verification later. It is
   * never reported as a verification success.
   */
  verification?: {
    attempted: boolean;
    outcome: "decided" | "unavailable" | "not_attempted";
    decision?: VerificationDecisionResult & { verificationRequestId: string };
  };
};

export type RecoverDocumentsDeps = {
  db?: <T>(fn: (db: DbPort) => Promise<T>) => Promise<T>;
  storage?: StoragePort | null;
  rateLimiter?: RecoveryRateLimiter;
  runVerification?: RunVerificationFn;
};

/**
 * Re-upload front/back ID images for a partial or retryably-failed
 * registration, against the SAME request. Validates both images first
 * (magic bytes, <= 5 MB, front != back), then stores them under the same
 * deterministic keys and UPSERTs the `id_documents` rows — replacing a
 * failed upload never creates a duplicate row. A request that was
 * `verification_failed` returns to `pending_review` (its old reason is
 * preserved in the audit row, not on the request).
 *
 * @throws {RegistrationError} 404 `VERIFICATION_NOT_FOUND`, 409
 *   `RECOVERY_NOT_ALLOWED` / `STUDENT_ID_TAKEN`, 429
 *   `RECOVERY_RATE_LIMITED`, 400 on invalid images, 503
 *   `STORAGE_NOT_CONFIGURED` / `STORAGE_UPLOAD_FAILED`.
 */
export async function recoverDocuments(
  rawInput: RecoverDocumentsInput,
  deps: RecoverDocumentsDeps = {},
): Promise<RecoverDocumentsResult> {
  if ((rawInput.token && rawInput.userId) || (!rawInput.token && !rawInput.userId)) {
    throw new RegistrationError(
      "INVALID_INPUT",
      400,
      "Document recovery needs exactly one of a status token or a signed-in session",
    );
  }
  // Validate images BEFORE any database write, so a bad upload cannot
  // change request state. `uploadIdDocuments` is NOT reused here: it does
  // a plain INSERT, which would violate the unique (request, side) pair
  // on a re-upload. The upsert below is the idempotent replacement.
  const front = validateIdImage(rawInput.front);
  const back = validateIdImage(rawInput.back);
  if (front.sha256 === back.sha256) {
    throw new RegistrationError(
      ID_CARD_SAME_IMAGE,
      400,
      "The front and back images must be different photos",
    );
  }

  const run = deps.db ?? withTransaction;
  const rateLimiter = deps.rateLimiter ?? defaultRateLimiter;

  // 1. Resolve + guard in one transaction (request row locked).
  const target = await run(async (db) => {
    const resolved = rawInput.token
      ? await resolveByToken(db, rawInput.token)
      : await resolveByUserId(db, rawInput.userId as string);
    await guardRecoverableInTransaction(db, resolved, {
      allowUpload: true,
      allowRetry: false,
    });
    return resolved;
  });

  // 2. Rate-limit AFTER resolving (the key is the resolved user id).
  const limited = rateLimiter.check(target.userId);
  if (!limited.allowed) {
    throw new RegistrationError(
      RECOVERY_RATE_LIMITED,
      429,
      `Too many recovery attempts. Please try again in ${limited.retryAfterSeconds ?? 60} seconds.`,
    );
  }

  // 3. Store both images. A failure here writes NOTHING to the DB, so the
  // state stays PENDING_DOCUMENTS and the next attempt converges on the
  // same deterministic keys (a half-stored first side is simply
  // overwritten by the retry).
  const storage = deps.storage !== undefined ? deps.storage : await loadStorageForRecovery();
  if (!storage) {
    throw new RegistrationError(
      "STORAGE_NOT_CONFIGURED",
      503,
      "ID document storage is not configured yet",
    );
  }
  // Internal rows carry the storage key for the DB upsert below; the
  // public result maps them to side + hash only (Wave 1 fix 15).
  const stored: { side: "front" | "back"; storageKey: string; sha256: string }[] = [];
  try {
    for (const [side, checked, image] of [
      ["front", front, rawInput.front],
      ["back", back, rawInput.back],
    ] as const) {
      const key = `id-documents/${target.userId}/${target.verificationRequestId}/${side}`;
      const saved = await storage.save({
        key,
        bytes: image.bytes,
        mimeType: checked.mimeType,
      });
      stored.push({ side, storageKey: saved.key, sha256: checked.sha256 });
    }
  } catch (err) {
    if (err instanceof RegistrationError) throw err;
    throw new RegistrationError(
      STORAGE_UPLOAD_FAILED,
      503,
      "Could not save your ID photos. Your application is unchanged — please try uploading again.",
    );
  }

  // 4. Upsert the document rows + reopen a failed request, in one
  // transaction (guards re-checked under the lock first).
  const previousStatus = target.requestStatus;
  await run(async (db) => {
    await guardRecoverableInTransaction(db, target, {
      allowUpload: true,
      allowRetry: false,
    });
    const now = new Date().toISOString();
    for (const doc of stored) {
      const checked = doc.side === "front" ? front : back;
      await db.query(
        `insert into id_documents
           (id, user_id, verification_request_id, side, storage_key, content_type,
            byte_size, sha256_hex, uploaded_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         on conflict (verification_request_id, side) do update set
           storage_key = excluded.storage_key,
           content_type = excluded.content_type,
           byte_size = excluded.byte_size,
           sha256_hex = excluded.sha256_hex,
           uploaded_at = excluded.uploaded_at`,
        [
          randomUUID(),
          target.userId,
          target.verificationRequestId,
          doc.side,
          doc.storageKey,
          checked.mimeType,
          checked.sizeBytes,
          checked.sha256,
          now,
        ],
      );
    }
    if (previousStatus === "verification_failed") {
      await db.query(
        `update verification_requests set status = 'pending_review', decision_reason = null
          where id = $1`,
        [target.verificationRequestId],
      );
    }
    await writeAudit(db, target, "document_recovery.documents_uploaded", {
      verificationRequestId: target.verificationRequestId,
      previousRequestStatus: previousStatus,
      frontSha256Prefix: front.sha256.slice(0, 12),
      backSha256Prefix: back.sha256.slice(0, 12),
    });
  });

  const result: RecoverDocumentsResult = {
    userId: target.userId,
    verificationRequestId: target.verificationRequestId,
    state: "PENDING_REVIEW",
    status: "pending_review",
    // Storage keys stay server-side (Wave 1 fix 15): the browser gets
    // side + hash only — no client code used the keys.
    documents: stored.map((d) => ({ side: d.side, sha256: d.sha256 })),
  };

  // 5. Fresh verification attempt, when the caller supplied one. A Gemini
  // outage must NOT fail the upload: the documents are saved, the request
  // stays pending_review, and the outcome says so honestly.
  if (!deps.runVerification) {
    result.verification = { attempted: false, outcome: "not_attempted" };
    return result;
  }
  await run(async (db) => {
    await writeAudit(db, target, "document_recovery.verification_retry_started", {
      verificationRequestId: target.verificationRequestId,
    });
  });
  try {
    const decision = await deps.runVerification({
      verificationRequestId: target.verificationRequestId,
      userId: target.userId,
      registration: {
        fullName: target.fullName,
        // Normalised for the decision, like resubmit does; the profile
        // keeps the registered original untouched.
        studentId: normalizeStudentId(target.studentId),
        department: target.department ?? undefined,
        batch: target.batch ?? undefined,
      },
      front: rawInput.front,
      back: rawInput.back,
      frontSha256: front.sha256,
      backSha256: back.sha256,
    });
    await run(async (db) => {
      await writeAudit(db, target, "document_recovery.verification_retry_finished", {
        verificationRequestId: target.verificationRequestId,
        decision: decision.decision,
      });
    });
    result.verification = { attempted: true, outcome: "decided", decision };
    return result;
  } catch (err) {
    await run(async (db) => {
      await writeAudit(db, target, "document_recovery.verification_retry_failed", {
        verificationRequestId: target.verificationRequestId,
        error:
          err instanceof Error && (err as { code?: unknown }).code === "VERIFICATION_UNAVAILABLE"
            ? "VERIFICATION_UNAVAILABLE"
            : "verification_error",
      });
    }).catch(() => undefined);
    const unavailable =
      err instanceof Error &&
      (err as { code?: unknown }).code === "VERIFICATION_UNAVAILABLE";
    if (unavailable) {
      result.verification = { attempted: true, outcome: "unavailable" };
      return result;
    }
    throw err;
  }
}

/** Same fail-closed storage resolution as `register.server.ts`. */
async function loadStorageForRecovery(): Promise<StoragePort | null> {
  try {
    const { getStorage: resolveStorage } = await import("../storage.server.ts");
    const adapter = resolveStorage();
    return {
      save: async (input) => {
        const saved = await adapter.put(input.key, input.bytes, input.mimeType);
        return { key: saved.key };
      },
    };
  } catch {
    return null;
  }
}

// ── Verification retry (documents already complete) ─────────────────────────

export type RetryVerificationInput = {
  token?: string;
  userId?: string;
};

export type RetryVerificationResult = {
  userId: string;
  verificationRequestId: string;
  state: RecoveryState;
  verification: {
    attempted: boolean;
    outcome: "decided" | "not_attempted";
    decision?: VerificationDecisionResult & { verificationRequestId: string };
  };
};

export type RetryVerificationDeps = {
  db?: <T>(fn: (db: DbPort) => Promise<T>) => Promise<T>;
  rateLimiter?: RecoveryRateLimiter;
  /**
   * Verification runner supplied by the route layer. It re-reads the
   * STORED images itself (see `runStoredVerification`) — a retry never
   * takes image bytes from the client, so the hook takes no images.
   */
  runVerification?: (args: {
    verificationRequestId: string;
    userId: string;
    registration: { fullName: string; studentId: string; department?: string; batch?: string };
  }) => Promise<VerificationDecisionResult & { verificationRequestId: string }>;
};

/**
 * Re-run verification for a request whose documents are already complete
 * — the Gemini-503 case (request `pending_review`, `ocr_json` NULL) or a
 * `verification_failed` request. The hook receives the STORED images
 * re-read by the caller (see `runStoredVerification` below): the client
 * never supplies image bytes for a retry.
 *
 * @throws {RegistrationError} 404 `VERIFICATION_NOT_FOUND`, 409
 *   `RECOVERY_NOT_ALLOWED` (documents incomplete, or verification already
 *   ran / is with an admin), 429 `RECOVERY_RATE_LIMITED`, 503
 *   `VERIFICATION_UNAVAILABLE` when Gemini cannot run (state stays
 *   retryable).
 */
export async function retryVerification(
  rawInput: RetryVerificationInput,
  deps: RetryVerificationDeps = {},
): Promise<RetryVerificationResult> {
  if ((rawInput.token && rawInput.userId) || (!rawInput.token && !rawInput.userId)) {
    throw new RegistrationError(
      "INVALID_INPUT",
      400,
      "Verification retry needs exactly one of a status token or a signed-in session",
    );
  }
  const run = deps.db ?? withTransaction;
  const rateLimiter = deps.rateLimiter ?? defaultRateLimiter;

  const target = await run(async (db) => {
    const resolved = rawInput.token
      ? await resolveByToken(db, rawInput.token)
      : await resolveByUserId(db, rawInput.userId as string);
    await guardRecoverableInTransaction(db, resolved, {
      allowUpload: false,
      allowRetry: true,
    });
    return resolved;
  });

  const limited = rateLimiter.check(target.userId);
  if (!limited.allowed) {
    throw new RegistrationError(
      RECOVERY_RATE_LIMITED,
      429,
      `Too many recovery attempts. Please try again in ${limited.retryAfterSeconds ?? 60} seconds.`,
    );
  }

  if (!deps.runVerification) {
    return {
      userId: target.userId,
      verificationRequestId: target.verificationRequestId,
      state: target.state,
      verification: { attempted: false, outcome: "not_attempted" },
    };
  }

  // The retry needs the stored images; the hook is supplied by the route
  // layer (see `runStoredVerification`), which re-reads them from storage.
  // Re-check the guards under the lock immediately before running, so a
  // concurrent decision cannot be silently overwritten by a stale retry.
  await run(async (db) => {
    await guardRecoverableInTransaction(db, target, {
      allowUpload: false,
      allowRetry: true,
    });
    await writeAudit(db, target, "document_recovery.verification_retry_started", {
      verificationRequestId: target.verificationRequestId,
    });
  });
  try {
    const decision = await deps.runVerification({
      verificationRequestId: target.verificationRequestId,
      userId: target.userId,
      registration: {
        fullName: target.fullName,
        // Normalised for the decision; the profile keeps the original.
        studentId: normalizeStudentId(target.studentId),
        department: target.department ?? undefined,
        batch: target.batch ?? undefined,
      },
    });
    await run(async (db) => {
      await writeAudit(db, target, "document_recovery.verification_retry_finished", {
        verificationRequestId: target.verificationRequestId,
        decision: decision.decision,
      });
    });
    return {
      userId: target.userId,
      verificationRequestId: target.verificationRequestId,
      state: target.state,
      verification: { attempted: true, outcome: "decided", decision },
    };
  } catch (err) {
    await run(async (db) => {
      await writeAudit(db, target, "document_recovery.verification_retry_failed", {
        verificationRequestId: target.verificationRequestId,
        error:
          err instanceof Error && (err as { code?: unknown }).code === "VERIFICATION_UNAVAILABLE"
            ? "VERIFICATION_UNAVAILABLE"
            : "verification_error",
      });
    }).catch(() => undefined);
    // Gemini unavailable (or any hook failure) propagates: the state is
    // unchanged and stays retryable — the caller surfaces the 503, never
    // a false success.
    throw err;
  }
}

/**
 * Real verification runner for the route layer: re-reads BOTH stored ID
 * images server-side (never from client-supplied bytes/URLs), runs Gemini,
 * and records the decision in one transaction. Used as the
 * `runVerification` hook for `retryVerification` — and, with the
 * in-hand bytes, the same shape serves `recoverDocuments`.
 *
 * @throws `GeminiUnavailableError` (503 `VERIFICATION_UNAVAILABLE`) when
 *   Gemini cannot run; `RegistrationError` 404/409 when the stored
 *   documents are missing or the request is no longer retryable.
 */
export async function runStoredVerification(input: {
  verificationRequestId: string;
  userId: string;
  storage: import("../storage.server.ts").StorageAdapter;
  db?: DbPort;
}): Promise<VerificationDecisionResult & { verificationRequestId: string }> {
  const { analyzeIdCard, GeminiUnavailableError } = await import(
    "../verification/gemini.server.ts"
  );
  const { shouldRunGeminiVerification } = await import(
    "./verification-runner.server.ts"
  );
  const { decideAndRecordVerification } = await import(
    "../verification/verify-id.server.ts"
  );
  const db = input.db ?? (await defaultDb());
  const target = await loadTarget(db, input.verificationRequestId);
  if (target.userId !== input.userId) {
    throw new RegistrationError(
      RECOVERY_NOT_FOUND,
      404,
      "No verification request found for this application",
    );
  }
  // GATE (2026-11-29, owner decision): a recovery retry must NOT call
  // Gemini unless the flag is on AND consent was recorded with the
  // request. When the gate is closed the retry fails closed with
  // VERIFICATION_UNAVAILABLE — the request stays pending_review for
  // manual review, exactly as a Gemini outage would leave it. No
  // image is read from storage for Gemini in that case.
  if (!shouldRunGeminiVerification(target.geminiConsent)) {
    throw new GeminiUnavailableError(
      "Automated ID verification is not enabled for this application — it is queued for manual university review",
    );
  }
  if (!target.documents.front || !target.documents.back) {
    throw new RegistrationError(
      RECOVERY_NOT_ALLOWED,
      409,
      "Both ID documents must be uploaded before verification can run",
    );
  }
  const readSide = async (doc: RecoveryDocumentInfo): Promise<IdImageInput> => {
    const stored = await input.storage.get(doc.storageKey);
    return {
      bytes: Buffer.from(stored.body),
      mimeType: stored.contentType,
    };
  };
  const front = await readSide(target.documents.front);
  const back = await readSide(target.documents.back);
  const frontChecked = validateIdImage(front);
  const backChecked = validateIdImage(back);
  if (frontChecked.sha256 === backChecked.sha256) {
    throw new RegistrationError(
      ID_CARD_SAME_IMAGE,
      400,
      "The front and back images must be different photos",
    );
  }
  const { analysis } = await analyzeIdCard({
    frontBase64: front.bytes.toString("base64"),
    frontMimeType: frontChecked.mimeType,
    backBase64: back.bytes.toString("base64"),
    backMimeType: backChecked.mimeType,
  });
  return withTransaction(async (tx) =>
    decideAndRecordVerification(tx, {
      verificationRequestId: input.verificationRequestId,
      userId: input.userId,
      registration: {
        fullName: target.fullName,
        studentId: target.studentId,
        department: target.department,
        batch: target.batch,
      },
      gemini: analysis,
      frontSha256: frontChecked.sha256,
      backSha256: backChecked.sha256,
    }),
  );
}
