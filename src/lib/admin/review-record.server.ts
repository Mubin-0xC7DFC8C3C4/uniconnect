/**
 * Admin Review record (Q-011, owner decision 2026-12-10).
 *
 * A first-class Review record is one `admin_reviews` row — NO new
 * migration was needed, so none was created (the 0035 number stays
 * free). The table already has everything a review record needs; what
 * was missing was the defined record: its identity, its relationships,
 * its lifecycle, and a queryable API over it. This module is that
 * definition.
 *
 * ------------------------------------------------------------------
 * RELATIONSHIPS (all enforced by the schema, migration 0002)
 * ------------------------------------------------------------------
 *   admin_reviews.id                  — stable identity. Never reused,
 *     never rewritten. Survives re-registration: a rejected applicant
 *     who re-registers gets a NEW verification_requests row, so their
 *     new decisions are NEW review rows; the old rows stay attached
 *     to the old application.
 *   admin_reviews.verification_request_id → verification_requests.id
 *     (ON DELETE CASCADE) — the SUBJECT APPLICATION. The applicant is
 *     verification_requests.user_id → "user".id, read here via
 *     student_profiles for the display name / student ID / email.
 *   admin_reviews.reviewer_id → "user".id — the REVIEWER (the platform
 *     admin who decided). No ON DELETE rule is declared, so the
 *     default NO ACTION applies: deleting a reviewer user is refused
 *     while their reviews exist — the trail cannot be orphaned by
 *     deleting the admin.
 *   admin_reviews.decision ∈ ('approved','rejected',
 *     'requested_resubmission') — the DECISION (CHECK-constrained).
 *   admin_reviews.note — the decision reason, verbatim.
 *   audit_logs — the AUDIT TRAIL. The decision statement
 *     (`decideApplicationImpl`, one CTE = one transaction) writes the
 *     review row AND the audit row together, so a review without its
 *     audit row cannot exist; `getAdminReviewImpl` returns the audit
 *     rows for the same application (target_type =
 *     'verification_request', target_id = verification_request_id,
 *     newest first, limit 50 — same shape as `getAuditLogImpl`).
 *
 * ------------------------------------------------------------------
 * LIFECYCLE
 * ------------------------------------------------------------------
 *   created — atomically with the decision, in the same CTE statement
 *     as the status flip, the profile flip, the audit row, and (on
 *     approve) the activation-token hash. A decision that fails to
 *     commit leaves no review row.
 *   immutable — there is NO update path and NO `updated_at` column:
 *     `updatedAt` on the record is always null, by schema design, not
 *     by omission. A correction is a NEW decision (new review row) on
 *     the same application while its status allows it, or on a new
 *     application after re-registration. Nothing here silently
 *     replaces or rewrites an existing audit record.
 *   deleted — only by cascade: deleting the verification_requests row
 *     deletes its reviews. No application code deletes either table.
 *     Historical rows are preserved exactly as written.
 *
 * ------------------------------------------------------------------
 * SCOPE BOUNDARY (documented, not invented)
 * ------------------------------------------------------------------
 * This record covers STUDENT verification applications ONLY — that is
 * what `admin_reviews` stores. Three other decision trails exist and
 * are deliberately NOT folded into this record, because folding them
 * would silently re-interpret their history:
 *   - faculty approvals/suspensions → `fac_approval_history`
 *     (see `src/lib/faculty/services/faculty.ts`);
 *   - faculty account-deletion decisions → `faculty_deletion_requests`
 *     + `audit_logs` (see `./deletion-requests.server.ts`);
 *   - faculty marks decisions → `fac_marks_submission_history`.
 * A single unified cross-subject Review table would need a new
 * migration (next free number: 0035) plus a data-migration decision
 * for those three trails. That is flagged as a follow-up for the
 * owner — NOT built here, and the Q-014 validator exception for
 * 0033/0034 does NOT extend to 0035.
 *
 * ------------------------------------------------------------------
 * AMBIGUITY (recorded, not resolved by invention)
 * ------------------------------------------------------------------
 * - `admin_reviews` has no `updated_at`: a review that is later
 *   superseded by a new decision on the same application is
 *   distinguishable only by `created_at` order and by the
 *   application's own `decided_at`. If the owner wants an explicit
 *   "superseded" marker, that is a schema change (0035), not a
 *   reinterpretation of this table.
 * - A `requested_resubmission` decision writes a review row but does
 *   not change the applicant's profile status (see
 *   `decisionToStatus`); the record therefore cannot by itself tell
 *   whether the applicant ever resubmitted — the application's
 *   current status is the source of truth, and it is returned on the
 *   record as `applicationStatus`.
 *
 * ACCESS: platform_admin ONLY (`requireAdmin`, same rule as the
 * Control Center). Every function takes the already-authenticated
 * admin `userId` and an injectable `DbPort`, so tests drive it
 * against PGLite and never need a live database.
 */
