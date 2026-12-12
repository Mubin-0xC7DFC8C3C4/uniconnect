/** Thin typed client for Result Admin + student results endpoints. */
import {
  approveReplacement as approveReplacementFn,
  correctResultRecord as correctResultRecordFn,
  createPairOverride as createPairOverrideFn,
  createResultUpload as createResultUploadFn,
  finalizeCgpa as finalizeCgpaFn,
  getMyResults as getMyResultsFn,
  getResultUpload as getResultUploadFn,
  listReplacementRequests as listReplacementRequestsFn,
  listResultPairs as listResultPairsFn,
  listResultUploads as listResultUploadsFn,
  listSkippedResultRecords as listSkippedResultRecordsFn,
  publishResults as publishResultsFn,
  rejectReplacement as rejectReplacementFn,
  rematchPendingRecords as rematchPendingRecordsFn,
  rematchResultRecord as rematchResultRecordFn,
  rematchSkippedRecords as rematchSkippedRecordsFn,
  requestReplacement as requestReplacementFn,
  startResultExtraction as startResultExtractionFn,
  voidResultRecord as voidResultRecordFn,
  type MyResults,
  type RematchPendingSummary,
  type ReplacementRequestRow,
  type ResultPreview,
  type ResultUploadRow,
  type SkippedResultRecordRow,
} from "@/lib/results/results.functions";
import { fileToBase64 } from "@/lib/routine/routine-client";
import type { ResultPairRow } from "@/lib/results/pairing-rows.server";
import type { ResultPublishAccounting } from "@/lib/publish-accounting";

export type { MyResults, RematchPendingSummary, ReplacementRequestRow, ResultPreview, ResultUploadRow, ResultPairRow, SkippedResultRecordRow };
export { fileToBase64 };

export function fetchMyResults(): Promise<MyResults> {
  return getMyResultsFn();
}

export function fetchResultUploads(): Promise<{ uploads: ResultUploadRow[] }> {
  return listResultUploadsFn();
}

export function uploadResultPdf(
  filename: string,
  base64: string,
): Promise<{ uploadId: string }> {
  return createResultUploadFn({
    data: {
      filename,
      base64,
    },
  });
}

export function startResultExtraction(uploadId: string): Promise<{ uploadId: string; status: string }> {
  return startResultExtractionFn({ data: { uploadId } });
}

export function fetchResultUpload(uploadId: string): Promise<ResultPreview> {
  return getResultUploadFn({ data: { uploadId } });
}

export function correctResultRecord(
  recordId: string,
  input: {
    studentIdRaw?: string;
    courseCodeRaw?: string;
    letterGrade?: string | null;
    gradePoint?: string | null;
    confirmRetake?: boolean;
    reason?: string;
    attemptType?: "regular" | "retake" | "supplementary";
  },
): Promise<{ recordId: string; matchStatus: string; attemptNo: number }> {
  return correctResultRecordFn({ data: { recordId, ...input } });
}

/** D4: the Skipped Records list (all uploads, or one upload). */
export function fetchSkippedResultRecords(uploadId?: string): Promise<{ records: SkippedResultRecordRow[] }> {
  return listSkippedResultRecordsFn({ data: { uploadId } });
}

/** D4: re-match one skipped record in place. */
export function rematchResultRecord(recordId: string, reason?: string): Promise<{ recordId: string; matchStatus: string; attemptNo: number }> {
  return rematchResultRecordFn({ data: { recordId, reason: reason ?? "" } });
}

/** D4: bulk re-match of one upload's skipped records. */
export function rematchSkippedRecords(uploadId: string): Promise<{ rematched: number; matched: number; stillSkipped: number }> {
  return rematchSkippedRecordsFn({ data: { uploadId } });
}

/** D7: list replacement requests. */
export function fetchReplacementRequests(): Promise<{ requests: ReplacementRequestRow[] }> {
  return listReplacementRequestsFn();
}

/** D7: request a replacement from a duplicate record (proposed values default to the duplicate's grades). */
export function requestReplacement(
  input: {
    sourceRecordId?: string;
    resultRecordId?: string;
    proposedLetterGrade?: string;
    proposedGradePoint?: number | null;
    reason: string;
  },
): Promise<{ requestId: string }> {
  return requestReplacementFn({ data: input });
}

/** D7: approve a replacement request (reason required). */
export function approveReplacement(requestId: string, reason: string): Promise<{ requestId: string; recordId: string }> {
  return approveReplacementFn({ data: { requestId, reason } });
}

/** D7: reject a replacement request (reason required). */
export function rejectReplacement(requestId: string, reason: string): Promise<{ requestId: string }> {
  return rejectReplacementFn({ data: { requestId, reason } });
}

export function publishResults(uploadId: string): Promise<{ published: number; accounting: ResultPublishAccounting }> {
  return publishResultsFn({ data: { uploadId } });
}

export function finalizeCgpa(
  academicSessionId: string,
  semesterId: string,
): Promise<{ students: number; finalized: number; skippedNoCredit: number }> {
  return finalizeCgpaFn({ data: { academicSessionId, semesterId } });
}

/** CB-2: list an upload's page pairs with their override state. */
export function fetchResultPairs(uploadId: string): Promise<{ pairs: ResultPairRow[] }> {
  return listResultPairsFn({ data: { uploadId } });
}

/** CB-2: per-pair audited override (misaligned / truncated pairs only). */
export function createPairOverride(pairId: string, reason: string): Promise<{ pairId: string; overridden: true }> {
  return createPairOverrideFn({ data: { pairId, reason } });
}

/** 0032: void one unpublished result record (reason required). */
export function voidResultRecord(recordId: string, reason: string): Promise<{ recordId: string; isVoided: true }> {
  return voidResultRecordFn({ data: { recordId, reason } });
}

/** Generalised pending re-match for one upload (course auto-create included). */
export function rematchPendingRecords(uploadId: string): Promise<RematchPendingSummary> {
  return rematchPendingRecordsFn({ data: { uploadId } });
}
