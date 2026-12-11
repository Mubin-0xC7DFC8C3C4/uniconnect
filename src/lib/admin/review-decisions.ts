/**
 * Pure decision rules for the admin application review queue.
 *
 * Dependency-free on purpose: the server functions in `./review.server.ts`
 * and the `node:test` suite both import this module. Nothing here touches
 * the database, the network, or any framework — it is only the state machine
 * the shared contract requires:
 *
 *   - an application can only be decided while it is `pending_review` or
 *     `manual_review` (the "In Review" claim state);
 *   - `approved`, `rejected`, `auto_verified`, `verification_failed` and
 *     `active` are terminal and immutable — a second decision is refused,
 *     never applied. `pending_email_verification` is NOT terminal: it is
 *     the live approved-awaiting-activation state under the restored
 *     activation flow (owner brief 2026-11-30 §3; migration 0020). It is
 *     NOT decidable either — the decide transaction in
 *     `./review.server.ts` only acts on `pending_review` /
 *     `manual_review`, and a zero-row decide throws `ALREADY_DECIDED` —
 *     so an approved-awaiting-activation application can never be
 *     re-decided. (Note the layering: `validateDecision` below refuses
 *     only terminal statuses, so it alone would pass a
 *     `pending_email_verification` row; the CTE status guard is the
 *     backstop that refuses it. Do not "fix" that by adding the status
 *     to `TERMINAL_STATUSES` — it is not terminal, it is awaiting the
 *     student, and the guard already covers it.)
 *   - REJECTED always requires a human-written reason, and rejection is
 *     terminal for the OLD request — a decided request can never be
 *     re-decided. Owner decision D1 ("rejection is terminal with NO
 *     self-service reapplication") is SUPERSEDED IN PART by the owner
 *     brief 2026-11-30 §3 (migration 0020): the applicant may open a
 *     NEW request by re-registering with the same email and student ID
 *     (`registerStudent()` re-registration path — same "user" row,
 *     new `verification_requests` row, old request stays 'rejected').
 *     D1 survives only in its narrow sense: the old request itself is
 *     never re-decided and its history is never deleted.
 *   - an admin role comes from the `admin_roles` table, never from a client
 *     flag or store (see `isAdminRole` — it only classifies a role string
 *     the server has already read from the DB).
 *
 * Lifecycle (owner brief 2026-11-30 §3 — supersedes BOTH the
 * 2026-11-29 activation-link redesign AND the 2026-11-30 ~12:11
 * correction that removed it, migration 0019):
 *   pending_review -> approved -> pending_email_verification
 *     (activation link by email -> OTP on the activation page)
 *     -> active (profile `active` + `activated_at`,
 *     `"user"."emailVerified" = true`) -> student logs in with the
 *     email + password from registration.
 *   pending_review -> rejected (terminal for that request) ->
 *     re-registration opens a NEW pending_review request for the
 *     same user, which goes through the same full workflow above.
 * The `active` request status is retained in the type only for rows
 * decided under the old workflow — nothing transitions into it any
 * more. A `pending_email_verification` row left by the 0019 era is
 * normalised to `approved` by migration 0019 and grandfathered
 * login-eligible; migration 0020 deliberately does NOT re-run that
 * backfill.
 */

export type ReviewStatus =
  | "pending_review"
  | "manual_review"
  | "auto_verified"
  | "verification_failed"
  | "rejected"
  | "approved"
  | "pending_email_verification"
  | "active";

export type ReviewDecision = "APPROVED" | "REJECTED";

export type AdminRole = "platform_admin";

/** Statuses a decision may be taken from. Anything else refuses the write. */
export const DECIDABLE_STATUSES: readonly ReviewStatus[] = [
  "pending_review",
  "manual_review",
];

/** Terminal statuses: decided once, never re-decided. */
export const TERMINAL_STATUSES: readonly ReviewStatus[] = [
  "auto_verified",
  "verification_failed",
  "approved",
  "rejected",
  "active",
];

export const ALL_REVIEW_STATUSES: readonly ReviewStatus[] = [
  "pending_review",
  "manual_review",
  "auto_verified",
  "verification_failed",
  "approved",
  "rejected",
  "pending_email_verification",
  "active",
];