import type { DbPort } from "../registration/register.server.ts";
import { requireAdmin, type JsonValue } from "./control-center.server.ts";

export type { DbPort };

export type AdminReviewDecision = "approved" | "rejected" | "requested_resubmission";

export interface AdminReviewAuditEntry {
  id: string;
  actorId: string | null;
  action: string;
  targetUserId: string | null;
  createdAt: string | null;
  metadata: Record<string, JsonValue>;
}

export interface AdminReviewRecord {
  /** Stable identity: `admin_reviews.id`. */
  id: string;
  /** The subject application. */
  verificationRequestId: string;
  /** The applicant (subject user). */
  subjectUserId: string;
  subjectName: string | null;
  subjectStudentId: string | null;
  subjectEmail: string | null;
  /** Current status of the subject application (source of truth for resubmission). */
  applicationStatus: string;
  /** The reviewer (platform admin who decided). */
  reviewerId: string;
  reviewerName: string | null;
  reviewerEmail: string | null;
  decision: AdminReviewDecision;
  /** The decision reason, verbatim. */
  note: string | null;
  createdAt: string | null;
  /**
   * Always null: review rows are immutable and the table has no
   * `updated_at` column (see the module header).
   */
  updatedAt: null;
  /** Audit trail for the subject application, newest first (max 50). */
  auditTrail: AdminReviewAuditEntry[];
}

export interface AdminReviewListItem {
  id: string;
  verificationRequestId: string;
  subjectUserId: string;
  subjectName: string | null;
  subjectStudentId: string | null;
  reviewerId: string;
  reviewerName: string | null;
  decision: AdminReviewDecision;
  note: string | null;
  createdAt: string | null;
  applicationStatus: string;
}

const REVIEW_DECISIONS: readonly string[] = [
  "approved",
  "rejected",
  "requested_resubmission",
];

function toIso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function toJson(value: unknown): Record<string, JsonValue> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, JsonValue>;
  }
  return {};
}

async function resolveDb(deps: { db?: DbPort }): Promise<DbPort> {
  if (deps.db) return deps.db;
  const { getSql } = await import("../db.ts");
  const sql = await getSql();
  return { query: async (text, params = []) => sql.query(text, params) };
}

async function loadAuditTrail(db: DbPort, verificationRequestId: string): Promise<AdminReviewAuditEntry[]> {
  const rows = await db.query(
    `select id, actor_user_id, action, target_user_id, metadata, created_at
     from audit_logs
     where target_type = 'verification_request' and target_id = $1
     order by created_at desc limit 50`,
    [verificationRequestId],
  );
  return rows.map((r) => ({
    id: String(r.id),
    actorId: (r.actor_user_id as string | null) ?? null,
    action: String(r.action),
    targetUserId: (r.target_user_id as string | null) ?? null,
    createdAt: toIso(r.created_at),
    metadata: toJson(r.metadata),
  }));
}

const RECORD_SELECT = `select ar.id, ar.verification_request_id, ar.reviewer_id, ar.decision,
            ar.note, ar.created_at,
            vr.user_id as subject_user_id, vr.status as application_status,
            sp.full_name as subject_name, sp.student_id as subject_student_id,
            sp.personal_email as subject_email,
            ru.name as reviewer_name, ru.email as reviewer_email
     from admin_reviews ar
     join verification_requests vr on vr.id = ar.verification_request_id
     left join student_profiles sp on sp.user_id = vr.user_id
     left join "user" ru on ru.id = ar.reviewer_id`;

