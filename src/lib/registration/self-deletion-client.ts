/**
 * Frontend client for student self-deletion (Part 2, owner directive
 * 2026-12-12 ~01:11 +06; migration 0047).
 *
 * Every call below is a TanStack Start `createServerFn` RPC —
 * `./self-deletion.functions.ts`. The Settings Account tab calls only
 * the exported functions below.
 *
 * Contract shapes (do not drift):
 * - getMySelfDeletionUsage() -> { cyclesUsed, extraGranted,
 *   cyclesRemaining, maxCycles, profileStatus, canDelete }
 * - requestStudentSelfDeletion({ password, confirmation, reason }) ->
 *   { cycleNo, cyclesRemaining, cyclesUsed, maxCycles } (409
 *   SELF_DELETION_LIMIT_REACHED when all 5 cycles are used; 401
 *   INVALID_PASSWORD; 403 when the profile is not active)
 * - grantSelfDeletionCycle({ email, studentId, reason }) -> admin
 *   only, { cyclesRemaining }
 */
import { ApiError } from "@/lib/registration-api";
import {
  getMySelfDeletionUsage as getMySelfDeletionUsageFn,
  grantSelfDeletionCycle as grantSelfDeletionCycleFn,
  requestStudentSelfDeletion as requestStudentSelfDeletionFn,
} from "@/lib/registration/self-deletion.functions";

function toApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if (err instanceof Error && err.message === "Unauthorized") {
    return new ApiError(401, "UNAUTHORIZED", "You are not signed in.");
  }
  return new ApiError(
    0,
    "NETWORK_ERROR",
    "Could not reach the server. Check your connection and try again.",
  );
}

export type MySelfDeletionUsage = {
  cyclesUsed: number;
  extraGranted: number;
  cyclesRemaining: number;
  maxCycles: number;
  profileStatus: string | null;
  canDelete: boolean;
};

export async function fetchMySelfDeletionUsage(): Promise<MySelfDeletionUsage> {
  let result: Awaited<ReturnType<typeof getMySelfDeletionUsageFn>>;
  try {
    result = await getMySelfDeletionUsageFn();
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
  return {
    cyclesUsed: result.cyclesUsed,
    extraGranted: result.extraGranted,
    cyclesRemaining: result.cyclesRemaining,
    maxCycles: result.maxCycles,
    profileStatus: result.profileStatus,
    canDelete: result.canDelete,
  };
}

export type RequestSelfDeletionResponse = {
  cycleNo: number;
  cyclesRemaining: number;
  cyclesUsed: number;
  maxCycles: number;
};

export async function requestSelfDeletion(input: {
  password: string;
  confirmation: string;
  reason?: string;
}): Promise<RequestSelfDeletionResponse> {
  let result: Awaited<ReturnType<typeof requestStudentSelfDeletionFn>>;
  try {
    result = await requestStudentSelfDeletionFn({ data: input });
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
  return {
    cycleNo: result.cycleNo,
    cyclesRemaining: result.cyclesRemaining,
    cyclesUsed: result.cyclesUsed,
    maxCycles: result.maxCycles,
  };
}

export async function grantSelfDeletionCycle(input: {
  email: string;
  studentId: string;
  reason: string;
}): Promise<{ cyclesRemaining: number }> {
  let result: Awaited<ReturnType<typeof grantSelfDeletionCycleFn>>;
  try {
    result = await grantSelfDeletionCycleFn({ data: input });
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
  return { cyclesRemaining: result.cyclesRemaining };
}
