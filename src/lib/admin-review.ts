/**
 * Thin typed client for the admin application review endpoints.
 *
 * RESTORED 2026-11-30 (owner brief): the `resendActivationLink` client
 * in this file was restored, superseding the 2026-11-30 12:11 owner
 * correction that renamed it to `resendApprovalEmail`.
 *
 * No business logic and no localStorage here — every call below is a
 * `createServerFn` RPC to `@/lib/admin/review.functions`, whose handlers run
 * the server-only implementations in `@/lib/admin/review.server` (admin role
 * enforced from the `admin_roles` table on the server: 401 with no session,
 * 403 for non-admins). Errors surface as thrown `Error`s whose message
 * starts with a stable code (`NOT_FOUND: …`, `ALREADY_DECIDED: …`,
 * `REASON_REQUIRED: …`, `Forbidden: …`); callers map those to UI copy.
 */
import {
  checkAdminAccess,
  claimApplication as claimApplicationFn,
  decideApplication as decideApplicationFn,
  drainEmailOutbox as drainEmailOutboxFn,
  getApplication,
  getAuditLog,
  getIdImage,
  getIdImageBytes as getIdImageBytesFn,
  getReviewQueue,
  resendActivationLink as resendActivationLinkFn,
  type AdminAccess,
  type ApplicationDetail,
  type AuditLogEntry,
  type DecideResult,
  type DrainOutboxResult,
  type GetReviewQueueInput,
  type IdImageBytesResult,
  type IdImageResult,
  type ResendActivationLinkResult,
  type ReviewQueueResult,
  type ReviewStatus,
} from "@/lib/admin/review.functions";
import {
  listPendingPlacements as listPendingPlacementsFn,
  resolvePendingEnrollment as resolvePendingEnrollmentFn,
  type ListPendingPlacementsResult,
  type PendingPlacementReason,
  type ResolvePendingEnrollmentResult,
} from "@/lib/admin/enrollments.functions";
import {
  decideDeletionRequest as decideDeletionRequestFn,
  getDeletionRequest as getDeletionRequestFn,
  listDeletionRequests as listDeletionRequestsFn,
  type DecideDeletionRequestResult,
  type DeletionRequestDetail,
  type DeletionRequestListItem,
} from "@/lib/admin/deletion-requests.functions";
import {
  getAdminAttendanceCourse as getAdminAttendanceCourseFn,
  getAdminAttendanceOverview as getAdminAttendanceOverviewFn,
  type AdminAttendanceCourseDetail,
  type AdminAttendanceCourseRow,
  type AdminAttendanceFilters,
  type AdminAttendanceOverview,
} from "@/lib/admin/attendance.functions";
import {
  getAdminReview as getAdminReviewFn,
  listAdminReviews as listAdminReviewsFn,
  type AdminReviewListItem,
  type AdminReviewRecord,
} from "@/lib/admin/review-record.functions";
import type { ReviewDecision } from "@/lib/admin/review-decisions";

export type {
  AdminAccess,
  ApplicationDetail,
  AuditLogEntry,
  DecideResult,
  DrainOutboxResult,
  GetReviewQueueInput,
  IdImageBytesResult,
  IdImageResult,
  ResendActivationLinkResult,
  ReviewQueueResult,
  ReviewStatus,
};
export type { ReviewDecision };
export type { ResolvePendingEnrollmentResult };
export type { ListPendingPlacementsResult, PendingPlacementReason };
export type {
  DecideDeletionRequestResult,
  DeletionRequestDetail,
  DeletionRequestListItem,
};
export type {
  AdminAttendanceCourseDetail,
  AdminAttendanceCourseRow,
  AdminAttendanceFilters,
  AdminAttendanceOverview,
};
export type { AdminReviewListItem, AdminReviewRecord };

export async function fetchReviewQueue(
  input: GetReviewQueueInput,
): Promise<ReviewQueueResult> {
  return getReviewQueue({ data: input });
}

export async function fetchApplication(id: string): Promise<ApplicationDetail> {
  return getApplication({ data: { id } });
}

/**
 * Fetch one ID image side through the authorized endpoint. Returns an
 * expiring signed URL minted after the admin check + audit row (or null
 * with a reason when the storage driver cannot mint one). Render it
 * directly in an <img>; never persist it, never share it, never treat it
 * as a public URL — it expires on its own.
 */
export async function fetchIdImage(
  applicationId: string,
  side: "front" | "back",
): Promise<IdImageResult> {
  return getIdImage({ data: { id: applicationId, side } });
}

/**
 * Fetch one ID image's bytes through the authorized endpoint, for storage
 * drivers that cannot mint a signed URL (local dev). Returns base64 — the
 * caller renders it as a data URL and must discard it after
 * `expiresInSeconds`; never persist, cache, or share it.
 */
