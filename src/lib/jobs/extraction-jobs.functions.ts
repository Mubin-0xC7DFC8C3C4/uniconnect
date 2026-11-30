/**
 * Client-safe `createServerFn` wrappers for the extraction background
 * jobs (Phase 2 Stage B, Agent 3's `extraction-jobs.server.ts`).
 *
 * The job state is DERIVED from the upload row (`status` +
 * `extraction_summary` + `updated_at` heartbeat) — see the server
 * module's header for the full contract. Admin UI polls
 * `getExtractionJobStatus` every ~5 s while the job is queued or
 * processing, and calls `resumeExtractionJob` from `stalled` /
 * `failed` (Resume re-runs from page 1 and replaces the upload's
 * records/entries). Both endpoints are admin-only.
 *
 * Handlers dynamically import the server-only implementations.
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import type { DbPort } from "../registration/register.server.ts";
import type {
  ExtractionJobKind,
  ExtractionJobStatus,
} from "./extraction-jobs.server";

export type { ExtractionJobKind, ExtractionJobState, ExtractionJobStatus } from "./extraction-jobs.server";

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

function asKind(v: unknown): ExtractionJobKind {
  if (v === "routine" || v === "result") return v;
  throw new Error("INVALID_INPUT: kind must be routine or result.");
}

async function resolveDb(): Promise<DbPort> {
  const { getSql } = await import("../db.ts");
  const sql = await getSql();
  return { query: async (text: string, params: unknown[] = []) => sql.query(text, params) };
}

export const getExtractionJobStatusFn = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    return { kind: asKind(d.kind), uploadId: asId(d.uploadId, "upload id") };
  })
  .handler(async ({ data, context }): Promise<ExtractionJobStatus> => {
    const { getExtractionJobStatus } = await import("./extraction-jobs.server");
    const { requireAdmin } = await import("../admin/control-center.server");
    const db = await resolveDb();
    await requireAdmin(db, context.userId);
    return getExtractionJobStatus(db, data.kind, data.uploadId);
  });

export const resumeExtractionJobFn = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    return { kind: asKind(d.kind), uploadId: asId(d.uploadId, "upload id") };
  })
  .handler(async ({ data, context }): Promise<{ uploadId: string; status: string; resumedFrom: string }> => {
    const { resumeExtractionJob } = await import("./extraction-jobs.server");
    const { requireAdmin } = await import("../admin/control-center.server");
    const db = await resolveDb();
    await requireAdmin(db, context.userId);
    return resumeExtractionJob(db, data.kind, data.uploadId, context.userId);
  });
