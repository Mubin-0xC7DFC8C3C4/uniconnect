/**
 * Client-safe `createServerFn` wrappers for the admin review endpoints.
 *
 * RESTORED 2026-11-30 (owner brief): the `resendActivationLink` wrapper
 * in this file was restored, superseding the 2026-11-30 12:11 owner
 * correction that renamed it to `resendApprovalEmail`.
 *
 * This file is the ONLY module client code may import for admin review: it
 * contains no server-only imports — only `createServerFn`, `authMiddleware`
 * (whose server-only work is dynamically imported inside its server
 * section), and the pure validators from `./review-decisions`. Each handler
 * dynamically imports its implementation from `./review.server` (which the
 * client bundle must never include — TanStack Start's import protection
 * enforces that), exactly like `src/lib/app-data/readiness.ts` importing
 * `./client.server.ts` inside its handler.
 *
 * The thin client `@/lib/admin-review.ts` calls these wrappers; components
 * never touch this file directly.
 *
 * RATE LIMITING — every handler except `checkAdminAccess` (a single cheap
 * access probe per page load) runs a per-IP + per-admin-user limit BEFORE
 * any DB work, via the shared `checkRateLimit` (`@/lib/rate-limit.server`,
 * same API + `RateLimitError` shape as the registration / student-image
 * wrappers). A rejection propagates as the thrown `RateLimitError` (429
 * `RATE_LIMITED`) — the same thrown-error shape this module already uses
 * for 403 (`AdminForbiddenError`), so no caller contract changes: the
 * thin client surfaces the thrown message, exactly as it does for
 * `Forbidden: …`. (A `toFailure` failure union would require changing the
 * thin client in `@/lib/admin-review.ts` and every component caller, and
 * is deliberately not introduced here.)
 * - Sensitive handlers (ID image fetch/bytes, decision): 60/hr per IP AND
 *   per admin user — the shared `STATUS_TOKEN_IP_LIMIT` preset.
 * - Read / claim / drain handlers (queue, detail, audit log, claim,
 *   outbox drain): 300/hr per IP AND per admin user (local preset below —
 *   reads are cheap and admins legitimately page the queue, but an
 *   unbounded loop must still be bounded).
 * The per-user key matters because all admins may share one office IP:
 * one admin's burst must not lock every other admin out, and one
 * compromised admin account cannot hide behind the shared IP bucket.
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import { waitUntilMiddleware } from "@/lib/wait-until-middleware";
import type { RateLimitOptions } from "@/lib/rate-limit.server";
import {
  normalizeApplicationInput,
  normalizeAuditLogInput,
  normalizeClaimInput,
  normalizeDecideInput,
  normalizeIdImageInput,
  normalizeQueueInput,
  normalizeSuspendInput,
} from "./review-decisions";
import type {
  AdminAccess,
  ApplicationDetail,
  AuditLogEntry,
  DecideResult,
  DrainOutboxResult,
  IdImageBytesResult,
  IdImageResult,
  ResendActivationLinkResult,
  ReviewQueueResult,
  ReviewStatus,
} from "./review.server";
import type { SuspendStudentResult } from "./suspend.server";

export type {
  AdminAccess,
  ApplicationDetail,
  AuditLogEntry,
  DecideResult,
  DrainOutboxResult,
  IdImageBytesResult,
  IdImageResult,
  ResendActivationLinkResult,
  ReviewQueueResult,
  ReviewStatus,
} from "./review.server";
export type {
  ClaimApplicationInput,
  DecideApplicationInput,
  GetApplicationInput,
  GetAuditLogInput,
  GetIdImageInput,
  GetReviewQueueInput,
  SuspendStudentInput,
} from "./review-decisions";
export type { SuspendStudentResult } from "./suspend.server";

/** Modest limit for the read / claim / drain admin endpoints (300/hr). */
export const ADMIN_REVIEW_READ_LIMIT: RateLimitOptions = {
  limit: 300,
  windowMs: 60 * 60 * 1000,
};

/**
 * Per-IP + per-admin-user rate-limit pre-check for one admin review call.
 * Throws the shared `RateLimitError` (429 `RATE_LIMITED`) when either
 * bucket is over its limit; otherwise records both hits and returns.
 * Runs BEFORE any DB / storage work in each handler below.
 */
async function checkAdminReviewRateLimit(
  userId: string,
  opts: RateLimitOptions,
): Promise<void> {
  const rateLimit = await import("@/lib/rate-limit.server");
  const ip = (await rateLimit.getClientIp()) ?? "unknown";
  rateLimit.checkRateLimit(`admin-review:ip:${ip}`, opts);
  rateLimit.checkRateLimit(`admin-review:user:${userId}`, opts);
}

/**
 * The sensitive-endpoint limit (ID image fetch/bytes, decision): the
 * shared 60/hr preset, applied per IP and per admin user.
 */
async function checkAdminSensitiveRateLimit(userId: string): Promise<void> {
  const rateLimit = await import("@/lib/rate-limit.server");
  await checkAdminReviewRateLimit(userId, rateLimit.STATUS_TOKEN_IP_LIMIT);
}

