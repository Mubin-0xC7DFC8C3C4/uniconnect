/**
 * Client-safe `createServerFn` wrappers for Result Admin + student
 * results. Handlers dynamically import the server-only implementations.
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import type { ResultPreview, ResultUploadRow } from "./admin.server";
import type { MyResults } from "./student.server";

export type { ResultPreview, ResultRecordRow, ResultUploadRow, ResultValidation, ReplacementRequestRow, SkippedResultRecordRow, RematchPendingSummary } from "./admin.server";
export type { MyResultRow, MyResultSemester, MyResults } from "./student.server";

function asRecord(data: unknown): Record<string, unknown> {
  return (data ?? {}) as Record<string, unknown>;
}

function asString(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function asId(v: unknown, what: string): string {
  const id = asString(v).trim();
  if (!id) throw new Error(`INVALID_INPUT: ${what} is required.`);
  return id;
}

export const getMyResults = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<MyResults> => {
    const { getMyResultsImpl } = await import("./student.server");
    return getMyResultsImpl(context.userId);
  });

export const listResultUploads = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<{ uploads: ResultUploadRow[] }> => {
    const { listResultUploadsImpl } = await import("./admin.server");
    return listResultUploadsImpl(context.userId);
  });

export const createResultUpload = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    const filename = asString(d.filename).trim();
    const base64 = asString(d.base64);
    if (!filename) throw new Error("INVALID_INPUT: filename is required.");
    if (!base64) throw new Error("INVALID_INPUT: file contents are required.");
    return {
      filename,
      base64,
    };
  })
  .handler(async ({ data, context }) => {
    const { createResultUploadImpl } = await import("./admin.server");
    return createResultUploadImpl(context.userId, data);
  });

export const startResultExtraction = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => ({ uploadId: asId(asRecord(data).uploadId, "upload id") }))
  .handler(async ({ data, context }) => {
    const { startResultExtractionImpl } = await import("./admin.server");
    return startResultExtractionImpl(context.userId, data.uploadId);
  });

export const getResultUpload = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((data: unknown) => ({ uploadId: asId(asRecord(data).uploadId, "upload id") }))
  .handler(async ({ data, context }): Promise<ResultPreview> => {
    const { getResultUploadImpl } = await import("./admin.server");
    return getResultUploadImpl(context.userId, data.uploadId);
  });

export const correctResultRecord = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    const attemptType = asString(d.attemptType);
    if (attemptType && !["regular", "retake", "supplementary"].includes(attemptType)) {
      throw new Error("INVALID_INPUT: attempt type must be regular, retake or supplementary.");
    }
    return {
      recordId: asId(d.recordId, "record id"),
      studentIdRaw: asString(d.studentIdRaw) || undefined,
      courseCodeRaw: asString(d.courseCodeRaw) || undefined,
      letterGrade:
        d.letterGrade === null ? null : asString(d.letterGrade) || undefined,
      gradePoint:
        d.gradePoint === null ? null : asString(d.gradePoint) || undefined,
      confirmRetake: d.confirmRetake === true,
      reason: asString(d.reason),
      // D1: the Admin selects the attempt type when the PDF did not
      // determine it (or determined it wrong).
      attemptType: (attemptType || undefined) as "regular" | "retake" | "supplementary" | undefined,
    };
  })
  .handler(async ({ data, context }) => {
    const { correctResultRecordImpl } = await import("./admin.server");
    return correctResultRecordImpl(context.userId, data);
  });

export const publishResults = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => ({ uploadId: asId(asRecord(data).uploadId, "upload id") }))
  .handler(async ({ data, context }) => {
    const { publishResultsImpl } = await import("./admin.server");
    return publishResultsImpl(context.userId, data.uploadId);
  });

/** CB-2: list an upload's page pairs with their override state (admin-only). */
export const listResultPairs = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((data: unknown) => ({ uploadId: asId(asRecord(data).uploadId, "upload id") }))
  .handler(async ({ data, context }) => {
    const { listResultPairsImpl } = await import("./pairing-rows.server");
    const { getSql } = await import("../db.ts");
    const sql = await getSql();
    const db = { query: async (text: string, params: unknown[] = []) => sql.query(text, params) };
    return listResultPairsImpl(context.userId, data.uploadId, { db });
  });

/** CB-2: per-pair audited override (admin-only, reason required). */
export const createPairOverride = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    return { pairId: asId(d.pairId, "pair id"), reason: asString(d.reason) };
  })
  .handler(async ({ data, context }) => {
    const { createPairOverrideImpl } = await import("./pairing-rows.server");
    const { getSql } = await import("../db.ts");
    const sql = await getSql();
    const db = { query: async (text: string, params: unknown[] = []) => sql.query(text, params) };
    return createPairOverrideImpl(context.userId, data, { db });
  });

