/**
 * Server-only admin review implementations (UniConnect).
 *
 * PLAIN async functions — NOT `createServerFn` wrappers. TanStack Start's
 * import protection forbids client code from importing ANY `.server.ts`
 * module (verified: `vite build` fails on the import), so the RPC wrappers
 * live in the client-safe `./review.functions.ts`, which dynamically
 * imports these implementations inside each server-function handler (the
 * same pattern as `src/lib/app-data/readiness.ts` importing
 * `./client.server.ts`). Nothing in this file may be imported by a
 * component; the thin client `@/lib/admin-review.ts` talks only to
 * `./review.functions.ts`.
 *
 * Every implementation here takes the already-authenticated `userId` and
 * calls `requireAdmin`, which reads the caller's role from the
 * `admin_roles` table in the database — never from a client flag or store.
 * A signed-in user with no `admin_roles` row gets 403 (`authMiddleware`
 * in the wrapper produces 401 with no session). A `platform_admin` sees
 * every application; a `university_moderator` sees only applications whose
 * profile university matches their `admin_roles.university`.
 *
 * ---------------------------------------------------------------------------
 * SCHEMA — the real tables, `migrations/0002_registration.sql` (backend
 * stream, uncommitted at the time this file was written). Column names below
 * are copied from that migration, not assumed.
 * ---------------------------------------------------------------------------
 * - verification_requests(id, user_id, status, decision_reason, ocr_json,
 *   confidence, submitted_at, decided_at, decided_by, activation_email_status,
 *   activation_email_error, activation_email_sent_at)
 *   — `ocr_json` / `confidence` are legacy Gemini columns, no longer
 *   written or read (Gemini removed 2026-11-29). `activation_email_*`
 *   records the outcome of the approval-email send (migration 0013);
 *   the column names are retained, but since the 2026-11-30 owner
 *   correction they record the plain APPROVAL email (approved + you can
 *   now log in — no token, no link, no code), not an activation email.
 * - student_profiles(user_id, full_name, phone, personal_email, university,
 *   department, batch, student_id, address,
 *   status pending_review|active|rejected|suspended, rejection_reason,
 *   activated_at, created_at, updated_at)
 * - id_documents(id, user_id, verification_request_id, side front|back,
 *   storage_key, content_type, byte_size, sha256_hex, uploaded_at)
 *   — bytes live in object storage (`@/lib/storage.server`); only the key
 *   lives in the DB. The storage adapter exposes NO byte read, only
 *   presigned URLs, so `getIdImageImpl` mints an expiring signed URL (R2)
 *   after the admin check + audit row. The local driver returns null by
 *   design ("serve them through an authenticated server route") — see the
 *   remaining-work note on `getIdImageImpl`.
 * - admin_reviews(id, verification_request_id, reviewer_id,
 *   decision approved|rejected|requested_resubmission, note, created_at)
 * - admin_roles(user_id, role platform_admin|university_moderator,
 *   university, granted_by, granted_at)
 * - audit_logs(id, actor_user_id, action, target_user_id, target_type,
 *   target_id, metadata jsonb, ip_address, user_agent, created_at)
 * - activation_tokens + activation_sessions (migration 0013): LEGACY,
 *   unused for students since the 2026-11-30 owner correction removed
 *   the student post-approval OTP/activation-link workflow. The tables
 *   are retained (no destructive drop) so no existing row breaks; no
 *   new student token is ever minted. Faculty activation does NOT use
 *   these tables (HMAC-signed stateless tokens, see
 *   `src/lib/faculty/activation.server.ts`).
 * - email: the REJECTION mail goes through the durable outbox
 *   (`@/lib/email-outbox.server`, `migrations/0003_email_outbox.sql`).
 *   `decideApplicationImpl` INSERTs the outbox row in the SAME single
 *   statement as the decision (one CTE = one transaction), so the email
 *   intent only lands if the decision commits, and a concurrent second
 *   decision (a no-op under the status guard) can never enqueue twice.
 *   The worker (`@/lib/email-worker.server`) drains the outbox — it is
 *   fired fire-and-forget after a rejection commits and can also be
 *   triggered manually by an admin (`drainEmailOutbox`). Delivery is
 *   claimed only on provider success; the log-only dev adapter never
 *   counts as delivered. The APPROVAL mail is sent DIRECTLY (not via the
 *   outbox) after the decision commits. It is a plain approval email —
 *   approved, you can now log in with your existing email and password
 *   (at most a plain login URL, no token, no code) — because there is
 *   no longer any activation token to carry. Its outcome is recorded in
 *   `verification_requests.activation_email_*` + an audit row, and an
 *   admin can resend it (`resendApprovalEmailImpl`).
 *
 * STUDENT LIFECYCLE (owner correction 2026-11-30, supersedes the
 * 2026-11-29 activation-link redesign): register (no OTP) -> admin
 * approves -> account IMMEDIATELY login-eligible (profile `active` +
 * `activated_at`, `"user"."emailVerified" = true`, all set by the
 * decision transaction itself) -> student logs in directly with the
 * email + password from registration. There is no activation link, no
 * activation OTP, no second step after approval. Rejection stays
 * terminal (D1). `pending_email_verification` / `active` request
 * statuses are legacy values for rows decided under the old workflow
 * (migration 0019 normalises them); no new transition into them exists.
 *
 *
 * BLOCKERS (state plainly — nothing here is live-verified):
 * - `migrations/0002_registration.sql` is uncommitted work from the backend
 *   stream; until it is applied, every function below fails at the DB.
 *   The same applies to `migrations/0003_email_outbox.sql` (outbox table).
 * - No `admin_roles` row exists for anyone, so nobody can approve anything
 *   until an admin is bootstrapped/seeded by the backend stream.
 * - The atomicity contract ("decision + audit row + profile flip in ONE
 *   transaction") is met with a single-statement CTE: one Postgres
 *   statement is implicitly one transaction, and the `WHERE status IN
 *   ('pending_review','manual_review')` guard makes a concurrent second
 *   decision a no-op that is reported as ALREADY_DECIDED.
 */

