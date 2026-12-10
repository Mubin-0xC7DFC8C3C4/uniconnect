/** Thin typed client for the academic-information completion endpoints. */
import {
  getAcademicCompletionStatus as getAcademicCompletionStatusFn,
  submitAcademicCompletion as submitAcademicCompletionFn,
  type AcademicCompletionResult,
  type AcademicCompletionStatus,
} from "@/lib/registration/academic-completion.functions";

export type { AcademicCompletionResult, AcademicCompletionStatus };

export function fetchAcademicCompletionStatus(): Promise<AcademicCompletionStatus> {
  return getAcademicCompletionStatusFn();
}

export function submitAcademicCompletion(input: {
  departmentId: string;
  batchId: string;
  sectionId: string;
}): Promise<AcademicCompletionResult> {
  return submitAcademicCompletionFn({ data: input });
}
