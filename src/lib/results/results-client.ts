/** Thin typed client for Result Admin + student results endpoints. */
import {
  correctResultRecord as correctResultRecordFn,
  createPairOverride as createPairOverrideFn,
  createResultUpload as createResultUploadFn,
  finalizeCgpa as finalizeCgpaFn,
  getMyResults as getMyResultsFn,
  getResultUpload as getResultUploadFn,
  listResultPairs as listResultPairsFn,
  listResultUploads as listResultUploadsFn,
  publishResults as publishResultsFn,
  startResultExtraction as startResultExtractionFn,
  voidResultRecord as voidResultRecordFn,
  type MyResults,
  type ResultPreview,
  type ResultUploadRow,
} from "@/lib/results/results.functions";
import { fileToBase64 } from "@/lib/routine/routine-client";
import type { ResultPairRow } from "@/lib/results/pairing-rows.server";

export type { MyResults, ResultPreview, ResultUploadRow, ResultPairRow };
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
  academicSessionId?: string | null,
  semesterId?: string | null,
): Promise<{ uploadId: string }> {
  return createResultUploadFn({
    data: {
      filename,
      base64,
      academicSessionId: academicSessionId ?? null,
      semesterId: semesterId ?? null,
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
  },
): Promise<{ recordId: string; matchStatus: string; attemptNo: number }> {
  return correctResultRecordFn({ data: { recordId, ...input } });
}

export function publishResults(uploadId: string): Promise<{ published: number }> {
  return publishResultsFn({ data: { uploadId } });
}

export function finalizeCgpa(
  academicSessionId: string,
  semesterId: string,
): Promise<{ students: number; finalized: number }> {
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