function mapRecordRow(r: Record<string, unknown>, auditTrail: AdminReviewAuditEntry[]): AdminReviewRecord {
  return {
    id: String(r.id),
    verificationRequestId: String(r.verification_request_id),
    subjectUserId: String(r.subject_user_id),
    subjectName: (r.subject_name as string | null) ?? null,
    subjectStudentId: (r.subject_student_id as string | null) ?? null,
    subjectEmail: (r.subject_email as string | null) ?? null,
    applicationStatus: String(r.application_status),
    reviewerId: String(r.reviewer_id),
    reviewerName: (r.reviewer_name as string | null) ?? null,
    reviewerEmail: (r.reviewer_email as string | null) ?? null,
    decision: String(r.decision) as AdminReviewDecision,
    note: (r.note as string | null) ?? null,
    createdAt: toIso(r.created_at),
    updatedAt: null,
    auditTrail,
  };
}

function mapListRow(r: Record<string, unknown>): AdminReviewListItem {
  return {
    id: String(r.id),
    verificationRequestId: String(r.verification_request_id),
    subjectUserId: String(r.subject_user_id),
    subjectName: (r.subject_name as string | null) ?? null,
    subjectStudentId: (r.subject_student_id as string | null) ?? null,
    reviewerId: String(r.reviewer_id),
    reviewerName: (r.reviewer_name as string | null) ?? null,
    decision: String(r.decision) as AdminReviewDecision,
    note: (r.note as string | null) ?? null,
    createdAt: toIso(r.created_at),
    applicationStatus: String(r.application_status),
  };
}

/**
 * One Review record with its audit trail. 404 when the review does
 * not exist. Platform admin only.
 */
export async function getAdminReviewImpl(
  adminUserId: string,
  reviewId: string,
  deps: { db?: DbPort } = {},
): Promise<AdminReviewRecord> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const rows = await db.query(`${RECORD_SELECT} where ar.id = $1 limit 1`, [reviewId]);
  const row = rows[0];
  if (!row) throw new Error("NOT_FOUND: no Admin Review record with this id.");
  const auditTrail = await loadAuditTrail(db, String(row.verification_request_id));
  return mapRecordRow(row, auditTrail);
}

/**
 * Review records, newest first, 50 per page. Optional filters:
 * `verificationRequestId` (all decisions on one application),
 * `reviewerId`, `decision`. Platform admin only.
 */
export async function listAdminReviewsImpl(
  adminUserId: string,
  input: {
    verificationRequestId?: string;
    reviewerId?: string;
    decision?: string;
    page?: number;
  } = {},
  deps: { db?: DbPort } = {},
): Promise<{ items: AdminReviewListItem[]; page: number }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const page = Math.max(1, Math.floor(input.page ?? 1));
  const conditions: string[] = [];
  const params: unknown[] = [];
  const requestId = (input.verificationRequestId ?? "").trim();
  if (requestId) {
    params.push(requestId);
    conditions.push(`ar.verification_request_id = $${params.length}`);
  }
  const reviewerId = (input.reviewerId ?? "").trim();
  if (reviewerId) {
    params.push(reviewerId);
    conditions.push(`ar.reviewer_id = $${params.length}`);
  }
  const decision = (input.decision ?? "").trim();
  if (decision) {
    if (!REVIEW_DECISIONS.includes(decision)) {
      throw new Error(
        `INVALID_INPUT: decision must be one of ${REVIEW_DECISIONS.join(", ")}.`,
      );
    }
    params.push(decision);
    conditions.push(`ar.decision = $${params.length}`);
  }
  const where = conditions.length ? `where ${conditions.join(" and ")}` : "";
  params.push(50, (page - 1) * 50);
  const rows = await db.query(
    `${RECORD_SELECT} ${where} order by ar.created_at desc limit $${params.length - 1} offset $${params.length}`,
    params,
  );
  return { items: rows.map(mapListRow), page };
}
