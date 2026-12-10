/**
 * Client-safe `createServerFn` wrappers for the existing-student
 * academic-information completion (Phase 2F, D-9). Handlers
 * dynamically import the server-only implementation; the caller is
 * the authenticated student (from `authMiddleware`) — there is no
 * student-id parameter to manipulate, and the implementation refuses
 * every non-`active` profile with 403.
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import type {
  AcademicCompletionResult,
  AcademicCompletionStatus,
} from "./academic-completion.server";

export type { AcademicCompletionResult, AcademicCompletionStatus } from "./academic-completion.server";

function asRecord(data: unknown): Record<string, unknown> {
  return (data ?? {}) as Record<string, unknown>;
}

function asString(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** Whether the caller still needs to complete their academic information. */
export const getAcademicCompletionStatus = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<AcademicCompletionStatus> => {
    const { getAcademicCompletionStatusImpl } = await import("./academic-completion.server");
    return getAcademicCompletionStatusImpl(context.userId);
  });

/**
 * Submit the student's confirmed Department / Batch / Section. The
 * selection is validated against the academic core server-side; a
 * partial selection is refused with 400, never silently completed.
 */
export const submitAcademicCompletion = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    return {
      departmentId: asString(d.departmentId),
      batchId: asString(d.batchId),
      sectionId: asString(d.sectionId),
    };
  })
  .handler(async ({ data, context }): Promise<AcademicCompletionResult> => {
    const { submitAcademicCompletionImpl } = await import("./academic-completion.server");
    return submitAcademicCompletionImpl(context.userId, data);
  });