import { getSql } from "@/lib/db";
import { buildDecisionEmailInput, resolvePublicBaseUrl } from "@/lib/email-outbox.server";
import { getEmail, type EmailMessage } from "@/lib/email.server";
import { ID_IMAGE_URL_TTL_SECONDS } from "@/lib/storage.server";
import {
  decisionToStatus,
  isAdminRole,
  isTerminalStatus,
  isValidAdminScope,
  validateClaim,
  validateDecision,
  type AdminRole,
  type ClaimApplicationInput,
  type DecideApplicationInput,
  type GetApplicationInput,
  type GetAuditLogInput,
  type GetIdImageInput,
  type GetReviewQueueInput,
  type ReviewStatus,
} from "./review-decisions";

export type { AdminRole, ReviewDecision, ReviewStatus } from "./review-decisions";
export type {
  ClaimApplicationInput,
  DecideApplicationInput,
  GetApplicationInput,
  GetAuditLogInput,
  GetIdImageInput,
  GetReviewQueueInput,
} from "./review-decisions";

/** JSON value as stored in jsonb columns — the only shape that may cross the RPC boundary. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

/** 403 — the caller is signed in but holds no admin role. */
export class AdminForbiddenError extends Error {
  readonly status = 403;
  constructor() {
    super("Forbidden: an admin role is required.");
    this.name = "AdminForbiddenError";
  }
}

/**
 * 500 — the required `Cache-Control: no-store, private` header could not
 * be set on an ID-image response. Fail closed: the request errors and no
 * signed URL / bytes are returned. (Same pattern as the student's
 * `StudentImageHeaderError` in `@/lib/registration/student-images.server`.)
 */
export class AdminImageHeaderError extends Error {
  readonly status = 500;
  readonly code = "HEADER_UNAVAILABLE";
  constructor() {
    super("HEADER_UNAVAILABLE: response header could not be set.");
    this.name = "AdminImageHeaderError";
  }
}

/** Read the caller's admin role from the DB. Throws 403 when there is none. */
export async function requireAdmin(
  userId: string,
): Promise<{ role: AdminRole; university: string | null }> {
  const sql = await getSql();
  const rows = await sql<{ role: string; university: string | null }>`
    select role, university from admin_roles where user_id = ${userId} limit 1
  `;
  const row = rows[0];
  if (!row || !isAdminRole(row.role)) throw new AdminForbiddenError();
  const university = row.university ?? null;
  // Defence in depth (the `admin_roles` CHECK constraint already forbids
  // a moderator without a university): a moderator with NULL university
  // would otherwise read as unscoped in every scope check below, so the
  // row is rejected outright instead of treated as "sees everything".
  if (!isValidAdminScope(row.role, university)) throw new AdminForbiddenError();
  return { role: row.role, university };
}

/* ------------------------------------------------------------------ types */

export interface ReviewQueueItem {
  id: string;
  userId: string;
  status: ReviewStatus;
  submittedAt: string;
  decidedAt: string | null;
  name: string | null;
  email: string | null;
  phone: string | null;
  university: string | null;
  department: string | null;
  batch: string | null;
  studentId: string | null;
}

export interface ReviewQueueCounts {
  pending: number;
  inReview: number;
  approved: number;
  rejected: number;
  total: number;
}

export interface ReviewQueueResult {
  items: ReviewQueueItem[];
  counts: ReviewQueueCounts;
  page: number;
  pageSize: number;
  total: number;
}

export interface IdDocumentRef {
  fileId: string;
  side: "front" | "back";
  contentType: string | null;
  createdAt: string | null;
}

export interface AdminReviewEntry {
  id: string;
  reviewerId: string | null;
  decision: string | null;
  reason: string | null;
  createdAt: string | null;
}

export interface ApplicationDetail {
  id: string;
  userId: string;
  status: ReviewStatus;
  decisionReason: string | null;
  submittedAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  name: string | null;
  email: string | null;
  phone: string | null;
  university: string | null;
  department: string | null;
  batch: string | null;
  studentId: string | null;
  address: string | null;
  profileStatus: string | null;
  /**
   * Whether the applicant's email is verified. Since the 2026-11-30
   * owner correction this is set to true by the approval decision
   * itself (the account becomes login-eligible immediately on
   * approval); there is no separate activation step any more.
   */
  emailVerified: boolean;
  /**
   * Approval-email delivery state for an approved application
   * (migration 0013 columns, retained name): 'sent' | 'failed' | null
   * (never attempted). The admin panel displays a failure clearly with
   * a Resend action. Since the 2026-11-30 owner correction this records
   * the plain approval email (approved + you can now log in), not an
   * activation-link email.
   */
  activationEmailStatus: "sent" | "failed" | null;
  /** The provider error from the last approval-email attempt (truncated), if any. */
  activationEmailError: string | null;
  /** When the last approval-email attempt was made, if any. */
  activationEmailSentAt: string | null;
  documents: { front: IdDocumentRef | null; back: IdDocumentRef | null };
  reviews: AdminReviewEntry[];
}

export interface IdImageResult {
  fileId: string;
  contentType: string;
  /**
   * Expiring capability URL minted AFTER the admin check (the audit row
   * is written only after a URL is successfully minted, so a failed
   * serve is never logged as a view), or null when the configured
   * storage driver cannot mint one (the local driver returns null by
   * design — use `getIdImageBytesImpl` instead, which streams the bytes
   * through this same admin check). Never a public URL, never stored.
   */
  signedUrl: string | null;
  expiresInSeconds: number | null;
  unavailableReason: string | null;
}

/**
 * Raw ID image bytes for drivers that cannot mint a signed URL (local
 * dev). The bytes are base64 over the authenticated RPC — the caller
 * renders them as a data URL and must discard them after
 * `expiresInSeconds` (same 15-minute semantics as a signed URL).
 * `Cache-Control: no-store, private` is set on the response.
 */
export interface IdImageBytesResult {
  fileId: string;
  contentType: string;
  base64: string;
  expiresInSeconds: number;
}

export interface DecideResult {
  applicationId: string;
  status: ReviewStatus;
  /**
   * APPROVED: true when the approval email was accepted by the provider
   * (the student is told they can now log in with their existing email
   * and password). False when the send failed — the approval still
   * stands; the failure is recorded in `activation_email_*` + an audit
   * row and the admin panel offers Resend. REJECTED: true when the
   * rejection email was enqueued in the durable outbox (delivery is
   * claimed only on provider success).
   */
  emailSent: boolean;
  /** The provider error when the approval email could not be sent, else null. */
  emailError: string | null;
  /** Honest delivery note: sent / queued for the worker, never "sent" before the provider accepts it. */
  emailPendingReason: string | null;
}