export async function fetchIdImageBytes(
  applicationId: string,
  side: "front" | "back",
): Promise<IdImageBytesResult> {
  return getIdImageBytesFn({ data: { id: applicationId, side } });
}

/** Manually trigger one outbox drain pass (admin-only). */
export async function drainEmailOutbox(): Promise<DrainOutboxResult> {
  return drainEmailOutboxFn();
}

export async function decideApplication(
  id: string,
  input: { decision: ReviewDecision; reason?: string },
): Promise<DecideResult> {
  return decideApplicationFn({
    data: { id, decision: input.decision, reason: input.reason ?? "" },
  });
}

/**
 * Resend the activation link email for an approved application
 * (admin-only, rate-limited server-side). Returns whether the email
 * was actually delivered by the provider.
 */
export async function resendActivationLink(
  id: string,
): Promise<ResendActivationLinkResult> {
  return resendActivationLinkFn({ data: { id } });
}

export async function claimApplication(
  id: string,
  claim: boolean,
): Promise<{ applicationId: string; status: ReviewStatus }> {
  return claimApplicationFn({ data: { id, claim } });
}

export async function fetchAuditLog(
  applicationId?: string,
): Promise<AuditLogEntry[]> {
  const result = await getAuditLog({ data: { applicationId } });
  return result.entries;
}

export async function fetchAdminAccess(): Promise<AdminAccess> {
  return checkAdminAccess();
}

/**
 * Resolve a pending enrolment for one student (admin-only, audited as
 * `enrollment.resolved`). Enrols the student in every offering of the
 * batch + section on their latest application record, in the ACTIVE
 * session. Returns the created / already-enrolled offering ids and
 * whether the student is still pending (no offering yet).
 */
export async function resolvePendingEnrollment(
  studentUserId: string,
): Promise<ResolvePendingEnrollmentResult> {
  return resolvePendingEnrollmentFn({ data: { studentUserId } });
}

/**
 * The pending-placement queue: students with a batch + section on
 * their latest application but no enrollment in the ACTIVE session,
 * with the derived reason (platform admin only).
 */
export async function fetchPendingPlacements(
  filters: { reason?: PendingPlacementReason | "all"; limit?: number; offset?: number } = {},
): Promise<ListPendingPlacementsResult> {
  return listPendingPlacementsFn({ data: filters });
}

// ── Faculty account-deletion requests (Phase 2g, A8) ────────────────────────

/** List deletion requests, pending first (platform admin only). */
export async function fetchDeletionRequests(
  status: "all" | "pending" | "approved" | "rejected" = "all",
): Promise<DeletionRequestListItem[]> {
  const result = await listDeletionRequestsFn({ data: { status } });
  return result.items;
}

/** One deletion request with its preservation counts (platform admin only). */
export async function fetchDeletionRequest(id: string): Promise<DeletionRequestDetail> {
  return getDeletionRequestFn({ data: { id } });
}

/**
 * Decide a PENDING deletion request (platform admin only). `approve`
 * anonymizes the account and preserves all academic history; `reject`
 * reactivates it. A reason is required to reject.
 */
export async function decideDeletionRequest(
  id: string,
  input: { decision: "approve" | "reject"; reason?: string },
): Promise<DecideDeletionRequestResult> {
  return decideDeletionRequestFn({
    data: { id, decision: input.decision, reason: input.reason ?? "" },
  });
}

// ── Admin Review records (Q-011; read-only, no migration) ──────────────────

/** One Admin Review record with its audit trail (platform admin only). */
export async function fetchAdminReview(id: string): Promise<AdminReviewRecord> {
  return getAdminReviewFn({ data: { id } });
}

/** Review records, newest first (platform admin only). */
export async function fetchAdminReviews(
  input: {
    verificationRequestId?: string;
    reviewerId?: string;
    decision?: string;
    page?: number;
  } = {},
): Promise<{ items: AdminReviewListItem[]; page: number }> {
  return listAdminReviewsFn({ data: input });
}

// ── Admin attendance oversight (read-only; no migration) ────────────────────

/** Per-course attendance aggregates with totals (platform admin only). */
export async function fetchAdminAttendanceOverview(
  filters: AdminAttendanceFilters = {},
): Promise<AdminAttendanceOverview> {
  return getAdminAttendanceOverviewFn({ data: filters });
}

/** One course in detail: sessions + per-student summary (platform admin only). */
export async function fetchAdminAttendanceCourse(
  sectionCourseId: string,
  filters: AdminAttendanceFilters = {},
): Promise<AdminAttendanceCourseDetail> {
  return getAdminAttendanceCourseFn({ data: { ...filters, sectionCourseId } });
}
