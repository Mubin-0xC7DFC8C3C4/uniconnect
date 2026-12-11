/**
 * Client-safe `createServerFn` wrappers for the Admin Review record
 * (Q-011 — see `./review-record.server.ts`).
 *
 * Same pattern as `./review.functions.ts`: this file is the ONLY
 * module client code may import for Admin Reviews — it contains no
 * server-only imports. Each handler dynamically imports its
 * implementation from `./review-record.server` inside the handler.
 * Read endpoints only (review rows are immutable — there is no
 * decide/update handler by design). Rate limit: the same modest
 * 300/hr per-IP + per-admin-user read preset as the other admin
 * review reads.
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import type {
  AdminReviewListItem,
  AdminReviewRecord,
} from "./review-record.server";
import type { RateLimitOptions } from "@/lib/rate-limit.server";

export type { AdminReviewListItem, AdminReviewRecord } from "./review-record.server";

const ADMIN_REVIEW_RECORD_READ_LIMIT: RateLimitOptions = {
  limit: 300,
  windowMs: 60 * 60 * 1000,
};

async function checkReadRateLimit(userId: string): Promise<void> {
  const rateLimit = await import("@/lib/rate-limit.server");
  const ip = (await rateLimit.getClientIp()) ?? "unknown";
  rateLimit.checkRateLimit(`admin-review-record:ip:${ip}`, ADMIN_REVIEW_RECORD_READ_LIMIT);
  rateLimit.checkRateLimit(`admin-review-record:user:${userId}`, ADMIN_REVIEW_RECORD_READ_LIMIT);
}

export const getAdminReview = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const id =
      data && typeof data === "object" && "id" in data
        ? String((data as { id: unknown }).id ?? "")
        : "";
    if (!id.trim()) throw new Error("INVALID_INPUT: review id is required.");
    return { id: id.trim() };
  })
  .handler(async ({ data, context }): Promise<AdminReviewRecord> => {
    await checkReadRateLimit(context.userId);
    const { getAdminReviewImpl } = await import("./review-record.server");
    return getAdminReviewImpl(context.userId, data.id);
  });

export const listAdminReviews = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" ? v : "");
    const page = typeof d.page === "number" ? d.page : 1;
    return {
      verificationRequestId: str(d.verificationRequestId),
      reviewerId: str(d.reviewerId),
      decision: str(d.decision),
      page,
    };
  })
  .handler(async ({ data, context }): Promise<{ items: AdminReviewListItem[]; page: number }> => {
    await checkReadRateLimit(context.userId);
    const { listAdminReviewsImpl } = await import("./review-record.server");
    return listAdminReviewsImpl(context.userId, data);
  });