export interface ResendApprovalEmailResult {
  applicationId: string;
  status: ReviewStatus;
  /** True when the approval email was accepted by the provider. */
  emailSent: boolean;
  /** The provider error when the approval email could not be sent, else null. */
  emailError: string | null;
}

export interface DrainOutboxResult {
  claimed: number;
  sent: number;
  failed: number;
  logOnlyNotDelivered: number;
}

export interface AuditLogEntry {
  id: string;
  actorId: string | null;
  action: string;
  targetUserId: string | null;
  targetType: string | null;
  targetId: string | null;
  metadata: JsonValue | null;
  createdAt: string | null;
}

export interface AdminAccess {
  isAdmin: true;
  role: AdminRole;
  university: string | null;
}

/* ------------------------------------------------------------ helpers */

const PAGE_SIZE = 20;

function toIso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return String(value);
}

function toNumberOrNull(value: unknown): number | null {
  if (value == null) return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Set `Cache-Control: no-store, private` on the ID-image response, failing
 * closed: when the header cannot be set (no request context, framework
 * error) the request errors with a typed 500 and no URL / bytes are
 * returned — the header is never best-effort. (Same fail-closed pattern
 * as the student's `StudentImageHeaderError`.)
 */
async function setNoStoreHeader(): Promise<void> {
  try {
    const { setResponseHeader } = await import("@tanstack/react-start/server");
    setResponseHeader("Cache-Control", "no-store, private");
  } catch {
    throw new AdminImageHeaderError();
  }
}

/**
 * Extra WHERE fragments shared by the queue list / count queries. The
 * moderator scope (`sp.university = $n`) applies to every read so a
 * university moderator can never list, open, or decide another university's
 * applications through these functions.
 */
function scopeWhere(
  admin: { role: AdminRole; university: string | null },
  status: ReviewStatus | "all",
  q: string,
): { text: string; params: unknown[] } {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (admin.role === "university_moderator" && admin.university) {
    params.push(admin.university);
    conditions.push(`sp.university = $${params.length}`);
  }
  if (status !== "all") {
    params.push(status);
    conditions.push(`vr.status = $${params.length}`);
  }
  if (q) {
    params.push(`%${q}%`);
    const p = params.length;
    conditions.push(
      `(sp.full_name ilike $${p} or sp.student_id ilike $${p} or sp.personal_email ilike $${p} or sp.department ilike $${p})`,
    );
  }
  return { text: conditions.length ? `where ${conditions.join(" and ")}` : "", params };
}

/* ------------------------------------------------------- implementations */

export async function checkAdminAccessImpl(userId: string): Promise<AdminAccess> {
  const admin = await requireAdmin(userId);
  return { isAdmin: true, role: admin.role, university: admin.university };
}

export async function getReviewQueueImpl(
  input: GetReviewQueueInput,
  userId: string,
): Promise<ReviewQueueResult> {
  const admin = await requireAdmin(userId);
  const sql = await getSql();
  const { text: where, params } = scopeWhere(admin, input.status, input.q);
  const offset = (input.page - 1) * PAGE_SIZE;

  const rows = await sql.query<Record<string, unknown>>(
    `select vr.id, vr.user_id, vr.status, vr.submitted_at, vr.decided_at,
            sp.full_name as name, sp.personal_email as email, sp.phone, sp.university,
            sp.department, sp.batch, sp.student_id
     from verification_requests vr
     left join student_profiles sp on sp.user_id = vr.user_id
     ${where}
     order by case vr.status when 'pending_review' then 0 when 'manual_review' then 1 else 2 end,
              vr.submitted_at desc
     limit $${params.length + 1} offset $${params.length + 2}`,
    [...params, PAGE_SIZE, offset],
  );
  const totalRows = await sql.query<{ total: number }>(
    `select count(*)::int as total
     from verification_requests vr
     left join student_profiles sp on sp.user_id = vr.user_id
     ${where}`,
    params,
  );
  // Metrics ignore the status/search filter (they describe the whole
  // queue the caller may see) but keep the moderator university scope.
  const scopeOnly = scopeWhere(admin, "all", "");
  const countRows = await sql.query<{ status: string; n: number }>(
    `select vr.status, count(*)::int as n
     from verification_requests vr
     left join student_profiles sp on sp.user_id = vr.user_id
     ${scopeOnly.text}
     group by vr.status`,
    scopeOnly.params,
  );
  const byStatus = new Map(countRows.map((r) => [r.status, r.n]));
  const counts: ReviewQueueCounts = {
    pending: byStatus.get("pending_review") ?? 0,
    inReview: byStatus.get("manual_review") ?? 0,
    approved: (byStatus.get("approved") ?? 0) + (byStatus.get("auto_verified") ?? 0),
    rejected: byStatus.get("rejected") ?? 0,
    total: [...byStatus.values()].reduce((a, b) => a + b, 0),
  };

  const items: ReviewQueueItem[] = rows.map((r) => ({
    id: String(r.id),
    userId: String(r.user_id),
    status: r.status as ReviewStatus,
    submittedAt: toIso(r.submitted_at) ?? "",
    decidedAt: toIso(r.decided_at),
    name: (r.name as string | null) ?? null,
    email: (r.email as string | null) ?? null,
    phone: (r.phone as string | null) ?? null,
    university: (r.university as string | null) ?? null,
    department: (r.department as string | null) ?? null,
    batch: (r.batch as string | null) ?? null,
    studentId: (r.student_id as string | null) ?? null,
  }));
  return {
    items,
    counts,
    page: input.page,
    pageSize: PAGE_SIZE,
    total: totalRows[0]?.total ?? 0,
  };
}

export async function getApplicationImpl(
  input: GetApplicationInput,
  userId: string,
): Promise<ApplicationDetail> {
  const admin = await requireAdmin(userId);
  const id = input.id;
  const sql = await getSql();
  const params: unknown[] = [id];
  const scope =
    admin.role === "university_moderator" && admin.university
      ? ` and sp.university = $2`
      : "";
  if (scope) params.push(admin.university);
  const rows = await sql.query<Record<string, unknown>>(
    `select vr.id, vr.user_id, vr.status, vr.decision_reason,
            vr.submitted_at, vr.decided_at, vr.decided_by,
            vr.activation_email_status, vr.activation_email_error,
            vr.activation_email_sent_at,
            sp.full_name as name, sp.personal_email as email, sp.phone, sp.university,
            sp.department, sp.batch, sp.student_id, sp.address, sp.status as profile_status,
            u."emailVerified" as email_verified
     from verification_requests vr
     left join student_profiles sp on sp.user_id = vr.user_id
     left join "user" u on u.id = vr.user_id
     where vr.id = $1${scope}`,
    params,
  );
  const row = rows[0];
  if (!row) throw new Error("NOT_FOUND: application not found.");
  const docs = await sql.query<Record<string, unknown>>(
    `select id, side, content_type, uploaded_at from id_documents
     where verification_request_id = $1 order by uploaded_at asc`,
    [id],
  );
  const bySide = new Map(
    docs.map((d) => [
      String(d.side),
      {
        fileId: String(d.id),
        side: String(d.side) as "front" | "back",
        contentType: (d.content_type as string | null) ?? null,
        createdAt: toIso(d.uploaded_at),
      } satisfies IdDocumentRef,
    ]),
  );
  const reviews = await sql.query<Record<string, unknown>>(
    `select id, reviewer_id, decision, note as reason, created_at from admin_reviews
     where verification_request_id = $1 order by created_at desc`,
    [id],
  );
  const activationEmailStatusRaw = (row.activation_email_status as string | null) ?? null;
  const activationEmailStatus: "sent" | "failed" | null =
    activationEmailStatusRaw === "sent" || activationEmailStatusRaw === "failed"
      ? activationEmailStatusRaw
      : null;
  return {
    id: String(row.id),
    userId: String(row.user_id),
    status: row.status as ReviewStatus,
    decisionReason: (row.decision_reason as string | null) ?? null,
    submittedAt: toIso(row.submitted_at) ?? "",
    decidedAt: toIso(row.decided_at),
    decidedBy: (row.decided_by as string | null) ?? null,
    name: (row.name as string | null) ?? null,
    email: (row.email as string | null) ?? null,
    phone: (row.phone as string | null) ?? null,
    university: (row.university as string | null) ?? null,
    department: (row.department as string | null) ?? null,
    batch: (row.batch as string | null) ?? null,
    studentId: (row.student_id as string | null) ?? null,
    address: (row.address as string | null) ?? null,
    profileStatus: (row.profile_status as string | null) ?? null,
    // Only an explicit true counts as verified; a missing user row
    // (NULL from the left join) reads as unverified.
    emailVerified: row.email_verified === true,
    activationEmailStatus,
    activationEmailError: (row.activation_email_error as string | null) ?? null,
    activationEmailSentAt: toIso(row.activation_email_sent_at),
    documents: {
      front: bySide.get("front") ?? null,
      back: bySide.get("back") ?? null,
    },
    reviews: reviews.map((r) => ({
      id: String(r.id),
      reviewerId: (r.reviewer_id as string | null) ?? null,
      decision: (r.decision as string | null) ?? null,
      reason: (r.reason as string | null) ?? null,
      createdAt: toIso(r.created_at),
    })),
  };
}

export async function getIdImageImpl(
  input: GetIdImageInput,
  userId: string,
): Promise<IdImageResult> {
  const admin = await requireAdmin(userId);
  const id = input.id;
  const side = input.side;
  // No-store on the wire: the image reference must never be cached by the
  // browser or any intermediary. (True raw-byte streaming with these
  // headers needs a dedicated authenticated server route — see below.)
  // Fail closed when the header cannot be set (typed 500, no URL).
  await setNoStoreHeader();
  const sql = await getSql();
  const scope =
    admin.role === "university_moderator" && admin.university
      ? ` and sp.university = $3`
      : "";
  const scopeParams = scope ? [admin.university] : [];
  const rows = await sql.query<Record<string, unknown>>(
    `select d.id, d.storage_key, d.content_type, vr.user_id
     from id_documents d
     join verification_requests vr on vr.id = d.verification_request_id
     left join student_profiles sp on sp.user_id = vr.user_id
     where d.verification_request_id = $1 and d.side = $2${scope}`,
    [id, side, ...scopeParams],
  );
  const row = rows[0];
  if (!row) throw new Error("NOT_FOUND: ID image not found for this application.");
  const fileId = String(row.id);
  const storageKey = String(row.storage_key);
  const contentType = (row.content_type as string | null) ?? "image/jpeg";
  // The storage adapter has no byte read — only presigned URLs. Mint one
  // (R2: SigV4 URL, 15 min). The local driver returns null BY DESIGN and
  // its own docs say to serve local files through an authenticated server
  // route instead — that route is the remaining work for local viewing.
  // A presigned URL is a short-lived capability, not a public URL: it is
  // minted only after the admin check, and expires on its own. The mint
  // runs FIRST: a URL that was never minted (storage down, driver cannot
  // mint) is a failed serve and must not be logged as a view, so the
  // audit row below is written only when a URL exists.
  let signedUrl: string | null = null;
  let unavailableReason: string | null = null;
  try {
    const { getStorage } = await import("@/lib/storage.server");
    signedUrl = await getStorage().getSignedUrl(storageKey, ID_IMAGE_URL_TTL_SECONDS);
  } catch (err) {
    unavailableReason =
      err instanceof Error ? err.message : "Storage is not configured.";
  }
  if (!signedUrl && !unavailableReason) {
    unavailableReason =
      "This deployment's storage driver cannot mint image URLs (the local " +
      "driver returns none by design). Use the authenticated image-bytes " +
      "endpoint instead — it streams the same image after the same admin " +
      "check and audit row.";
  }
  if (!signedUrl) {
    return {
      fileId,
      contentType,
      signedUrl: null,
      expiresInSeconds: null,
      unavailableReason,
    };
  }
  // The view itself is audited — only now that the URL exists. If the
  // audit write fails, the image is refused rather than served unlogged.
  await sql.query(
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
     values ($1, 'ID_IMAGE_VIEWED', $2, 'verification_request', $3, $4::jsonb, now())`,
    [
      userId,
      (row.user_id as string | null) ?? null,
      id,
      JSON.stringify({ side, file_id: fileId }),
    ],
  );
  return {
    fileId,
    contentType,
    signedUrl,
    expiresInSeconds: ID_IMAGE_URL_TTL_SECONDS,
    unavailableReason,
  };
}

/**
 * Stream one ID image's bytes through the authenticated RPC, for storage
 * drivers that cannot mint a signed URL (the local dev driver). Same
 * guarantees as `getIdImageImpl`: admin role from `admin_roles`,
 * university-moderator scope, `Cache-Control: no-store, private`, and the
 * same 15-minute expiry semantics — the caller must discard the bytes
 * after `expiresInSeconds` and never persist, cache, or share them. Bytes
 * are base64 over the RPC (images are capped at 5 MiB at upload). The
 * bytes are fetched FIRST and the `ID_IMAGE_VIEWED` audit row is written
 * only after the fetch succeeds, so a failed serve is never logged as a
 * view; a failed audit write still refuses the bytes (never served
 * unlogged).
 */
export async function getIdImageBytesImpl(
  input: GetIdImageInput,
  userId: string,
): Promise<IdImageBytesResult> {
  const admin = await requireAdmin(userId);
  const id = input.id;
  const side = input.side;
  await setNoStoreHeader();
  const sql = await getSql();
  const scope =
    admin.role === "university_moderator" && admin.university
      ? ` and sp.university = $3`
      : "";
  const scopeParams = scope ? [admin.university] : [];
  const rows = await sql.query<Record<string, unknown>>(
    `select d.id, d.storage_key, d.content_type, vr.user_id
     from id_documents d
     join verification_requests vr on vr.id = d.verification_request_id
     left join student_profiles sp on sp.user_id = vr.user_id
     where d.verification_request_id = $1 and d.side = $2${scope}`,
    [id, side, ...scopeParams],
  );
  const row = rows[0];
  if (!row) throw new Error("NOT_FOUND: ID image not found for this application.");
  const fileId = String(row.id);
  const storageKey = String(row.storage_key);
  const contentType = (row.content_type as string | null) ?? "image/jpeg";
  // Fetch the bytes FIRST: a failed fetch is a failed serve and must not
  // be logged as a view. Only a successful fetch earns the audit row.
  const { getStorage } = await import("@/lib/storage.server");
  const { body, contentType: storedType } = await getStorage().get(storageKey);
  // The view is audited only now that the bytes exist. If the audit write
  // fails, the bytes are refused rather than served unlogged.
  await sql.query(
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
     values ($1, 'ID_IMAGE_VIEWED', $2, 'verification_request', $3, $4::jsonb, now())`,
    [
      userId,
      (row.user_id as string | null) ?? null,
      id,
      JSON.stringify({ side, file_id: fileId, via: "bytes" }),
    ],
  );
  return {
    fileId,
    contentType: storedType || contentType,
    base64: Buffer.from(body).toString("base64"),
    expiresInSeconds: ID_IMAGE_URL_TTL_SECONDS,
  };
}

/**
 * Build the plain approval email for an approved student (owner
 * correction 2026-11-30 — supersedes the 2026-11-29 activation-link
 * email). The message says the application was approved and the student
 * can now log in with the email and password they registered with. It
 * carries NO token, NO code, NO activation link — at most a plain login
 * URL (no query string). There is no second step after approval.
 */
function buildApprovalEmailMessage(input: {
  name: string | null;
  loginUrl: string | null;
}): EmailMessage {
  const greeting = input.name ? `Dear ${input.name},` : "Dear student,";
  const loginLine = input.loginUrl
    ? `Log in here: ${input.loginUrl}\n\n`
    : "";
  const text =
    `${greeting}\n\n` +
    `Your UniConnect application has been approved. You can now log in to UniConnect ` +
    `with the email and password you registered with.\n\n` +
    loginLine +
    `If you did not apply to UniConnect, ignore this email.\n\n` +
    `— UniConnect, Metropolitan University`;
  return {
    to: "",
    subject: "Your UniConnect application was approved — you can now log in",
    text,
    html:
      `<p>${greeting}</p>` +
      `<p>Your UniConnect application has been approved. You can now log in to UniConnect ` +
      `with the email and password you registered with.</p>` +
      (input.loginUrl
        ? `<p><a href="${input.loginUrl}">Log in to UniConnect</a></p>`
        : "") +
      `<p>If you did not apply to UniConnect, ignore this email.</p>` +
      `<p>— UniConnect, Metropolitan University</p>`,
  };
}

/**
 * Record an approval-email attempt (success or failure) in
 * `verification_requests.activation_email_*` + an audit row, so the
 * Admin panel can display the failure clearly and offer Resend. The
 * error is truncated (500 chars) and never contains a token. Called
 * AFTER the send attempt — never before — so the recorded state is
 * always the outcome of a real attempt. (The `activation_email_*`
 * column names are retained from migration 0013; since the 2026-11-30
 * owner correction they record the plain approval email, not an
 * activation-link email.)
 */
async function recordApprovalEmailOutcome(
  sql: Awaited<ReturnType<typeof getSql>>,
  input: {
    verificationRequestId: string;
    adminUserId: string;
    studentUserId: string;
    status: "sent" | "failed";
    error: string | null;
    auditAction: string;
  },
): Promise<void> {
  const truncated = input.error ? input.error.slice(0, 500) : null;
  await sql.query(
    `update verification_requests
        set activation_email_status = $2, activation_email_error = $3,
            activation_email_sent_at = now()
      where id = $1`,
    [input.verificationRequestId, input.status, truncated],
  );
  await sql.query(
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
     values ($1, $2, $3, 'verification_request', $4, $5::jsonb, now())`,
    [
      input.adminUserId,
      input.auditAction,
      input.studentUserId,
      input.verificationRequestId,
      JSON.stringify({
        approvalEmailStatus: input.status,
        ...(truncated ? { error: truncated } : {}),
      }),
    ],
  );
}

/**
 * Send the approval email DIRECTLY (not via the outbox) after an
 * approval commits, and record the outcome. The approval stands even
 * when the send fails — the failure is recorded + audited and the
 * admin panel offers Resend Approval Email. Returns `{ sent, error }`
 * honestly; never throws for a mail failure (a throw would make the
 * caller report the decision itself as failed).
 *
 * The email is plain: approved + you can now log in with your existing
 * email and password. No token is minted, no link with a token is
 * built, no code is sent. At most a plain login URL is included.
 */
async function sendApprovalEmail(
  input: {
    adminUserId: string;
    verificationRequestId: string;
    studentUserId: string;
    name: string | null;
    recipient: string;
    /** Audit action for this send: 'approval_email.sent' / 'approval_email.failed' on decide, 'approval_email.resent' on resend. */
    auditActionSent: string;
    auditActionFailed: string;
  },
): Promise<{ sent: boolean; error: string | null }> {
  const sql = await getSql();
  const baseUrl = resolvePublicBaseUrl();
  // No public base URL: the email can still be sent (it does not
  // depend on a link), but the login URL is omitted. The send is
  // attempted either way — the failure path below covers a missing
  // provider, and the recorded outcome stays honest.
  const loginUrl = baseUrl ? `${baseUrl.replace(/\/$/, "")}/login` : null;
  const message = buildApprovalEmailMessage({
    name: input.name,
    loginUrl,
  });
  message.to = input.recipient;
  let adapter: Awaited<ReturnType<typeof getEmail>> | null = null;
  try {
    adapter = getEmail();
  } catch {
    adapter = null;
  }
  if (!adapter) {
    const error = "Email delivery is not configured, so the approval email could not be sent.";
    await recordApprovalEmailOutcome(sql, {
      verificationRequestId: input.verificationRequestId,
      adminUserId: input.adminUserId,
      studentUserId: input.studentUserId,
      status: "failed",
      error,
      auditAction: input.auditActionFailed,
    });
    return { sent: false, error };
  }
  try {
    await adapter.send(message);
  } catch (err) {
    const raw = err instanceof Error ? err.message : "Unknown email error";
    // The provider error may contain a 6-digit run (a code) — redact it
    // the same way the email adapter sanitises errors.
    const error = raw.replace(/\d{6}/g, "******");
    console.error(
      `[review] approval email send failed for request ${input.verificationRequestId}: ${error}`,
    );
    await recordApprovalEmailOutcome(sql, {
      verificationRequestId: input.verificationRequestId,
      adminUserId: input.adminUserId,
      studentUserId: input.studentUserId,
      status: "failed",
      error,
      auditAction: input.auditActionFailed,
    });
    return { sent: false, error };
  }
  await recordApprovalEmailOutcome(sql, {
    verificationRequestId: input.verificationRequestId,
    adminUserId: input.adminUserId,
    studentUserId: input.studentUserId,
    status: "sent",
    error: null,
    auditAction: input.auditActionSent,
  });
  return { sent: true, error: null };
}

export async function decideApplicationImpl(
  input: DecideApplicationInput,
  userId: string,
  opts: { waitUntil?: import("@/lib/email-worker.server").WaitUntilFn | null } = {},
): Promise<DecideResult> {
  const admin = await requireAdmin(userId);
  const id = input.id;
  const decision = input.decision;
  const reason = input.reason;
  const sql = await getSql();
  const current = await sql.query<Record<string, unknown>>(
    `select vr.id, vr.user_id, vr.status, sp.personal_email as email,
            sp.full_name as name, sp.university
     from verification_requests vr
     left join student_profiles sp on sp.user_id = vr.user_id
     where vr.id = $1`,
    [id],
  );
  const row = current[0];
  if (!row) throw new Error("NOT_FOUND: application not found.");
  // Moderator scope is enforced here too — a moderator deciding another
  // university's application must fail even if they guessed its id.
  if (
    admin.role === "university_moderator" &&
    admin.university &&
    (row.university as string | null) !== admin.university
  ) {
    throw new AdminForbiddenError();
  }
  const validation = validateDecision(row.status, decision, reason);
  if (!validation.ok) throw new Error(`${validation.code}: ${validation.error}`);
  const nextStatus = decisionToStatus(decision);
  const trimmedReason = reason.trim();
  const metadata = JSON.stringify({
    decision,
    reason: trimmedReason || null,
    previousStatus: row.status,
  });
  // ONE statement = ONE transaction: decide the request, record the human
  // decision trail (admin_reviews), write the audit row, flip the
  // applicant's profile, and enqueue the REJECTION email in the durable
  // outbox (reject only — the approval email is sent directly after
  // commit). On APPROVE (owner correction 2026-11-30, superseding the
  // 2026-11-29 activation-link workflow) the decision itself makes the
  // account login-eligible: the profile flips to `active` with
  // `activated_at = now()` (guarded on the profile still being
  // `pending_review`) AND `"user"."emailVerified"` becomes true, in the
  // SAME statement. There is no activation token, no activation link,
  // and no second step: the student logs in directly with the email +
  // password from registration. The two gates that enforce the rest of
  // the lifecycle are unchanged — Better Auth
  // `requireEmailVerification: true` denies sign-in while the email is
  // unverified, and the session gate admits only profile status
  // `active` — so pending / rejected students still cannot sign in or
  // reach student functionality. On REJECT the profile flips to
  // `rejected` (+ `rejection_reason`) and the applicant's sessions are
  // revoked (a rejected applicant keeps no live session — there is no
  // admin suspend operation; this is reject-only). The outbox INSERT
  // selects from `decided`, so it only lands if the decision commits,
  // and the status guard makes a concurrent second decision a no-op
  // that can never enqueue twice. No email is sent inline for a
  // rejection either: the request never waits on, or fails because of,
  // a mail provider. The worker is fired fire-and-forget AFTER a
  // rejection commits (see below).
  const email =
    decision === "REJECTED"
      ? buildDecisionEmailInput({
          verificationRequestId: id,
          name: (row.name as string | null) ?? null,
          decision,
          reason: trimmedReason,
        })
      : null;
  const recipient = (row.email as string | null) ?? null;
  const decided = await sql.query<Record<string, unknown>>(
    `with decided as (
       update verification_requests
       set status = $2, decision_reason = $3, decided_at = now(), decided_by = $4
       where id = $1 and status in ('pending_review', 'manual_review')
       returning id, user_id, status
     ),
     review as (
       insert into admin_reviews (verification_request_id, reviewer_id, decision, note)
       select id, $4, $2, $3 from decided
       returning id
     ),
     audit as (
       insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       select $4, $5, user_id, 'verification_request', id, $6::jsonb, now()
       from decided
       returning id
     ),
     outbox as (
       insert into email_outbox (recipient, subject, purpose, template, template_data, verification_request_id)
       select $7::text, $8::text, $9::text, $10::text, $11::jsonb, id from decided
       where $7 is not null and $2 = 'rejected'
       returning id
     ),
     email_audit as (
       insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       select $4, 'EMAIL_OUTBOX_ENQUEUED', user_id, 'verification_request', id, $12::jsonb, now()
       from decided
       where $7 is not null and $2 = 'rejected'
       returning id
     ),
     profile as (
       update student_profiles
       set status = case when $2 = 'rejected' then 'rejected'
                         when $2 = 'approved' and status = 'pending_review' then 'active'
                         else status end,
           activated_at = case when $2 = 'approved' and status = 'pending_review' then now() else activated_at end,
           rejection_reason = case when $2 = 'approved' then null else $3 end,
           updated_at = now()
       where user_id = (select user_id from decided)
       returning user_id
     ),
     user_verified as (
       update "user"
       set "emailVerified" = true
       where id = (select user_id from decided) and $2 = 'approved'
       returning id
     ),
     sessions_revoked as (
       delete from "session"
       where "userId" = (select user_id from decided) and $2 = 'rejected'
       returning "id"
     )
     select id, user_id, status from decided`,
    [
      id,
      nextStatus,
      trimmedReason || null,
      userId,
      decision === "APPROVED" ? "APPLICATION_APPROVED" : "APPLICATION_REJECTED",
      metadata,
      recipient,
      email?.subject ?? null,
      email?.purpose ?? null,
      email?.template ?? null,
      email ? JSON.stringify(email.templateData) : null,
      JSON.stringify({
        purpose: email?.purpose ?? null,
        recipient,
        note: "Rejection email enqueued in the durable outbox; the mail worker sends it (delivery is claimed only on provider success).",
      }),
    ],
  );
  const done = decided[0];
  if (!done) {
    throw new Error(
      "ALREADY_DECIDED: application was already decided (possibly by another admin).",
    );
  }
  if (decision === "APPROVED") {
    // Approval email, sent DIRECTLY after the decision commits. The
    // approval stands even when the send fails — the failure is
    // recorded in `activation_email_*` + an audit row and the admin
    // panel offers Resend Approval Email. The account is ALREADY
    // login-eligible (profile `active`, email verified — set by the
    // decision statement above); the email only tells the student.
    const studentUserId = String(done.user_id);
    if (!recipient) {
      const error = "No email address on file, so no approval email was sent.";
      await recordApprovalEmailOutcome(sql, {
        verificationRequestId: id,
        adminUserId: userId,
        studentUserId,
        status: "failed",
        error,
        auditAction: "approval_email.failed",
      });
      return {
        applicationId: String(done.id),
        status: done.status as ReviewStatus,
        emailSent: false,
        emailError: error,
        emailPendingReason:
          "Application approved — the student can now log in — but the approval email could not be sent. Use Resend Approval Email to try again.",
      };
    }
    const sent = await sendApprovalEmail({
      adminUserId: userId,
      verificationRequestId: id,
      studentUserId,
      name: (row.name as string | null) ?? null,
      recipient,
      auditActionSent: "approval_email.sent",
      auditActionFailed: "approval_email.failed",
    });
    return {
      applicationId: String(done.id),
      status: done.status as ReviewStatus,
      emailSent: sent.sent,
      emailError: sent.error,
      emailPendingReason: sent.sent
        ? "Approval email sent — the student can now log in with their email and password."
        : "Application approved — the student can now log in — but the approval email could not be sent. Use Resend Approval Email to try again.",
    };
  }
  // REJECTED: the rejection email was enqueued in the outbox by the
  // decision statement. Background drain: the decision has committed;
  // delivery now happens after the response via `drainOutboxInBackground`
  // (coordinator, 2026-11-28 — the `waitUntil` wiring from
  // `docs/OUTBOX_LIFECYCLE.md` §1). When the caller supplies a Worker
  // `waitUntil` (plumbed from the incoming Request by
  // `waitUntilMiddleware`), the drain is attached to it, so the runtime
  // keeps the invocation alive until the drain finishes (up to 30 s)
  // instead of possibly cancelling it when the response completes.
  // Without one (dev server / Node) it is best-effort fire-and-forget —
  // the drain promise never rejects, and any failure is logged only:
  // the row stays queued, the stale-sending reaper retries it on the
  // next drain, and the manual drain can retry it. Never awaited, never
  // allowed to fail the decision response.
  const emailQueued = recipient !== null;
  if (emailQueued) {
    const { drainOutboxInBackground } = await import(
      "@/lib/email-worker.server"
    );
    drainOutboxInBackground(
      {},
      {
        waitUntil: opts.waitUntil ?? null,
        onError: (err: unknown) => {
          console.error(
            `[review] outbox drain after decision ${id} failed (row stays queued):`,
            err instanceof Error ? err.message : String(err),
          );
        },
      },
    );
  }
  return {
    applicationId: String(done.id),
    status: done.status as ReviewStatus,
    emailSent: emailQueued,
    emailError: null,
    emailPendingReason: emailQueued
      ? "Rejection email queued in the outbox — the mail worker sends it shortly; delivery is confirmed only when the provider accepts it."
      : "No email address on file, so no rejection email was queued.",
  };
}

/**
 * Resend the approval email for an APPROVED application (admin-only).
 *
 * Only an application whose request status is exactly `approved` may
 * be resent: `active` is already active (the student can log in
 * directly), `rejected` is terminal, and `pending_email_verification`
 * is a legacy status from the removed activation workflow (migration
 * 0019 normalises such rows to `approved`). No token is minted and no
 * link is issued — the same plain approval email is sent directly
 * (approved + you can now log in with your existing email and
 * password). The outcome is recorded in `activation_email_*` + an
 * audit row (`approval_email.resent`), and the result is honest (sent
 * vs failed).
 */
export async function resendApprovalEmailImpl(
  input: GetApplicationInput,
  userId: string,
): Promise<ResendApprovalEmailResult> {
  const admin = await requireAdmin(userId);
  const id = input.id;
  const sql = await getSql();
  const current = await sql.query<Record<string, unknown>>(
    `select vr.id, vr.user_id, vr.status, sp.personal_email as email,
            sp.full_name as name, sp.university
     from verification_requests vr
     left join student_profiles sp on sp.user_id = vr.user_id
     where vr.id = $1`,
    [id],
  );
  const row = current[0];
  if (!row) throw new Error("NOT_FOUND: application not found.");
  if (
    admin.role === "university_moderator" &&
    admin.university &&
    (row.university as string | null) !== admin.university
  ) {
    throw new AdminForbiddenError();
  }
  const status = String(row.status);
  if (status !== "approved") {
    if (status === "active") {
      throw new Error(
        "ALREADY_ACTIVE: this account is already active — the student can log in directly with their email and password.",
      );
    }
    if (status === "pending_email_verification") {
      throw new Error(
        "INVALID_STATUS: this application was approved under the previous activation workflow (status pending_email_verification). Migration 0019 normalises such rows to approved — apply it, then resend.",
      );
    }
    throw new Error(
      `INVALID_STATUS: only an approved application can have its approval email resent (current status: ${status}).`,
    );
  }
  const recipient = (row.email as string | null) ?? null;
  const studentUserId = String(row.user_id);
  if (!recipient) {
    const error = "No email address on file, so no approval email was sent.";
    await recordApprovalEmailOutcome(sql, {
      verificationRequestId: id,
      adminUserId: userId,
      studentUserId,
      status: "failed",
      error,
      auditAction: "approval_email.resent",
    });
    return { applicationId: id, status: "approved", emailSent: false, emailError: error };
  }
  const sent = await sendApprovalEmail({
    adminUserId: userId,
    verificationRequestId: id,
    studentUserId,
    name: (row.name as string | null) ?? null,
    recipient,
    auditActionSent: "approval_email.resent",
    auditActionFailed: "approval_email.resent",
  });
  return {
    applicationId: id,
    status: "approved",
    emailSent: sent.sent,
    emailError: sent.error,
  };
}

export async function claimApplicationImpl(
  input: ClaimApplicationInput,
  userId: string,
): Promise<{ applicationId: string; status: ReviewStatus }> {
  const admin = await requireAdmin(userId);
  const id = input.id;
  const claim = input.claim;
  const sql = await getSql();
  // Moderator scope is enforced here too — a moderator claiming another
  // university's application must fail even if they guessed its id. (This
  // check was missing before: the claim previously loaded only the status.)
  const current = await sql.query<{ status: string; university: string | null }>(
    `select vr.status, sp.university
     from verification_requests vr
     left join student_profiles sp on sp.user_id = vr.user_id
     where vr.id = $1`,
    [id],
  );
  const row = current[0];
  if (!row) throw new Error("NOT_FOUND: application not found.");
  if (
    admin.role === "university_moderator" &&
    admin.university &&
    (row.university as string | null) !== admin.university
  ) {
    throw new AdminForbiddenError();
  }
  const validation = validateClaim(row.status, claim);
  if (!validation.ok) throw new Error(`${validation.code}: ${validation.error}`);
  const nextStatus: ReviewStatus = claim === true ? "manual_review" : "pending_review";
  // The guard is the set of claimable statuses, NOT the status read above:
  // guarding on the previously read status made a lost race report a
  // misleading ALREADY_DECIDED (e.g. another admin claimed the application
  // first — it was not decided, it moved to manual_review). The update
  // below only fails when the application has left the claimable statuses,
  // and the error then re-reads the real state to name it.
  const updated = await sql.query<Record<string, unknown>>(
    `with claimed as (
       update verification_requests
       set status = $2
       where id = $1 and status in ('pending_review', 'manual_review')
       returning id, user_id, status
     ),
     audit as (
       insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       select $3, $4, user_id, 'verification_request', id, $5::jsonb, now()
       from claimed
       returning id
     )
     select id, user_id, status from claimed`,
    [
      id,
      nextStatus,
      userId,
      claim === true ? "APPLICATION_CLAIMED" : "APPLICATION_RELEASED",
      JSON.stringify({ previousStatus: row.status }),
    ],
  );
  const done = updated[0];
  if (!done) {
    // Re-read: the guard only fails once the application is decided (or
    // gone), so the error names the actual state instead of blaming a
    // decision that may never have happened.
    const again = await sql.query<{ status: string }>(
      `select status from verification_requests where id = $1`,
      [id],
    );
    const now = again[0]?.status;
    if (!now) throw new Error("NOT_FOUND: application not found.");
    if (isTerminalStatus(now as ReviewStatus)) {
      throw new Error(
        `ALREADY_DECIDED: application is already ${now.replace("_", " ")} — ` +
          "a decided application cannot be claimed.",
      );
    }
    throw new Error(
      `ALREADY_DECIDED: application status changed before the claim was applied (now ${now}).`,
    );
  }
  return { applicationId: String(done.id), status: done.status as ReviewStatus };
}

export async function getAuditLogImpl(
  input: GetAuditLogInput,
  userId: string,
): Promise<{ entries: AuditLogEntry[] }> {
  const admin = await requireAdmin(userId);
  const applicationId = input.applicationId ?? "";
  const sql = await getSql();
  // Moderator scope: a university moderator sees only audit rows for
  // applications of their own university. (Previously the audit log had no
  // scope check at all — any admin could read any application's trail by id.)
  const scopeParam = applicationId ? 2 : 1;
  const scope =
    admin.role === "university_moderator" && admin.university
      ? ` and target_id in (
          select vr.id from verification_requests vr
          join student_profiles sp on sp.user_id = vr.user_id
          where sp.university = $${scopeParam}
        )`
      : "";
  const scopeParams = scope ? [admin.university] : [];
  const rows = applicationId
    ? await sql.query<Record<string, unknown>>(
        `select id, actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at
         from audit_logs
         where target_type = 'verification_request' and target_id = $1${scope}
         order by created_at desc limit 50`,
        [applicationId, ...scopeParams],
      )
    : await sql.query<Record<string, unknown>>(
        `select id, actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at
         from audit_logs
         where target_type = 'verification_request'${scope}
         order by created_at desc limit 50`,
        scopeParams,
      );
  return {
    entries: rows.map((r) => ({
      id: String(r.id),
      actorId: (r.actor_user_id as string | null) ?? null,
      action: String(r.action),
      targetUserId: (r.target_user_id as string | null) ?? null,
      targetType: (r.target_type as string | null) ?? null,
      targetId: (r.target_id as string | null) ?? null,
      metadata: (r.metadata as JsonValue | null) ?? null,
      createdAt: toIso(r.created_at),
    })),
  };
}

/**
 * Manual outbox drain (admin-only). Runs one `sendDueEmails` pass and
 * returns the counts. This is the operator trigger for the worker — the
 * other trigger is the fire-and-forget drain after a decision commits.
 * Cloudflare Workers free tier has no cron this project may rely on, so
 * no scheduled drain is wired; the queue UI exposes this as
 * "Send queued emails".
 */
export async function drainEmailOutboxImpl(userId: string): Promise<DrainOutboxResult> {
  await requireAdmin(userId);
  const { runOutboxWorker } = await import("@/lib/email-worker.server");
  return runOutboxWorker();
}