/** The modest read/claim/drain limit (300/hr), per IP and per admin user. */
async function checkAdminReadRateLimit(userId: string): Promise<void> {
  await checkAdminReviewRateLimit(userId, ADMIN_REVIEW_READ_LIMIT);
}

export const checkAdminAccess = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<AdminAccess> => {
    const { checkAdminAccessImpl } = await import("./review.server");
    return checkAdminAccessImpl(context.userId);
  });

export const getReviewQueue = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((data: unknown) => normalizeQueueInput(data))
  .handler(async ({ data, context }): Promise<ReviewQueueResult> => {
    await checkAdminReadRateLimit(context.userId);
    const { getReviewQueueImpl } = await import("./review.server");
    return getReviewQueueImpl(data, context.userId);
  });

export const getApplication = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((data: unknown) => normalizeApplicationInput(data))
  .handler(async ({ data, context }): Promise<ApplicationDetail> => {
    await checkAdminReadRateLimit(context.userId);
    const { getApplicationImpl } = await import("./review.server");
    return getApplicationImpl(data, context.userId);
  });

export const getIdImage = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => normalizeIdImageInput(data))
  .handler(async ({ data, context }): Promise<IdImageResult> => {
    await checkAdminSensitiveRateLimit(context.userId);
    const { getIdImageImpl } = await import("./review.server");
    return getIdImageImpl(data, context.userId);
  });

export const getIdImageBytes = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => normalizeIdImageInput(data))
  .handler(async ({ data, context }): Promise<IdImageBytesResult> => {
    await checkAdminSensitiveRateLimit(context.userId);
    const { getIdImageBytesImpl } = await import("./review.server");
    return getIdImageBytesImpl(data, context.userId);
  });

export const drainEmailOutbox = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<DrainOutboxResult> => {
    await checkAdminReadRateLimit(context.userId);
    const { drainEmailOutboxImpl } = await import("./review.server");
    return drainEmailOutboxImpl(context.userId);
  });

export const decideApplication = createServerFn({ method: "POST" })
  // `waitUntilMiddleware` (request middleware) runs first and puts the
  // Worker `ExecutionContext.waitUntil` — when the runtime provides one
  // — in `context.waitUntil`, so the post-decision outbox drain is
  // attached to it instead of fire-and-forget (see
  // `src/lib/wait-until-middleware.ts` and `docs/OUTBOX_LIFECYCLE.md` §1).
  .middleware([waitUntilMiddleware, authMiddleware])
  .validator((data: unknown) => normalizeDecideInput(data))
  .handler(async ({ data, context }): Promise<DecideResult> => {
    await checkAdminSensitiveRateLimit(context.userId);
    const { decideApplicationImpl } = await import("./review.server");
    return decideApplicationImpl(data, context.userId, {
      waitUntil: context.waitUntil,
    });
  });

export const claimApplication = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => normalizeClaimInput(data))
  .handler(async ({ data, context }): Promise<{ applicationId: string; status: ReviewStatus }> => {
    await checkAdminReadRateLimit(context.userId);
    const { claimApplicationImpl } = await import("./review.server");
    return claimApplicationImpl(data, context.userId);
  });

/**
 * Resend the activation link for an APPROVED application (admin-only).
 * A sensitive write like a decision, so it runs the same 60/hr per-IP +
 * per-admin-user limit. The implementation revokes the old live link +
 * live session, issues a fresh 7-day link token, sends the approval
 * email directly, records the outcome in `activation_email_*`, and
 * writes an audit row (`activation_link.resent`). Returns an honest
 * sent-vs-failed result.
 */
export const resendActivationLink = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => normalizeApplicationInput(data))
  .handler(async ({ data, context }): Promise<ResendActivationLinkResult> => {
    await checkAdminSensitiveRateLimit(context.userId);
    const { resendActivationLinkImpl } = await import("./review.server");
    return resendActivationLinkImpl(data, context.userId);
  });

export const getAuditLog = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((data: unknown) => normalizeAuditLogInput(data))
  .handler(async ({ data, context }): Promise<{ entries: AuditLogEntry[] }> => {
    await checkAdminReadRateLimit(context.userId);
    const { getAuditLogImpl } = await import("./review.server");
    return getAuditLogImpl(data, context.userId);
  });

/**
 * Suspend an active student (SEC-33). A sensitive write like a decision,
 * so it runs the same 60/hr per-IP + per-admin-user limit. No admin UI
 * calls this yet — the RPC exists so the operation is available without
 * another deploy; the student-side refusal (`requireActiveStudent`) is
 * already live in the student server functions.
 */
export const suspendStudent = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => normalizeSuspendInput(data))
  .handler(async ({ data, context }): Promise<SuspendStudentResult> => {
    await checkAdminSensitiveRateLimit(context.userId);
    const { suspendStudentImpl } = await import("./suspend.server");
    return suspendStudentImpl(data, context.userId);
  });
