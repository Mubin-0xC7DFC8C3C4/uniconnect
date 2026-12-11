/**
 * Client-safe `createServerFn` wrappers for Routine Admin + student
 * routine. Handlers dynamically import the server-only implementations.
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import type {
  RoutinePreview,
  RoutineUploadRow,
} from "./admin.server";
import type { MyRoutine } from "./student.server";

export type { RoutinePreview, RoutineUploadRow } from "./admin.server";
export type { MyRoutine, MyRoutineEntry } from "./student.server";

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

export const getMyRoutine = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<MyRoutine> => {
    const { getMyRoutineImpl } = await import("./student.server");
    return getMyRoutineImpl(context.userId);
  });

export const listRoutineUploads = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<{ uploads: RoutineUploadRow[] }> => {
    const { listRoutineUploadsImpl } = await import("./admin.server");
    return listRoutineUploadsImpl(context.userId);
  });

export const createRoutineUpload = createServerFn({ method: "POST" })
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
    const { createRoutineUploadImpl } = await import("./admin.server");
    return createRoutineUploadImpl(context.userId, data);
  });

export const startRoutineExtraction = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => ({ uploadId: asId(asRecord(data).uploadId, "upload id") }))
  .handler(async ({ data, context }) => {
    const { startRoutineExtractionImpl } = await import("./admin.server");
    return startRoutineExtractionImpl(context.userId, data.uploadId);
  });

export const getRoutineUpload = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((data: unknown) => ({ uploadId: asId(asRecord(data).uploadId, "upload id") }))
  .handler(async ({ data, context }): Promise<RoutinePreview> => {
    const { getRoutineUploadImpl } = await import("./admin.server");
    return getRoutineUploadImpl(context.userId, data.uploadId);
  });

export const correctRoutineEntry = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    return {
      entryId: asId(d.entryId, "entry id"),
      courseShortForm: asString(d.courseShortForm) || undefined,
      room: d.room === null ? null : asString(d.room) || undefined,
      facultyShortForm: asString(d.facultyShortForm) || undefined,
      reason: asString(d.reason),
    };
  })
  .handler(async ({ data, context }) => {
    const { correctRoutineEntryImpl } = await import("./admin.server");
    return correctRoutineEntryImpl(context.userId, data);
  });

export const resolveRoutineConflict = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    if (d.action !== "delete_entry" && d.action !== "change_room") {
      throw new Error("INVALID_INPUT: action must be delete_entry or change_room.");
    }
    return {
      entryId: asId(d.entryId, "entry id"),
      action: (d.action === "delete_entry" ? "delete_entry" : "change_room") as "delete_entry" | "change_room",
      newRoom: asString(d.newRoom) || undefined,
      reason: asString(d.reason),
    };
  })
  .handler(async ({ data, context }) => {
    const { resolveRoutineConflictImpl } = await import("./admin.server");
    return resolveRoutineConflictImpl(context.userId, data);
  });

export const publishRoutine = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => ({ uploadId: asId(asRecord(data).uploadId, "upload id") }))
  .handler(async ({ data, context }) => {
    const { publishRoutineImpl } = await import("./admin.server");
    return publishRoutineImpl(context.userId, data.uploadId);
  });

export const restoreRoutine = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => ({ versionId: asId(asRecord(data).versionId, "version id") }))
  .handler(async ({ data, context }) => {
    const { restoreRoutineVersionImpl } = await import("./admin.server");
    return restoreRoutineVersionImpl(context.userId, data.versionId);
  });
