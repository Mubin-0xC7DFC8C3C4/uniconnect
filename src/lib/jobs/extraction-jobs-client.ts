/** Thin typed client for the extraction background-job endpoints. */
import {
  getExtractionJobStatusFn,
  resumeExtractionJobFn,
  type ExtractionJobKind,
  type ExtractionJobState,
  type ExtractionJobStatus,
} from "@/lib/jobs/extraction-jobs.functions";

export type { ExtractionJobKind, ExtractionJobState, ExtractionJobStatus };

export function fetchExtractionJobStatus(
  kind: ExtractionJobKind,
  uploadId: string,
): Promise<ExtractionJobStatus> {
  return getExtractionJobStatusFn({ data: { kind, uploadId } });
}

export function resumeExtractionJob(
  kind: ExtractionJobKind,
  uploadId: string,
): Promise<{ uploadId: string; status: string; resumedFrom: string }> {
  return resumeExtractionJobFn({ data: { kind, uploadId } });
}