export function isReviewStatus(value: unknown): value is ReviewStatus {
  return (
    typeof value === "string" &&
    (ALL_REVIEW_STATUSES as readonly string[]).includes(value)
  );
}

export function isTerminalStatus(status: ReviewStatus): boolean {
  return (TERMINAL_STATUSES as readonly string[]).includes(status);
}

export function isDecidableStatus(status: ReviewStatus): boolean {
  return (DECIDABLE_STATUSES as readonly string[]).includes(status);
}

/** Map a UI decision to the stored `verification_requests.status` value. */
export function decisionToStatus(decision: ReviewDecision): ReviewStatus {
  return decision === "APPROVED" ? "approved" : "rejected";
}

/** True only for the one role the `admin_roles` table can hold. */
export function isAdminRole(role: unknown): role is AdminRole {
  return role === "platform_admin";
}

/**
 * True when the admin's scope is usable. There is exactly one Platform
 * Admin, unscoped by design (`university` is always null for them), so
 * this is trivially true for `platform_admin` and false for anything
 * else. The `university_moderator` role was removed (Master
 * Specification v1.1.2; migration 0034): no moderator scope exists any
 * more. This function is RETAINED (not deleted) because the frozen
 * `control-center.server.ts` still imports and calls it; deleting it
 * would break that file. Its call sites in `review.server.ts`,
 * `suspend.server.ts` and `deletion-requests.server.ts` keep calling
 * it as a defence-in-depth check — it now only ever returns true for
 * the platform admin. The parameter is `unknown` on purpose: the DB
 * returns an untyped role string, and a legacy row could still carry
 * any value, so the check must classify raw values, not only values
 * the type system already admits. Pure, so the rule is unit-testable
 * without a database.
 */
export function isValidAdminScope(
  role: unknown,
  university: string | null,
): boolean {
  void university;
  return role === "platform_admin";
}

export type DecisionValidation =
  | { ok: true }
  | { ok: false; code: string; error: string };

const MAX_REASON_LENGTH = 1000;

/**
 * Validate a decision against the application's current status.
 * Pure — the server function loads the current status, calls this, and only
 * writes when it returns `{ ok: true }`.
 */
export function validateDecision(
  currentStatus: unknown,
  decision: unknown,
  reason: unknown,
): DecisionValidation {
  if (!isReviewStatus(currentStatus)) {
    return {
      ok: false,
      code: "INVALID_STATUS",
      error: `Unknown application status: ${String(currentStatus)}.`,
    };
  }
  if (decision !== "APPROVED" && decision !== "REJECTED") {
    return {
      ok: false,
      code: "INVALID_DECISION",
      error: "Decision must be APPROVED or REJECTED.",
    };
  }
  if (isTerminalStatus(currentStatus)) {
    return {
      ok: false,
      code: "ALREADY_DECIDED",
      error:
        `Application is already ${currentStatus.replace("_", " ")} — ` +
        "a decided application is terminal and cannot be decided again.",
    };
  }
  const trimmedReason = typeof reason === "string" ? reason.trim() : "";
  if (trimmedReason.length > MAX_REASON_LENGTH) {
    return {
      ok: false,
      code: "REASON_TOO_LONG",
      error: `Reason must be ${MAX_REASON_LENGTH} characters or fewer.`,
    };
  }
  if (decision === "REJECTED" && trimmedReason.length === 0) {
    return {
      ok: false,
      code: "REASON_REQUIRED",
      error: "A reason is required to reject an application.",
    };
  }
  return { ok: true };
}

/** Validate a claim / unclaim transition (`pending_review` <-> `manual_review`). */
export function validateClaim(
  currentStatus: unknown,
  claim: unknown,
): DecisionValidation {
  if (!isReviewStatus(currentStatus)) {
    return {
      ok: false,
      code: "INVALID_STATUS",
      error: `Unknown application status: ${String(currentStatus)}.`,
    };
  }
  if (typeof claim !== "boolean") {
    return {
      ok: false,
      code: "INVALID_CLAIM",
      error: "Claim must be true (mark in review) or false (release).",
    };
  }
  if (isTerminalStatus(currentStatus)) {
    return {
      ok: false,
      code: "ALREADY_DECIDED",
      error:
        `Application is already ${currentStatus.replace("_", " ")} — ` +
        "a decided application cannot be claimed.",
    };
  }
  if (claim && currentStatus !== "pending_review") {
    return {
      ok: false,
      code: "INVALID_TRANSITION",
      error: "Only a pending application can be marked in review.",
    };
  }
  if (!claim && currentStatus !== "manual_review") {
    return {
      ok: false,
      code: "INVALID_TRANSITION",
      error: "Only an in-review application can be released back to pending.",
    };
  }
  return { ok: true };
}

