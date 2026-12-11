/**
 * Client-safe `createServerFn` wrappers for the admin attendance
 * oversight surface (read-only; no migration).
 *
 * Same pattern as `./deletion-requests.functions.ts`: no server-only
 * imports here — the handler dynamically imports
 * `./attendance.server`. The platform-admin role is read from
 * `admin_roles` inside the implementation. Both endpoints are GET and
 * read-only; there is no write to rate-limit. The thin client
 * (`@/lib/admin-review.ts`) calls these wrappers; components never
 * touch this file directly.
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import type {
  AdminAttendanceCourseDetail,
  AdminAttendanceOverview,
} from "./attendance.server";

export type {
  AdminAttendanceCourseDetail,
  AdminAttendanceCourseRow,
  AdminAttendanceFilters,
  AdminAttendanceOverview,
  AdminAttendanceSessionRow,
  AdminAttendanceStudentRow,
  AdminAttendanceTotals,
} from "./attendance.server";

function asRecord(data: unknown): Record<string, unknown> {
  return (data ?? {}) as Record<string, unknown>;
}

function asString(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function asInt(v: unknown, fallback: number): number {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function filtersFrom(data: unknown): {
  sectionCourseId?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
} {
  const d = asRecord(data);
  return {
    sectionCourseId: asString(d.sectionCourseId) || undefined,
    from: asString(d.from) || undefined,
    to: asString(d.to) || undefined,
    limit: d.limit === undefined ? undefined : asInt(d.limit, 50),
    offset: d.offset === undefined ? undefined : asInt(d.offset, 0),
  };
}

/**
 * Per-course attendance aggregates (sessions held/cancelled,
 * present/absent, rate), with totals. Platform admin only.
 */
export const getAdminAttendanceOverview = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((data: unknown) => filtersFrom(data))
  .handler(async ({ data, context }): Promise<AdminAttendanceOverview> => {
    const { getAdminAttendanceOverviewImpl } = await import("./attendance.server");
    return getAdminAttendanceOverviewImpl(context.userId, data);
  });

/**
 * One course in detail: aggregate row, sessions newest-first, and a
 * per-student present/absent summary. 404 for an unknown course id.
 * Platform admin only.
 */
export const getAdminAttendanceCourse = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const id = asString(asRecord(data).sectionCourseId).trim();
    if (!id) throw new Error("INVALID_INPUT: section course id is required.");
    return { ...filtersFrom(data), sectionCourseId: id };
  })
  .handler(async ({ data, context }): Promise<AdminAttendanceCourseDetail> => {
    const { getAdminAttendanceCourseImpl } = await import("./attendance.server");
    return getAdminAttendanceCourseImpl(context.userId, data.sectionCourseId, data);
  });
