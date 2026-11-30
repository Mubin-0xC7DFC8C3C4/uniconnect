/**
 * Thin typed client for the admin application review endpoints.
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
  resendApprovalEmail as resendApprovalEmailFn,
  type AdminAccess,
  type ApplicationDetail,
  type AuditLogEntry,
  type DecideResult,
  type DrainOutboxResult,
  type GetReviewQueueInput,
  type IdImageBytesResult,
  type IdImageResult,
  type ResendApprovalEmailResult,
  type ReviewQueueResult,
  type ReviewStatus,
} from "@/lib/admin/review.functions";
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
  ResendApprovalEmailResult,
  ReviewQueueResult,
  ReviewStatus,
};
export type { ReviewDecision };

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
 * Resend the approval email for an approved application (admin-only,
 * rate-limited server-side). Returns whether the email was actually
 * delivered by the provider. The email is plain — approved + you can
 * now log in — with no token, link, or code.
 */
export async function resendApprovalEmail(
  id: string,
): Promise<ResendApprovalEmailResult> {
  return resendApprovalEmailFn({ data: { id } });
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