/* ---------------------------------------------------------------
 * Server-function input shapes + normalizers.
 *
 * Pure and dependency-free, so the `createServerFn` validators in
 * `./review.functions.ts` can run them on the CLIENT (before sending)
 * as well as on the server. The server implementations in
 * `./review.server.ts` receive only already-normalized input.
 * --------------------------------------------------------------- */

export interface GetReviewQueueInput {
  status: ReviewStatus | "all";
  page: number;
  q: string;
}

export interface GetApplicationInput {
  id: string;
}

export interface GetIdImageInput {
  id: string;
  side: "front" | "back";
}

export interface DecideApplicationInput {
  id: string;
  decision: ReviewDecision;
  reason: string;
}

export interface ClaimApplicationInput {
  id: string;
  claim: boolean;
}

export interface GetAuditLogInput {
  applicationId?: string;
}

export interface SuspendStudentInput {
  userId: string;
  reason: string;
}

export function normalizeQueueInput(data: unknown): GetReviewQueueInput {
  const input = (data ?? {}) as Record<string, unknown>;
  const status =
    input.status === "all" || isReviewStatus(input.status)
      ? input.status
      : "all";
  const rawPage = typeof input.page === "number" ? Math.floor(input.page) : 1;
  const q = typeof input.q === "string" ? input.q.trim().slice(0, 100) : "";
  return {
    status,
    page: Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1,
    q,
  };
}

export function normalizeId(data: unknown): string {
  const input = (data ?? {}) as Record<string, unknown>;
  const id = typeof input.id === "string" ? input.id.trim() : "";
  if (!id) throw new Error("INVALID_INPUT: application id is required.");
  return id;
}

export function normalizeApplicationInput(data: unknown): GetApplicationInput {
  return { id: normalizeId(data) };
}

export function normalizeIdImageInput(data: unknown): GetIdImageInput {
  const input = (data ?? {}) as Record<string, unknown>;
  const side = input.side === "front" || input.side === "back" ? input.side : null;
  if (!side) throw new Error("INVALID_INPUT: side must be 'front' or 'back'.");
  return { id: normalizeId(data), side };
}

export function normalizeDecideInput(data: unknown): DecideApplicationInput {
  const input = (data ?? {}) as Record<string, unknown>;
  const decision = input.decision as unknown;
  if (decision !== "APPROVED" && decision !== "REJECTED") {
    throw new Error("INVALID_DECISION: decision must be APPROVED or REJECTED.");
  }
  return {
    id: normalizeId(data),
    decision,
    reason: typeof input.reason === "string" ? input.reason : "",
  };
}

export function normalizeClaimInput(data: unknown): ClaimApplicationInput {
  const input = (data ?? {}) as Record<string, unknown>;
  if (typeof input.claim !== "boolean") {
    throw new Error("INVALID_CLAIM: claim must be true or false.");
  }
  return { id: normalizeId(data), claim: input.claim };
}

export function normalizeAuditLogInput(data: unknown): GetAuditLogInput {
  const input = (data ?? {}) as Record<string, unknown>;
  const applicationId =
    typeof input.applicationId === "string" ? input.applicationId.trim() : "";
  return applicationId ? { applicationId } : {};
}

export function normalizeSuspendInput(data: unknown): SuspendStudentInput {
  const input = (data ?? {}) as Record<string, unknown>;
  const userId = typeof input.userId === "string" ? input.userId.trim() : "";
  if (!userId) throw new Error("INVALID_INPUT: student user id is required.");
  return {
    userId,
    reason: typeof input.reason === "string" ? input.reason : "",
  };
}
