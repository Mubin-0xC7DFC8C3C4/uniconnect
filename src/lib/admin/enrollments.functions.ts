/**
 * Client-safe `createServerFn` wrapper for the admin pending-enrollment
 * resolution (Phase 2F: D-10).
 *
 * Same pattern as `./review.functions.ts`: no server-only imports here
 * — the handler dynamically imports `./enrollments.server`. The admin
 * role is read from `admin_roles` inside the implementation; a
 * sensitive write, so it runs the same 60/hr per-IP + per-admin-user
 * limit as a decision. The thin client (`@/lib/admin-review.ts`)
 * calls this wrapper; components never touch this file directly.
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import type { RateLimitOptions } from "@/lib/rate-limit.server";
import type { ResolvePendingEnrollmentResult } from "./enrollments.server";

export type { ResolvePendingEnrollmentResult } from "./enrollments.server";

/** The sensitive-endpoint limit (60/hr), per IP and per admin user. */
const ADMIN_ENROLLMENT_RESOLVE_LIMIT: RateLimitOptions = {
  limit: 60,
  windowMs: 60 * 60 * 1000,
};

async function checkResolveRateLimit(userId: string): Promise<void> {
  const rateLimit = await import("@/lib/rate-limit.server");
  const ip = (await rateLimit.getClientIp()) ?? "unknown";
  rateLimit.checkRateLimit(`admin-enrollment-resolve:ip:${ip}`, ADMIN_ENROLLMENT_RESOLVE_LIMIT);
  rateLimit.checkRateLimit(`admin-enrollment-resolve:user:${userId}`, ADMIN_ENROLLMENT_RESOLVE_LIMIT);
}

/**
 * Resolve a pending enrolment for one student: enrol them in every
 * offering of the batch + section on their latest application record,
 * in the ACTIVE session (`ON CONFLICT DO NOTHING`). Returns the
 * created / already-enrolled offering ids and whether the student is
 * still pending (no offering yet). 404 when the student has no batch
 * and section on file; 409 when the profile is rejected/suspended;
 * 403 without an admin role. Audited as `enrollment.resolved`.
 */
export const resolvePendingEnrollment = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = (data ?? {}) as Record<string, unknown>;
    const studentUserId = typeof d.studentUserId === "string" ? d.studentUserId.trim() : "";
    if (!studentUserId) throw new Error("INVALID_INPUT: studentUserId is required.");
    return { studentUserId };
  })
  .handler(async ({ data, context }): Promise<ResolvePendingEnrollmentResult> => {
    await checkResolveRateLimit(context.userId);
    const { resolvePendingEnrollmentImpl } = await import("./enrollments.server");
    return resolvePendingEnrollmentImpl(data, context.userId);
  });
