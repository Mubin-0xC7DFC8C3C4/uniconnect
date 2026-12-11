/**
 * Client-safe `createServerFn` wrappers for student self-deletion
 * (Part 2, owner directive 2026-12-12 ~01:11 +06; migration 0047).
 *
 * Same pattern as `./reregistration.functions.ts` and
 * `../student/functions.ts`: no server-only imports here — each
 * handler dynamically imports `./self-deletion.server` (or the
 * ledger for the admin grant). Domain failures are returned as a
 * discriminated union (status + code are part of the contract),
 * because a thrown server-function error loses its status on the
 * client.
 *
 * FLOW: a signed-in student with an ACTIVE profile deletes their own
 * account from Settings (password + typed `DELETE MY ACCOUNT`).
 * The deletion is immediate anonymization; the email + student ID
 * become available to sign up again, up to 5 cycles. On the 6th
 * sign-up attempt the fresh registration is refused and the platform
 * admin grants one extra cycle (`grantSelfDeletionCycle`, admin
 * only) — the student then re-submits and proceeds as a normal fresh
 * registration (admin review → approval → activation link + OTP).
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";

export type SelfDeletionFailure = {
  ok: false;
  code: string;
  status: number;
  message: string;
};

function toFailure(err: unknown): SelfDeletionFailure {
  const record = (err ?? {}) as { code?: unknown; status?: unknown; message?: unknown };
  if (typeof record.code === "string" && typeof record.status === "number") {
    return {
      ok: false,
      code: record.code,
      status: record.status,
      message: typeof record.message === "string" ? record.message : record.code,
    };
  }
  throw err;
}

export type RequestSelfDeletionFnResult =
  | {
      ok: true;
      cycleNo: number;
      cyclesRemaining: number;
      cyclesUsed: number;
      maxCycles: number;
    }
  | SelfDeletionFailure;

export type MySelfDeletionUsageFnResult =
  | {
      ok: true;
      cyclesUsed: number;
      extraGranted: number;
      cyclesRemaining: number;
      maxCycles: number;
      profileStatus: string | null;
      canDelete: boolean;
    }
  | SelfDeletionFailure;

/**
 * Delete the caller's own student account. Password + typed
 * confirmation are validated server-side; the account is anonymized
 * immediately (credentials invalidated, ID images deleted, sessions
 * revoked, academic history preserved). Rate-limited to 5 attempts
 * per hour per user (same shape as the faculty deletion-request
 * limit) — password guessing against this endpoint is bounded there.
 */
export const requestStudentSelfDeletion = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const record = (data ?? {}) as Record<string, unknown>;
    return {
      password: typeof record.password === "string" ? record.password : "",
      confirmation: typeof record.confirmation === "string" ? record.confirmation : "",
      reason: typeof record.reason === "string" ? record.reason : "",
    };
  })
  .handler(async ({ context, data }): Promise<RequestSelfDeletionFnResult> => {
    const { assertSameSiteRequest } = await import("@/lib/auth/isolation.server");
    assertSameSiteRequest();
    const rateLimit = await import("../rate-limit.server.ts");
    try {
      rateLimit.checkRateLimit(
        `self-deletion:user:${context.userId}`,
        rateLimit.SELF_DELETION_USER_LIMIT,
      );
    } catch (err) {
      if (err instanceof rateLimit.RateLimitError) return toFailure(err);
      throw err;
    }
    const { requestStudentSelfDeletionImpl } = await import("./self-deletion.server");
    try {
      const result = await requestStudentSelfDeletionImpl(context.userId, data);
      return { ok: true, ...result };
    } catch (err) {
      return toFailure(err);
    }
  });

/** Read the caller's own self-deletion usage (cycles used/remaining, can-delete). */
export const getMySelfDeletionUsage = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<MySelfDeletionUsageFnResult> => {
    const { getMySelfDeletionUsageImpl } = await import("./self-deletion.server");
    try {
      const result = await getMySelfDeletionUsageImpl(context.userId);
      return { ok: true, ...result };
    } catch (err) {
      return toFailure(err);
    }
  });

export type GrantSelfDeletionCycleFnResult =
  | { ok: true; cyclesRemaining: number }
  | SelfDeletionFailure;

/**
 * Platform-admin-only grant of one extra self-deletion cycle for an
 * email + student ID pair (the 6th sign-up path). The pair need not
 * currently be cap-blocked — a grant may be issued in advance — but
 * the reason is required and the grant is audited.
 */
export const grantSelfDeletionCycle = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const record = (data ?? {}) as Record<string, unknown>;
    return {
      email: typeof record.email === "string" ? record.email : "",
      studentId: typeof record.studentId === "string" ? record.studentId : "",
      reason: typeof record.reason === "string" ? record.reason : "",
    };
  })
  .handler(async ({ context, data }): Promise<GrantSelfDeletionCycleFnResult> => {
    const { grantExtraSelfDeletionCycle } = await import("./self-deletion-ledger.server");
    const { normalizeStudentId } = await import("./normalize-student-id");
    const { getSql } = await import("../db.ts");
    const sql = await getSql();
    const db = { query: async (text: string, params: unknown[] = []) => sql.query(text, params) };
    try {
      const result = await grantExtraSelfDeletionCycle(
        context.userId,
        {
          emailNormalized: data.email.trim().toLowerCase(),
          studentIdNormalized: normalizeStudentId(data.studentId),
          reason: data.reason,
        },
        { db },
      );
      return { ok: true, cyclesRemaining: result.cyclesRemaining };
    } catch (err) {
      return toFailure(err);
    }
  });
