/**
 * Thin typed client for the Admin Control Center endpoints.
 * Components call these; they call the `createServerFn` wrappers in
 * `./control-center.functions`, whose handlers run the server-only
 * implementations in `./control-center.server`.
 */
import {
  deleteAcademicRecord as deleteAcademicRecordFn,
  getAdminOverview,
  getAdminPolicies,
  getAdminStudentDetail,
  listAcademicRecords as listAcademicRecordsFn,
  listAdminActivity,
  listAdminApprovals,
  listAdminStudents,
  retryFailedNotification as retryFailedNotificationFn,
  saveAcademicRecord as saveAcademicRecordFn,
  setAdminPolicy as setAdminPolicyFn,
  setAdminStudentStatus as setAdminStudentStatusFn,
  type AcademicKind,
  type AcademicListResult,
  type ActivityEntry,
  type ApprovalItem,
  type OverviewResult,
  type PolicyRow,
  type StudentDetail,
  type StudentListResult,
} from "@/lib/admin/control-center.functions";

export type {
  AcademicKind,
  AcademicListResult,
  ActivityEntry,
  ApprovalItem,
  OverviewResult,
  PolicyRow,
  StudentDetail,
  StudentListResult,
};

export async function fetchAdminOverview(): Promise<OverviewResult> {
  return getAdminOverview();
}

export async function fetchAdminStudents(input: {
  q?: string;
  status?: string;
  department?: string;
  batch?: string;
  page?: number;
}): Promise<StudentListResult> {
  return listAdminStudents({ data: input });
}

export async function fetchAdminStudentDetail(userId: string): Promise<StudentDetail> {
  return getAdminStudentDetail({ data: { userId } });
}

export async function setStudentStatus(
  userId: string,
  action: "suspend" | "reactivate",
  reason?: string,
): Promise<{ userId: string; status: string }> {
  return setAdminStudentStatusFn({ data: { userId, action, reason: reason ?? "" } });
}

export async function fetchAcademicRecords(
  kind: AcademicKind,
  q?: string,
): Promise<AcademicListResult> {
  return listAcademicRecordsFn({ data: { kind, q: q ?? "" } });
}

export async function saveAcademicRecord(
  kind: AcademicKind,
  fields: Record<string, unknown>,
  id?: string | null,
): Promise<{ id: string }> {
  return saveAcademicRecordFn({ data: { kind, fields, id: id ?? null } });
}

export async function deleteAcademicRecord(
  kind: AcademicKind,
  id: string,
): Promise<{ id: string }> {
  return deleteAcademicRecordFn({ data: { kind, id } });
}

export async function fetchAdminPolicies(): Promise<{
  policies: PolicyRow[];
  missing: string[];
}> {
  return getAdminPolicies();
}

export async function setAdminPolicy(
  key: string,
  value: unknown,
): Promise<{ key: string }> {
  return setAdminPolicyFn({ data: { key, value } });
}

export async function fetchAdminApprovals(): Promise<{ items: ApprovalItem[] }> {
  return listAdminApprovals();
}

/** Re-queue one terminally failed notification email for another send attempt. */
export async function retryFailedNotification(
  id: string,
): Promise<{ id: string; status: string }> {
  return retryFailedNotificationFn({ data: { id } });
}

export async function fetchAdminActivity(input: {
  q?: string;
  action?: string;
  page?: number;
}): Promise<{
  items: import("./control-center.server").ActivityEntry[];
  total: number;
  page: number;
  pageSize: number;
}> {
  return listAdminActivity({ data: input });
}
