/** Thin typed client for Routine Admin + student routine endpoints. */
import {
  correctRoutineEntry as correctRoutineEntryFn,
  createRoutineUpload as createRoutineUploadFn,
  getMyRoutine as getMyRoutineFn,
  getRoutineUpload as getRoutineUploadFn,
  listRoutineUploads as listRoutineUploadsFn,
  publishRoutine as publishRoutineFn,
  resolveRoutineConflict as resolveRoutineConflictFn,
  restoreRoutine as restoreRoutineFn,
  startRoutineExtraction as startRoutineExtractionFn,
  type MyRoutine,
  type RoutinePreview,
  type RoutineUploadRow,
} from "@/lib/routine/routine.functions";

import type { RoutinePublishAccounting } from "@/lib/publish-accounting";

export type { MyRoutine, RoutinePreview, RoutineUploadRow };

export function fetchMyRoutine(): Promise<MyRoutine> {
  return getMyRoutineFn();
}

export function fetchRoutineUploads(): Promise<{ uploads: RoutineUploadRow[] }> {
  return listRoutineUploadsFn();
}

export function uploadRoutinePdf(
  filename: string,
  base64: string,
): Promise<{ uploadId: string }> {
  return createRoutineUploadFn({ data: { filename, base64 } });
}

export function startRoutineExtraction(uploadId: string): Promise<{ uploadId: string; status: string }> {
  return startRoutineExtractionFn({ data: { uploadId } });
}

export function fetchRoutineUpload(uploadId: string): Promise<RoutinePreview> {
  return getRoutineUploadFn({ data: { uploadId } });
}

export function correctRoutineEntry(
  entryId: string,
  input: { courseShortForm?: string; room?: string | null; facultyShortForm?: string; reason?: string },
): Promise<{ entryId: string; matchStatus: string }> {
  return correctRoutineEntryFn({ data: { entryId, ...input } });
}

export function resolveRoutineConflict(
  entryId: string,
  action: "delete_entry" | "change_room",
  newRoom?: string,
  reason?: string,
): Promise<{ entryId: string; action: string }> {
  return resolveRoutineConflictFn({ data: { entryId, action, newRoom, reason } });
}

export function publishRoutine(uploadId: string): Promise<{ versionNo: number; entries: number; sessionActivated: boolean; accounting: RoutinePublishAccounting; forcePublished: boolean; conflictsOverridden: { total: number; byType: Record<string, number> } }> {
  return publishRoutineFn({ data: { uploadId } });
}

export function restoreRoutine(
  versionId: string,
): Promise<{ versionNo: number; sourceVersionNo: number; entries: number; accounting: RoutinePublishAccounting }> {
  return restoreRoutineFn({ data: { versionId } });
}

/** Read a File as base64 (without the data-URL prefix) for PDF upload. */
export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      resolve(result.includes(",") ? result.split(",")[1] : result);
    };
    reader.onerror = () => reject(new Error("Could not read the selected file."));
    reader.readAsDataURL(file);
  });
}
