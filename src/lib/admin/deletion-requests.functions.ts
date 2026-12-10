/**
 * Client-safe `createServerFn` wrappers for the admin faculty
 * account-deletion request review (Phase 2g, A8).
 *
 * Same pattern as `./enrollments.functions.ts`: no server-only imports
 * here — the handler dynamically imports
 * `./deletion-requests.server`. The platform-admin role is read from
 * `admin_roles` inside the implementation. Deciding is a sensitive
 * write, so it runs the same 60/hr per-IP + per-admin-user limit as
 * the other decisions. The thin client (`@/lib/admin-review.ts`)
 * calls these wrappers; components never touch this file directly.
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import type { RateLimitOptions } from "@/lib/rate-limit.server";
import type {
  DecideDeletionRequestResult,
  DeletionRequestDetail,
  DeletionRequestListItem,
} from "./deletion-requests.server";

export type {
  DecideDeletionRequestResult,
  DeletionRequestDetail,
  DeletionRequestListItem,
} from "./deletion-requests.server";

/** The sensitive-endpoint limit (60/hr), per IP and per admin user. */
const ADMIN_DELETION_DECIDE_LIMIT: RateLimitOptions = {
  limit: 60,
  windowMs: 60 * 60 * 1000,
};

async function checkDecideRateLimit(userId: string): Promise<void> {
  const rateLimit = await import("@/lib/rate-limit.server");
  const ip = (await rateLimit.getClientIp()) ?? "unknown";
  rateLimit.checkRateLimit(`admin-deletion-decide:ip:${ip}`, ADMIN_DELETION_DECIDE_LIMIT);
  rateLimit.checkRateLimit(`admin-deletion-decide:user:${userId}`, ADMIN_DELETION_DECIDE_LIMIT);
}

function asRecord(data: unknown): Record<string, unknown> {
  return (data ?? {}) as Record<string, unknown>;
}

function asString(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

/**
 * List deletion requests, pending first. `status` is "all" (default),
 * "pending", "approved" or "rejected". Platform admin only.
 */
export const listDeletionRequests = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const status = asString(asRecord(data).status, "all");
    return { status };
  })
  .handler(async ({ data, context }): Promise<{ items: DeletionRequestListItem[] }> => {
    const { listDeletionRequestsImpl } = await import("./deletion-requests.server");
    return listDeletionRequestsImpl(context.userId, { status: data.status });
  });

/**
 * One deletion request with its preservation counts, for the review
 * detail. 404 for an unknown id. Platform admin only.
 */
export const getDeletionRequest = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const id = asString(asRecord(data).id).trim();
    if (!id) throw new Error("INVALID_INPUT: deletion request id is required.");
    return { id };
  })
  .handler(async ({ data, context }): Promise<DeletionRequestDetail> => {
    const { getDeletionRequestImpl } = await import("./deletion-requests.server");
    return getDeletionRequestImpl(context.userId, data.id);
  });

/**
 * Decide a PENDING deletion request. `approve` anonymizes the account
 * (never deletes the user row) and preserves all academic history;
 * `reject` reactivates the account. A reason is required to reject.
 * Second decisions are refused with ALREADY_DECIDED.
 */
export const decideDeletionRequest = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    const id = asString(d.id).trim();
    if (!id) throw new Error("INVALID_INPUT: deletion request id is required.");
    if (d.decision !== "approve" && d.decision !== "reject") {
      throw new Error("INVALID_INPUT: decision must be approve or reject.");
    }
    return {
      id,
      decision: d.decision as "approve" | "reject",
      reason: asString(d.reason),
    };
  })
  .handler(async ({ data, context }): Promise<DecideDeletionRequestResult> => {
    await checkDecideRateLimit(context.userId);
    const { decideDeletionRequestImpl } = await import("./deletion-requests.server");
    return decideDeletionRequestImpl(context.userId, data.id, data.decision, data.reason);
  });