/** 0032: void one unpublished result record (admin-only, reason required). */
export const voidResultRecord = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    return { recordId: asId(d.recordId, "record id"), reason: asString(d.reason) };
  })
  .handler(async ({ data, context }) => {
    const { voidResultRecordImpl } = await import("./admin.server");
    return voidResultRecordImpl(context.userId, data);
  });

export const finalizeCgpa = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    return {
      academicSessionId: asId(d.academicSessionId, "academic session id"),
      semesterId: asId(d.semesterId, "semester id"),
    };
  })
  .handler(async ({ data, context }) => {
    const { finalizeCgpaImpl } = await import("./admin.server");
    return finalizeCgpaImpl(context.userId, data);
  });

/** D4: the Skipped Records list — retained invalid_course records with their raw data, skip reason and PDF reference (admin-only). */
export const listSkippedResultRecords = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((data: unknown) => ({ uploadId: asString(asRecord(data).uploadId) || undefined }))
  .handler(async ({ data, context }) => {
    const { listSkippedResultRecordsImpl } = await import("./admin.server");
    return listSkippedResultRecordsImpl(context.userId, { uploadId: data.uploadId ?? null });
  });

/** D4: re-match one skipped record in place, after the course was created/linked (admin-only). */
export const rematchResultRecord = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    return { recordId: asId(d.recordId, "record id"), reason: asString(d.reason) };
  })
  .handler(async ({ data, context }) => {
    const { rematchResultRecordImpl } = await import("./admin.server");
    return rematchResultRecordImpl(context.userId, data);
  });

/** D4: bulk re-match of one upload's skipped records (admin-only). */
export const rematchSkippedRecords = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => ({ uploadId: asId(asRecord(data).uploadId, "upload id") }))
  .handler(async ({ data, context }) => {
    const { rematchSkippedRecordsImpl } = await import("./admin.server");
    return rematchSkippedRecordsImpl(context.userId, data);
  });

/** D7: list replacement requests (admin-only). */
export const listReplacementRequests = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }) => {
    const { listReplacementRequestsImpl } = await import("./admin.server");
    return listReplacementRequestsImpl(context.userId);
  });

/**
 * D7: request a replacement for a published result (admin-only).
 * From a duplicate record, pass its id as `sourceRecordId` — the
 * published attempt-1 target is resolved server-side and the
 * proposed values default to the duplicate's own grades.
 */
export const requestReplacement = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    const gradePoint = d.proposedGradePoint === null || d.proposedGradePoint === "" ? null : Number(d.proposedGradePoint);
    if (gradePoint !== null && !Number.isFinite(gradePoint)) {
      throw new Error("INVALID_INPUT: proposed grade point must be a number.");
    }
    return {
      resultRecordId: asString(d.resultRecordId) || undefined,
      sourceRecordId: asString(d.sourceRecordId) || undefined,
      proposedLetterGrade: asString(d.proposedLetterGrade) || undefined,
      proposedGradePoint: gradePoint ?? undefined,
      reason: asString(d.reason),
    };
  })
  .handler(async ({ data, context }) => {
    const { requestReplacementImpl } = await import("./admin.server");
    return requestReplacementImpl(context.userId, data);
  });

/** D7: approve a replacement request — the published result is updated only now (Super Admin only). */
export const approveReplacement = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    return { requestId: asId(d.requestId, "request id"), reason: asString(d.reason) };
  })
  .handler(async ({ data, context }) => {
    const { approveReplacementImpl } = await import("./admin.server");
    return approveReplacementImpl(context.userId, data);
  });

/** D7: reject a replacement request — the published result stays untouched (Super Admin only). */
export const rejectReplacement = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    return { requestId: asId(d.requestId, "request id"), reason: asString(d.reason) };
  })
  .handler(async ({ data, context }) => {
    const { rejectReplacementImpl } = await import("./admin.server");
    return rejectReplacementImpl(context.userId, data);
  });

/** Generalised pending re-match for one upload (admin-only): unknown_student + invalid_course re-resolved with course auto-create; inconsistent ids filled. */
export const rematchPendingRecords = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => ({ uploadId: asId(asRecord(data).uploadId, "upload id") }))
  .handler(async ({ data, context }) => {
    const { rematchPendingRecordsImpl } = await import("./admin.server");
    return rematchPendingRecordsImpl(context.userId, data);
  });
