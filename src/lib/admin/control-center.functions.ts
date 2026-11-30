/**
 * Client-safe `createServerFn` wrappers for the Admin Control Center.
 * Handlers dynamically import `./control-center.server` (server-only).
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import type {
  AcademicKind,
  AcademicListResult,
  ActivityEntry,
  ApprovalItem,
  OverviewResult,
  PolicyRow,
  StudentDetail,
  StudentListResult,
} from "./control-center.server";

export type {
  AcademicKind,
  AcademicListResult,
  ActivityEntry,
  ApprovalItem,
  OverviewResult,
  PolicyRow,
  StudentDetail,
  StudentListResult,
} from "./control-center.server";

function asRecord(data: unknown): Record<string, unknown> {
  return (data ?? {}) as Record<string, unknown>;
}

function asString(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function asPage(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 1;
}

const ACADEMIC_KINDS: AcademicKind[] = [
  "department", "program", "batch", "section", "session",
  "semester", "course", "offering", "enrollment", "policy",
];

function asKind(v: unknown): AcademicKind {
  if (typeof v === "string" && (ACADEMIC_KINDS as string[]).includes(v)) {
    return v as AcademicKind;
  }
  throw new Error("INVALID_INPUT: unknown academic record kind.");
}

export const getAdminOverview = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<OverviewResult> => {
    const { getOverviewImpl } = await import("./control-center.server");
    return getOverviewImpl(context.userId);
  });

export const listAdminStudents = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    return {
      q: asString(d.q),
      status: asString(d.status, "all"),
      department: asString(d.department),
      batch: asString(d.batch),
      page: asPage(d.page),
    };
  })
  .handler(async ({ data, context }): Promise<StudentListResult> => {
    const { listStudentsImpl } = await import("./control-center.server");
    return listStudentsImpl(context.userId, data);
  });

export const getAdminStudentDetail = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const id = asString(asRecord(data).userId).trim();
    if (!id) throw new Error("INVALID_INPUT: student user id is required.");
    return { userId: id };
  })
  .handler(async ({ data, context }): Promise<StudentDetail> => {
    const { getStudentDetailImpl } = await import("./control-center.server");
    return getStudentDetailImpl(context.userId, data.userId);
  });

export const setAdminStudentStatus = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    const userId = asString(d.userId).trim();
    if (!userId) throw new Error("INVALID_INPUT: student user id is required.");
    if (d.action !== "suspend" && d.action !== "reactivate") {
      throw new Error("INVALID_INPUT: action must be suspend or reactivate.");
    }
    return { userId, action: (d.action === "suspend" ? "suspend" : "reactivate") as "suspend" | "reactivate", reason: asString(d.reason) };
  })
  .handler(async ({ data, context }) => {
    const { setStudentStatusImpl } = await import("./control-center.server");
    return setStudentStatusImpl(context.userId, data);
  });

export const listAcademicRecords = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    return { kind: asKind(d.kind), q: asString(d.q) };
  })
  .handler(async ({ data, context }): Promise<AcademicListResult> => {
    const { listAcademicImpl } = await import("./control-center.server");
    return listAcademicImpl(context.userId, data);
  });

export const saveAcademicRecord = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    const fields = d.fields;
    if (typeof fields !== "object" || fields === null || Array.isArray(fields)) {
      throw new Error("INVALID_INPUT: fields must be an object.");
    }
    const id = asString(d.id).trim();
    return {
      kind: asKind(d.kind),
      id: id || null,
      fields: fields as Record<string, unknown>,
    };
  })
  .handler(async ({ data, context }) => {
    const { saveAcademicImpl } = await import("./control-center.server");
    return saveAcademicImpl(context.userId, data);
  });

export const deleteAcademicRecord = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    const id = asString(d.id).trim();
    if (!id) throw new Error("INVALID_INPUT: record id is required.");
    return { kind: asKind(d.kind), id };
  })
  .handler(async ({ data, context }) => {
    const { deleteAcademicImpl } = await import("./control-center.server");
    return deleteAcademicImpl(context.userId, data);
  });

export const getAdminPolicies = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<{ policies: PolicyRow[]; missing: string[] }> => {
    const { getPoliciesImpl } = await import("./control-center.server");
    return getPoliciesImpl(context.userId);
  });

export const setAdminPolicy = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    const key = asString(d.key).trim();
    if (!key) throw new Error("INVALID_INPUT: policy key is required.");
    return { key, value: d.value };
  })
  .handler(async ({ data, context }) => {
    const { setPolicyImpl } = await import("./control-center.server");
    return setPolicyImpl(context.userId, data);
  });

export const listAdminApprovals = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<{ items: ApprovalItem[] }> => {
    const { listApprovalsImpl } = await import("./control-center.server");
    return listApprovalsImpl(context.userId);
  });

export const listAdminActivity = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const d = asRecord(data);
    return { q: asString(d.q), action: asString(d.action), page: asPage(d.page) };
  })
  .handler(async ({ data, context }) => {
    const { listActivityImpl } = await import("./control-center.server");
    return listActivityImpl(context.userId, data);
  });

export const retryFailedNotification = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const id = asString(asRecord(data).id).trim();
    if (!id) throw new Error("INVALID_INPUT: a notification id is required.");
    return { id };
  })
  .handler(async ({ data, context }) => {
    const { retryFailedNotificationImpl } = await import("./control-center.server");
    return retryFailedNotificationImpl(context.userId, data.id);
  });
