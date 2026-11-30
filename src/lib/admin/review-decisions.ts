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
 *     never applied. `pending_email_verification` is NOT terminal and NOT
 *     decidable: it is a LEGACY status for applications approved under
 *     the removed 2026-11-29 activation workflow (migration 0019
 *     normalises such rows to `approved`); no new transition into it
 *     exists, and it can never be re-decided;
 *   - REJECTED always requires a human-written reason, and rejection is
 *     terminal with NO self-service reapplication (owner decision D1);
 *   - an admin role comes from the `admin_roles` table, never from a client
 *     flag or store (see `isAdminRole` — it only classifies a role string
 *     the server has already read from the DB).
 *
 * Lifecycle (owner correction 2026-11-30 — supersedes the 2026-11-29
 * activation-link redesign):
 *   pending_review -> approved (account immediately login-eligible:
 *   profile `active` + `activated_at`, `"user"."emailVerified" = true`,
 *   all set by the decision transaction itself) -> student logs in
 *   directly with the email + password from registration.
 *   pending_review -> rejected (terminal)
 * There is no activation link, no activation OTP, and no second step
 * after approval. The `pending_email_verification` and `active`
 * request statuses are retained in the type only for rows decided
 * under the old workflow — nothing transitions into them any more.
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

export type AdminRole = "platform_admin" | "university_moderator";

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

/** True only for the two roles the `admin_roles` table can hold. */
export function isAdminRole(role: unknown): role is AdminRole {
  return role === "platform_admin" || role === "university_moderator";
}

/**
 * True when the admin's university scope is usable. A `platform_admin` is
 * unscoped by design (`university` is always null for them). A
 * `university_moderator` MUST carry a non-empty university: every scope
 * check in `review.server.ts` treats a falsy university as "no scope
 * filter", so a moderator with NULL university would silently read as
 * unscoped (fail-open). `requireAdmin` rejects that row outright — the
 * `admin_roles` CHECK constraint is the first line of defence, this is
 * the second. Pure, so the rule is unit-testable without a database.
 */
export function isValidAdminScope(
  role: AdminRole,
  university: string | null,
): boolean {
  if (role !== "university_moderator") return true;
  return typeof university === "string" && university.trim().length > 0;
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
