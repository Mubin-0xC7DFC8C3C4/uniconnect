/**
 * Admin Control Center — server implementations (Phase 2 Stage B).
 *
 * Plain async functions over an injectable `DbPort` (same pattern as
 * `src/lib/admin/suspend.server.ts`), so `node:test` drives them against
 * a fresh PGLite DB and never needs a live database. Every function takes
 * the already-authenticated admin `userId` and calls `requireAdmin`,
 * which reads the role from `admin_roles` — never from a client flag.
 * Historical note: a `university_moderator` used to be scoped to their
 * university wherever a university column existed; a `platform_admin`
 * is unscoped. The `university_moderator` role was removed by
 * migration 0034 (2026-12-10); exactly one role value,
 * `platform_admin`, remains, so no university scoping exists any more
 * and the dead moderator comparisons were deleted.
 *
 * Nothing here invents data: every count, row and warning comes from a
 * real table. Tables that do not exist yet in a given deployment surface
 * as a thrown error, never as a fabricated zero — the UI shows the
 * error state instead.
 */
import type { DbPort } from "../registration/register.server.ts";
import { requeueOutboxEmail } from "../email-outbox.server.ts";
import { sessionHasBothMilestones } from "../academic/session.server.ts";
import { policyLabel } from "./audit-labels.ts";
import {
  isAdminRole,
  isValidAdminScope,
  type AdminRole,
} from "./review-decisions.ts";
import { suspendStudentImpl } from "./suspend.server.ts";

export type { DbPort };

/** JSON value as stored in jsonb columns — the only shape that may cross the RPC boundary. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export function toJsonValue(value: unknown): JsonValue {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(toJsonValue);
  if (typeof value === "object") {
    const out: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = toJsonValue(v);
    return out;
  }
  return String(value);
}

/** 403 — the caller is signed in but holds no admin role. */
export class AdminForbiddenError extends Error {
  readonly status = 403;
  constructor() {
    super("Forbidden: an admin role is required.");
    this.name = "AdminForbiddenError";
  }
}

/** 409 — a second academic session was activated while one is already active. */
export class AcademicSessionConflictError extends Error {
  readonly status = 409;
  readonly code = "ACTIVE_SESSION_EXISTS";
  constructor() {
    super(
      "Conflict: another academic session is already active. Deactivate it before activating a new session.",
    );
    this.name = "AcademicSessionConflictError";
  }
}

/**
 * True ONLY for the P-1 partial unique index violation: a second
 * academic session being activated while one is already active.
 * Matched by index name — Postgres reports the violated index as
 * `constraint` and always names it in the message — so any other
 * 23505 (e.g. the `academic_sessions` (term, year) unique) is NOT
 * translated and still surfaces as a raw error.
 */
function isActiveSessionConflict(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const code = (err as { code?: unknown }).code;
  const constraint = (err as { constraint?: unknown }).constraint;
  const message = err instanceof Error ? err.message : "";
  const namesIndex =
    constraint === "uq_academic_sessions_one_active" ||
    message.includes("uq_academic_sessions_one_active");
  if (!namesIndex) return false;
  return code === undefined || code === "23505";
}

async function resolveDb(deps: { db?: DbPort }): Promise<DbPort> {
  if (deps.db) return deps.db;
  const { getSql } = await import("../db.ts");
  const sql = await getSql();
  return { query: async (text, params = []) => sql.query(text, params) };
}

export async function requireAdmin(
  db: DbPort,
  userId: string,
): Promise<{ role: AdminRole; university: string | null }> {
  const rows = await db.query(
    `select role, university from admin_roles where user_id = $1 limit 1`,
    [userId],
  );
  const row = rows[0];
  if (!row || !isAdminRole(row.role)) throw new AdminForbiddenError();
  const university = (row.university as string | null) ?? null;
  if (!isValidAdminScope(row.role, university)) throw new AdminForbiddenError();
  return { role: row.role, university };
}

function toIso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return String(value);
}

function toNum(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

async function count(
  db: DbPort,
  text: string,
  params: unknown[] = [],
): Promise<number> {
  const rows = await db.query(text, params);
  return toNum(rows[0]?.count ?? rows[0]?.n ?? 0);
}

/* ------------------------------------------------------------------ types */

export interface OverviewCounts {
  studentsTotal: number;
  studentsActive: number;
  studentsPending: number;
  studentsRejected: number;
  studentsSuspended: number;
  facultyTotal: number;
  facultyActive: number;
  facultyPending: number;
  departments: number;
  batches: number;
  sections: number;
  courses: number;
  academicSessions: number;
  publishedRoutines: number;
  publishedResults: number;
  pendingMarksSubmissions: number;
  pendingApprovals: number;
}

export interface ActivityEntry {
  id: string;
  actorId: string | null;
  /** Resolved display name of the actor (Part 4: never show a raw UUID). */
  actorName: string | null;
  action: string;
  targetUserId: string | null;
  /** Resolved display name of the target person, when the target is one. */
  targetName: string | null;
  targetType: string | null;
  targetId: string | null;
  createdAt: string | null;
}

export interface FailedNotification {
  id: string;
  recipient: string;
  subject: string;
  error: string | null;
  attempts: number;
  createdAt: string | null;
}

export interface JobStatus {
  routineUploads: { status: string; count: number }[];
  resultUploads: { status: string; count: number }[];
  outboxQueued: number;
  outboxSending: number;
  outboxFailed: number;
  latestRoutineUpload: { id: string; status: string; createdAt: string | null } | null;
  latestResultUpload: { id: string; status: string; createdAt: string | null } | null;
}

export interface OverviewResult {
  counts: OverviewCounts;
  recentActivity: ActivityEntry[];
  failedNotifications: FailedNotification[];
  approvalEmailFailures: number;
  jobStatus: JobStatus;
  warnings: string[];
  policiesMissing: string[];
}

/* ------------------------------------------------------------- overview */

export async function getOverviewImpl(
  adminUserId: string,
  deps: { db?: DbPort } = {},
): Promise<OverviewResult> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);

  const studentRows = await db.query(
    `select status, count(*)::int as n from student_profiles group by status`,
  );
  const byStatus = new Map(
    studentRows.map((r) => [String(r.status), toNum(r.n)]),
  );
  const facultyRows = await db.query(
    `select approval_status, count(*)::int as n from faculty_profiles group by approval_status`,
  );
  const byFaculty = new Map(
    facultyRows.map((r) => [String(r.approval_status), toNum(r.n)]),
  );
  // Pending registrations = applications awaiting an ADMIN decision.
  // `pending_email_verification` is deliberately NOT counted here
  // (0020): it is approved and awaits the STUDENT's activation, not
  // an admin decision — counting it would inflate `pendingApprovals`
  // with work no admin can do. It stays visible in the Approvals list
  // instead (see `listApprovalsImpl`).
  const pendingRegistrations = await count(
    db,
    `select count(*)::int as count from verification_requests where status in ('pending_review','manual_review')`,
  );
  const pendingRoutine = await count(
    db,
    `select count(*)::int as count from routine_uploads where status in ('extracted','validated')`,
  );
  const pendingResult = await count(
    db,
    `select count(*)::int as count from result_uploads where status in ('extracted','validated')`,
  );
  const pendingMarks = await count(
    db,
    `select count(*)::int as count from fac_marks_sheets where status = 'SUBMITTED_TO_ADMIN'`,
  );
  const counts: OverviewCounts = {
    studentsTotal: [...byStatus.values()].reduce((a, b) => a + b, 0),
    studentsActive: byStatus.get("active") ?? 0,
    studentsPending: byStatus.get("pending_review") ?? 0,
    studentsRejected: byStatus.get("rejected") ?? 0,
    studentsSuspended: byStatus.get("suspended") ?? 0,
    facultyTotal: [...byFaculty.values()].reduce((a, b) => a + b, 0),
    facultyActive: byFaculty.get("APPROVED") ?? 0,
    facultyPending: byFaculty.get("PENDING") ?? 0,
    departments: await count(db, `select count(*)::int as count from departments`),
    batches: await count(db, `select count(*)::int as count from batches`),
    sections: await count(db, `select count(*)::int as count from sections`),
    courses: await count(db, `select count(*)::int as count from courses`),
    academicSessions: await count(
      db,
      `select count(*)::int as count from academic_sessions`,
    ),
    publishedRoutines: await count(
      db,
      `select count(*)::int as count from routine_versions where is_current`,
    ),
    publishedResults: await count(
      db,
      `select count(*)::int as count from result_publications where is_current`,
    ),
    pendingMarksSubmissions: pendingMarks,
    pendingApprovals:
      pendingRegistrations +
      (byFaculty.get("PENDING") ?? 0) +
      pendingRoutine +
      pendingResult +
      pendingMarks,
  };

  const activityRows = await db.query(
    `select a.id, a.actor_user_id, au."name" as actor_name, a.action,
            a.target_user_id, tu."name" as target_name, a.target_type, a.target_id, a.created_at
     from audit_logs a
     left join "user" au on au.id = a.actor_user_id
     left join "user" tu on tu.id = a.target_user_id
     order by a.created_at desc limit 10`,
  );
  const recentActivity: ActivityEntry[] = activityRows.map((r) => ({
    id: String(r.id),
    actorId: (r.actor_user_id as string | null) ?? null,
    actorName: (r.actor_name as string | null) ?? null,
    action: String(r.action),
    targetUserId: (r.target_user_id as string | null) ?? null,
    targetName: (r.target_name as string | null) ?? null,
    targetType: (r.target_type as string | null) ?? null,
    targetId: (r.target_id as string | null) ?? null,
    createdAt: toIso(r.created_at),
  }));

  const failedRows = await db.query(
    `select id, recipient, subject, last_error, attempts, created_at
     from email_outbox where status = 'failed' order by created_at desc limit 5`,
  );
  const failedNotifications: FailedNotification[] = failedRows.map((r) => ({
    id: String(r.id),
    recipient: String(r.recipient),
    subject: String(r.subject),
    error: (r.last_error as string | null) ?? null,
    attempts: toNum(r.attempts),
    createdAt: toIso(r.created_at),
  }));
  const approvalEmailFailures = await count(
    db,
    `select count(*)::int as count from verification_requests where activation_email_status = 'failed'`,
  );

  const routineStatusRows = await db.query(
    `select status, count(*)::int as n from routine_uploads group by status`,
  );
  const resultStatusRows = await db.query(
    `select status, count(*)::int as n from result_uploads group by status`,
  );
  const latestRoutine = await db.query(
    `select id, status, created_at from routine_uploads order by created_at desc limit 1`,
  );
  const latestResult = await db.query(
    `select id, status, created_at from result_uploads order by created_at desc limit 1`,
  );
  const jobStatus: JobStatus = {
    routineUploads: routineStatusRows.map((r) => ({
      status: String(r.status),
      count: toNum(r.n),
    })),
    resultUploads: resultStatusRows.map((r) => ({
      status: String(r.status),
      count: toNum(r.n),
    })),
    outboxQueued: await count(
      db,
      `select count(*)::int as count from email_outbox where status = 'queued'`,
    ),
    outboxSending: await count(
      db,
      `select count(*)::int as count from email_outbox where status = 'sending'`,
    ),
    outboxFailed: await count(
      db,
      `select count(*)::int as count from email_outbox where status = 'failed'`,
    ),
    latestRoutineUpload: latestRoutine[0]
      ? {
          id: String(latestRoutine[0].id),
          status: String(latestRoutine[0].status),
          createdAt: toIso(latestRoutine[0].created_at),
        }
      : null,
    latestResultUpload: latestResult[0]
      ? {
          id: String(latestResult[0].id),
          status: String(latestResult[0].status),
          createdAt: toIso(latestResult[0].created_at),
        }
      : null,
  };

  const policyRows = await db.query(
    `select key, value from academic_policies where key in ('grading_scale','pass_mark','retake_policy')`,
  );
  const havePolicies = new Set(policyRows.map((r) => String(r.key)));
  const policiesMissing = ["grading_scale", "pass_mark", "retake_policy"].filter(
    (k) => !havePolicies.has(k),
  );
  const warnings: string[] = [];
  if (policiesMissing.length > 0) {
    // Part 4: policy keys are internal identifiers — the panel shows
    // their plain-language names ("Grading scale", not "grading_scale").
    const names = policiesMissing.map((k) => policyLabel(k));
    warnings.push(
      `CGPA finalisation is blocked — grading policies not configured: ${names.join(", ")}.`,
    );
  }
  if (jobStatus.outboxFailed > 0) {
    warnings.push(`${jobStatus.outboxFailed} notification(s) failed to send.`);
  }
  if (approvalEmailFailures > 0) {
    warnings.push(
      `${approvalEmailFailures} approved application(s) have a failed approval email — resend from the Applications queue.`,
    );
  }
  const failedRoutine = jobStatus.routineUploads.find((s) => s.status === "failed");
  if (failedRoutine && failedRoutine.count > 0) {
    warnings.push(`${failedRoutine.count} routine upload(s) failed extraction.`);
  }
  const failedResult = jobStatus.resultUploads.find((s) => s.status === "failed");
  if (failedResult && failedResult.count > 0) {
    warnings.push(`${failedResult.count} result upload(s) failed extraction.`);
  }
  if (counts.publishedRoutines === 0) {
    warnings.push("No routine is currently published — students see no timetable.");
  }
  if (counts.publishedResults === 0) {
    warnings.push("No results are currently published.");
  }
  return {
    counts,
    recentActivity,
    failedNotifications,
    approvalEmailFailures,
    jobStatus,
    warnings,
    policiesMissing,
  };
}

/**
 * Retry one terminally failed outbox row (Notification Gap Fix).
 * The overview already surfaces failed rows as `failedNotifications`
 * — including the new routine/result/marks purposes — but until now
 * there was no way to retry one from the Admin UI: the only path was
 * the worker's automatic backoff, which stops once a row is
 * terminally `failed`. This re-queues it (`status = 'queued'`,
 * attempts reset) so the next drain sends it again; the row stays
 * visible in the failed list until the retry succeeds. Admin-only.
 */
export async function retryFailedNotificationImpl(
  adminUserId: string,
  outboxId: string,
  deps: { db?: DbPort } = {},
): Promise<{ id: string; status: string }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const id = (outboxId ?? "").trim();
  if (!id) throw new Error("INVALID_INPUT: an outbox row id is required.");
  const rows = await db.query(
    `select id, status from email_outbox where id = $1 limit 1`,
    [id],
  );
  if (!rows[0]) throw new Error("NOT_FOUND: notification not found.");
  if (String(rows[0].status) !== "failed") {
    throw new Error(
      `INVALID_STATUS: only a failed notification can be retried (current: ${String(rows[0].status)}).`,
    );
  }
  await requeueOutboxEmail(db, id);
  await db.query(
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
     values ($1, 'notification.retried', null, 'email_outbox', $2, $3::jsonb, now())`,
    [adminUserId, id, JSON.stringify({})],
  );
  return { id, status: "queued" };
}

/* ------------------------------------------------------------- students */

export interface StudentListItem {
  userId: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  department: string | null;
  batch: string | null;
  studentId: string | null;
  status: string;
  createdAt: string | null;
  /**
   * Phase 2F (D-10): true when the student's latest application
   * record carries a batch + section but no enrollment exists yet
   * (no offering for the batch + section in the active session, or
   * no active session). The Students list shows this as an
   * "Enrolment pending" badge so the state is actionable, not
   * silent — the admin resolves it from the student detail (or the
   * review detail) once the offering exists.
   */
  enrollmentPending: boolean;
}

export interface StudentListResult {
  items: StudentListItem[];
  total: number;
  page: number;
  pageSize: number;
}

const STUDENT_PAGE_SIZE = 20;

export async function listStudentsImpl(
  adminUserId: string,
  input: {
    q?: string;
    status?: string;
    department?: string;
    batch?: string;
    page?: number;
  },
  deps: { db?: DbPort } = {},
): Promise<StudentListResult> {
  const db = await resolveDb(deps);
  const admin = await requireAdmin(db, adminUserId);
  const q = (input.q ?? "").trim();
  const status = (input.status ?? "all").trim();
  const department = (input.department ?? "").trim();
  const batch = (input.batch ?? "").trim();
  const page = Math.max(1, Math.floor(input.page ?? 1));
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (status !== "all") {
    params.push(status);
    conditions.push(`sp.status = $${params.length}`);
  }
  if (department) {
    params.push(department);
    conditions.push(`sp.department = $${params.length}`);
  }
  if (batch) {
    params.push(batch);
    conditions.push(`sp.batch = $${params.length}`);
  }
  if (q) {
    params.push(`%${q}%`);
    const p = params.length;
    conditions.push(
      `(sp.full_name ilike $${p} or sp.student_id ilike $${p} or sp.personal_email ilike $${p})`,
    );
  }
  const where = conditions.length ? `where ${conditions.join(" and ")}` : "";
  const rows = await db.query(
    `select sp.user_id, sp.full_name, sp.personal_email, sp.phone, sp.department,
            sp.batch, sp.student_id, sp.status, sp.created_at,
            coalesce(lr.has_selection, false) as has_selection,
            coalesce(ec.n, 0) as enrollment_count
     from student_profiles sp
     left join lateral (
       select (vr.academic_selection is not null
               and vr.academic_selection ? 'departmentId'
               and vr.academic_selection ? 'batchId'
               and vr.academic_selection ? 'sectionId') as has_selection
         from verification_requests vr
        where vr.user_id = sp.user_id
        order by vr.submitted_at desc limit 1
     ) lr on true
     left join lateral (
       select count(*)::int as n from enrollments e
        where e.student_user_id = sp.user_id
     ) ec on true
     ${where}
     order by sp.created_at desc limit $${params.length + 1} offset $${params.length + 2}`,
    [...params, STUDENT_PAGE_SIZE, (page - 1) * STUDENT_PAGE_SIZE],
  );
  const totalRows = await db.query(
    `select count(*)::int as count from student_profiles sp ${where}`,
    params,
  );
  return {
    items: rows.map((r) => ({
      userId: String(r.user_id),
      name: (r.full_name as string | null) ?? null,
      email: (r.personal_email as string | null) ?? null,
      phone: (r.phone as string | null) ?? null,
      department: (r.department as string | null) ?? null,
      batch: (r.batch as string | null) ?? null,
      studentId: (r.student_id as string | null) ?? null,
      status: String(r.status),
      createdAt: toIso(r.created_at),
      enrollmentPending:
        r.has_selection === true && Number(r.enrollment_count ?? 0) === 0,
    })),
    total: toNum(totalRows[0]?.count),
    page,
    pageSize: STUDENT_PAGE_SIZE,
  };
}

export interface StudentDetail {
  userId: string;
  name: string | null;
  email: string | null;
  phone: string | null;
  university: string | null;
  department: string | null;
  batch: string | null;
  studentId: string | null;
  address: string | null;
  status: string;
  rejectionReason: string | null;
  activatedAt: string | null;
  createdAt: string | null;
  requests: { id: string; status: string; submittedAt: string | null; decidedAt: string | null; reason: string | null }[];
  documents: { id: string; side: string; contentType: string | null; createdAt: string | null }[];
  enrollments: { id: string; courseCode: string | null; courseTitle: string | null; batchNo: number | null; section: string | null; session: string | null; status: string }[];
  activity: ActivityEntry[];
  publishedResultCount: number;
  /**
   * Phase 2F (D-10): the batch + section on the student's latest
   * application record (null when none was collected — none is
   * invented), and whether the student is pending enrolment (a
   * selection exists but no enrollment does). The detail offers the
   * "Resolve enrolment" action when this is true.
   */
  academicSelection: {
    departmentName: string;
    batchNo: number | null;
    batchName: string;
    sectionName: string;
    batchLabel: string;
  } | null;
  enrollmentPending: boolean;
}

export async function getStudentDetailImpl(
  adminUserId: string,
  studentUserId: string,
  deps: { db?: DbPort } = {},
): Promise<StudentDetail> {
  const db = await resolveDb(deps);
  const admin = await requireAdmin(db, adminUserId);
  const rows = await db.query(
    `select user_id, full_name, personal_email, phone, university, department,
            batch, student_id, address, status, rejection_reason, activated_at, created_at
     from student_profiles where user_id = $1 limit 1`,
    [studentUserId],
  );
  const row = rows[0];
  if (!row) throw new Error("STUDENT_NOT_FOUND: no student profile for this user.");
  const requests = await db.query(
    `select id, status, submitted_at, decided_at, decision_reason, academic_selection
     from verification_requests where user_id = $1 order by submitted_at desc`,
    [studentUserId],
  );
  const docs = await db.query(
    `select d.id, d.side, d.content_type, d.uploaded_at
     from id_documents d
     join verification_requests vr on vr.id = d.verification_request_id
     where vr.user_id = $1 order by d.uploaded_at asc`,
    [studentUserId],
  );
  const enrollments = await db.query(
    `select e.id, c.code, c.title, b.batch_no, s.name as section_name,
            sess.name as session_name, e.status
     from enrollments e
     left join course_offerings o on o.id = e.course_offering_id
     left join courses c on c.id = o.course_id
     left join batches b on b.id = e.batch_id
     left join sections s on s.id = e.section_id
     left join academic_sessions sess on sess.id = o.academic_session_id
     where e.student_user_id = $1 order by e.enrolled_at desc`,
    [studentUserId],
  );
  const activityRows = await db.query(
    `select a.id, a.actor_user_id, au."name" as actor_name, a.action,
            a.target_user_id, tu."name" as target_name, a.target_type, a.target_id, a.created_at
     from audit_logs a
     left join "user" au on au.id = a.actor_user_id
     left join "user" tu on tu.id = a.target_user_id
     where a.target_user_id = $1 order by a.created_at desc limit 20`,
    [studentUserId],
  );
  const published = await count(
    db,
    `select count(*)::int as count from result_records where student_user_id = $1 and is_published`,
    [studentUserId],
  );
  // Phase 2F (D-10): the stored selection on the latest application
  // record + the live pending flag (selection exists, no enrollment).
  // Parsed with the same defensive parser the review detail uses —
  // a row predating migration 0027, or an empty `{}`, reads as none.
  // Relative import (not `@/`): this module is imported directly by
  // node:test files, where the `@/` alias does not resolve.
  const { parseStoredAcademicSelection } = await import(
    "../registration/academic-options.server.ts"
  );
  const academicSelection = parseStoredAcademicSelection(
    requests[0]?.academic_selection ?? null,
  );
  const enrollmentPending =
    academicSelection !== null && enrollments.length === 0;
  return {
    userId: String(row.user_id),
    name: (row.full_name as string | null) ?? null,
    email: (row.personal_email as string | null) ?? null,
    phone: (row.phone as string | null) ?? null,
    university: (row.university as string | null) ?? null,
    department: (row.department as string | null) ?? null,
    batch: (row.batch as string | null) ?? null,
    studentId: (row.student_id as string | null) ?? null,
    address: (row.address as string | null) ?? null,
    status: String(row.status),
    rejectionReason: (row.rejection_reason as string | null) ?? null,
    activatedAt: toIso(row.activated_at),
    createdAt: toIso(row.created_at),
    requests: requests.map((r) => ({
      id: String(r.id),
      status: String(r.status),
      submittedAt: toIso(r.submitted_at),
      decidedAt: toIso(r.decided_at),
      reason: (r.decision_reason as string | null) ?? null,
    })),
    documents: docs.map((d) => ({
      id: String(d.id),
      side: String(d.side),
      contentType: (d.content_type as string | null) ?? null,
      createdAt: toIso(d.uploaded_at),
    })),
    enrollments: enrollments.map((e) => ({
      id: String(e.id),
      courseCode: (e.code as string | null) ?? null,
      courseTitle: (e.title as string | null) ?? null,
      batchNo: e.batch_no == null ? null : toNum(e.batch_no),
      section: (e.section_name as string | null) ?? null,
      session: (e.session_name as string | null) ?? null,
      status: String(e.status),
    })),
    activity: activityRows.map((r) => ({
      id: String(r.id),
      actorId: (r.actor_user_id as string | null) ?? null,
      actorName: (r.actor_name as string | null) ?? null,
      action: String(r.action),
      targetUserId: (r.target_user_id as string | null) ?? null,
      targetName: (r.target_name as string | null) ?? null,
      targetType: (r.target_type as string | null) ?? null,
      targetId: (r.target_id as string | null) ?? null,
      createdAt: toIso(r.created_at),
    })),
    publishedResultCount: published,
    academicSelection: academicSelection
      ? {
          departmentName: academicSelection.departmentName,
          batchNo: academicSelection.batchNo,
          batchName: academicSelection.batchName,
          sectionName: academicSelection.sectionName,
          batchLabel: academicSelection.batchLabel,
        }
      : null,
    enrollmentPending,
  };
}

/**
 * Suspend (active -> suspended) or reactivate (suspended -> active).
 * Suspend reuses the shared implementation; reactivate is the explicit
 * inverse the Control Center requires — it restores `active` only from
 * `suspended`, writes an audit row, and does NOT restore revoked
 * sessions, so the student signs in again.
 */
export async function setStudentStatusImpl(
  adminUserId: string,
  input: { userId: string; action: "suspend" | "reactivate"; reason?: string },
  deps: { db?: DbPort } = {},
): Promise<{ userId: string; status: string }> {
  const db = await resolveDb(deps);
  if (input.action === "suspend") {
    return suspendStudentImpl(
      { userId: input.userId, reason: input.reason },
      adminUserId,
      { db },
    );
  }
  const admin = await requireAdmin(db, adminUserId);
  const reason = (input.reason ?? "").trim();
  if (reason.length > 1000) {
    throw new Error("REASON_TOO_LONG: Reason must be 1000 characters or fewer.");
  }
  const targetRows = await db.query(
    `select user_id, status, university from student_profiles where user_id = $1 limit 1`,
    [input.userId],
  );
  const target = targetRows[0];
  if (!target) throw new Error("STUDENT_NOT_FOUND: no student profile for this user.");
  if (String(target.status) !== "suspended") {
    throw new Error(
      `STUDENT_NOT_SUSPENDED: only a suspended student can be reactivated (current status: ${String(target.status)}).`,
    );
  }
  const done = await db.query(
    `with reactivated as (
       update student_profiles
       set status = 'active', updated_at = now()
       where user_id = $1 and status = 'suspended'
       returning user_id, status
     ),
     audit as (
       insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       select $2, 'student.reactivated', user_id, 'student_profile', user_id, $3::jsonb, now()
       from reactivated
       returning id
     )
     select user_id, status from reactivated`,
    [
      input.userId,
      adminUserId,
      JSON.stringify({ reason: reason || null, previousStatus: "suspended" }),
    ],
  );
  if (!done[0]) {
    throw new Error("ALREADY_ACTIVE: this student is no longer suspended.");
  }
  return { userId: String(done[0].user_id), status: String(done[0].status) };
}

/* ------------------------------------------------------------- academic */

export type AcademicKind =
  | "department"
  | "program"
  | "batch"
  | "section"
  | "session"
  | "semester"
  | "course"
  | "offering"
  | "enrollment"
  | "policy";

const ACADEMIC_TABLES: Record<AcademicKind, string> = {
  department: "departments",
  program: "programs",
  batch: "batches",
  section: "sections",
  session: "academic_sessions",
  semester: "semesters",
  course: "courses",
  offering: "course_offerings",
  enrollment: "enrollments",
  policy: "academic_policies",
};

/** Columns an Admin may write per kind (allowlist — never client-chosen). */
const ACADEMIC_COLUMNS: Record<AcademicKind, string[]> = {
  department: ["name", "code"],
  program: ["department_id", "name", "code", "degree", "duration_years"],
  batch: ["program_id", "batch_no", "name", "academic_year", "status"],
  section: ["batch_id", "name", "capacity"],
  session: ["name", "term", "year", "start_date", "end_date", "status"],
  semester: ["academic_session_id", "name", "year_no", "term_no"],
  course: ["code", "title", "short_form", "credit", "type", "department_id"],
  offering: [
    "course_id",
    "academic_session_id",
    "semester_id",
    "batch_id",
    "section_id",
    "faculty_profile_id",
    "room",
    "status",
  ],
  enrollment: [
    "student_user_id",
    "course_offering_id",
    "batch_id",
    "section_id",
    "status",
  ],
  policy: ["key", "value"],
};

/** History-preserving kinds: rows are never deleted (see 0014 header). */
const NO_DELETE_KINDS: AcademicKind[] = ["session", "semester", "batch"];

export interface AcademicListResult {
  items: Record<string, JsonValue>[];
  total: number;
}

export async function listAcademicImpl(
  adminUserId: string,
  input: { kind: AcademicKind; q?: string },
  deps: { db?: DbPort } = {},
): Promise<AcademicListResult> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const table = ACADEMIC_TABLES[input.kind];
  const q = (input.q ?? "").trim();
  // Search columns per kind — only columns the table actually has
  // (offerings / enrollments have no searchable text column, so a
  // query there simply lists everything).
  const searchCols: Record<AcademicKind, string[]> = {
    department: ["name", "code"],
    program: ["name", "code"],
    batch: ["name"],
    section: ["name"],
    session: ["name"],
    semester: ["name"],
    course: ["code", "title"],
    offering: [],
    enrollment: [],
    policy: ["key"],
  };
  const cols = searchCols[input.kind];
  const where =
    q && cols.length > 0
      ? `where (${cols.map((c, i) => `${c} ilike $${i + 1}`).join(" or ")})`
      : "";
  const whereParams = q && cols.length > 0 ? cols.map(() => `%${q}%`) : [];
  const rows = await db.query(
    `select * from ${table} ${where} order by created_at desc limit 100`,
    whereParams,
  );
  const total = await count(
    db,
    `select count(*)::int as count from ${table} ${where}`,
    whereParams,
  );
  return {
    items: rows.map((r) => {
      const out: Record<string, JsonValue> = {};
      for (const [k, v] of Object.entries(r)) {
        out[k] = toJsonValue(v);
      }
      return out;
    }),
    total,
  };
}

/**
 * Create or update one Admin Control Center academic record.
 *
 * Sessions (P-1): at most one session may be `active` — the partial
 * unique index `uq_academic_sessions_one_active` enforces it, and a
 * second activation is refused with 409 `ACTIVE_SESSION_EXISTS`.
 * Switching the active session is two separate saves (deactivate the
 * current one, then activate the next); between them no session is
 * active, and enrolment / approval reads report "no active session"
 * until the new one is activated. There is no transactional switch
 * operation (owner decision, P-1).
 *
 * Sessions (D5): a session may only be set `active` when BOTH a
 * Routine and a Result have been published for it. The explicit
 * activation here enforces that — a session without both milestones
 * is refused with ACTIVATION_BLOCKED. (The automatic path is
 * `maybeActivateSession` in the publish functions.) When another
 * session is already active, the one-active index still produces
 * the 409 first, so the Admin deactivates the current session
 * before the milestone check is reached.
 */
export async function saveAcademicImpl(
  adminUserId: string,
  input: { kind: AcademicKind; id?: string | null; fields: Record<string, unknown> },
  deps: { db?: DbPort } = {},
): Promise<{ id: string }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const table = ACADEMIC_TABLES[input.kind];
  const allowed = ACADEMIC_COLUMNS[input.kind];
  const entries = Object.entries(input.fields).filter(([k, v]) =>
    allowed.includes(k) && v !== undefined,
  );
  if (entries.length === 0) {
    throw new Error("INVALID_INPUT: no editable fields supplied.");
  }
  const values = entries.map(([, v]) =>
    typeof v === "object" && v !== null ? JSON.stringify(v) : v,
  );
  const audit = async (id: string, action: string) => {
    await db.query(
      `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       values ($1, $2, null, $3, $4, $5::jsonb, now())`,
      [
        adminUserId,
        action,
        input.kind,
        id,
        JSON.stringify({ kind: input.kind, fields: Object.fromEntries(entries.map(([k, v]) => [k, typeof v === "object" ? "[json]" : v])) }),
      ],
    );
  };
  // D5: explicit activation requires both publication milestones.
  // When another session is already active, skip this check and let
  // the write hit the one-active index (409, existing P-1
  // behaviour) — the Admin deactivates the current session first,
  // and the milestone check is reached on the next attempt. A new
  // session can never be created `active`: it has no publications
  // yet, so it must start `draft` (or `upcoming`) and activate via
  // the publish path once both milestones hold.
  const wantsActive =
    input.kind === "session" &&
    entries.some(([k, v]) => k === "status" && v === "active");
  if (wantsActive) {
    const activeRows = await db.query(
      `select count(*)::int as n from academic_sessions where status = 'active'`,
    );
    if (Number(activeRows[0]?.n ?? 0) === 0) {
      const hasBoth = input.id
        ? await sessionHasBothMilestones(db, String(input.id))
        : false;
      if (!hasBoth) {
        throw new Error(
          "ACTIVATION_BLOCKED: a session can only become active after both a Routine and a Result have been published for it — publish both first, or activate it from the publish flow.",
        );
      }
    }
  }
  // A second active session is refused by the P-1 partial unique index;
  // translate ONLY that violation into a clean 409. The predicate is
  // index-name-specific, so every other error (including the audit
  // insert and unrelated unique violations) passes through untouched.
  try {
    if (input.id) {
      const sets = entries.map(([k], i) => `${k} = $${i + 2}`).join(", ");
      const updated = await db.query(
        `update ${table} set ${sets}, updated_at = now() where id = $1 returning id`,
        [input.id, ...values],
      );
      if (!updated[0]) throw new Error("NOT_FOUND: no such record.");
      await audit(String(updated[0].id), `academic.${input.kind}.updated`);
      return { id: String(updated[0].id) };
    }
    const cols = entries.map(([k]) => k).join(", ");
    const placeholders = entries.map((_, i) => `$${i + 1}`).join(", ");
    const inserted = await db.query(
      `insert into ${table} (${cols}) values (${placeholders}) returning id`,
      values,
    );
    const id = String(inserted[0].id);
    await audit(id, `academic.${input.kind}.created`);
    return { id };
  } catch (err) {
    if (input.kind === "session" && isActiveSessionConflict(err)) {
      throw new AcademicSessionConflictError();
    }
    throw err;
  }
}

export async function deleteAcademicImpl(
  adminUserId: string,
  input: { kind: AcademicKind; id: string },
  deps: { db?: DbPort } = {},
): Promise<{ id: string }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  if (NO_DELETE_KINDS.includes(input.kind)) {
    throw new Error(
      `DELETE_REFUSED: ${input.kind} records are historical and are never deleted — close or complete them instead.`,
    );
  }
  const table = ACADEMIC_TABLES[input.kind];
  const deleted = await db.query(
    `delete from ${table} where id = $1 returning id`,
    [input.id],
  );
  if (!deleted[0]) throw new Error("NOT_FOUND: no such record.");
  await db.query(
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
     values ($1, $2, null, $3, $4, $5::jsonb, now())`,
    [
      adminUserId,
      `academic.${input.kind}.deleted`,
      input.kind,
      input.id,
      JSON.stringify({ kind: input.kind }),
    ],
  );
  return { id: input.id };
}

/* ------------------------------------------------------------- policies */

export interface PolicyRow {
  key: string;
  value: JsonValue;
  updatedAt: string | null;
}

export async function getPoliciesImpl(
  adminUserId: string,
  deps: { db?: DbPort } = {},
): Promise<{ policies: PolicyRow[]; missing: string[] }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const rows = await db.query(
    `select key, value, updated_at from academic_policies order by key`,
  );
  const have = new Set(rows.map((r) => String(r.key)));
  return {
    policies: rows.map((r) => ({
      key: String(r.key),
      value: toJsonValue(r.value),
      updatedAt: toIso(r.updated_at),
    })),
    missing: ["grading_scale", "pass_mark", "retake_policy"].filter(
      (k) => !have.has(k),
    ),
  };
}

/**
 * Store one policy. `grading_scale` is shape-checked (scale[],
 * passing_grades[], retake latest|best, max_point) — the shape CGPA
 * finalisation requires — but no VALUES are invented: the Admin supplies
 * the scale. `pass_mark` and `retake_policy` must be non-empty JSON
 * objects; their content is the Admin's, not ours.
 */
export async function setPolicyImpl(
  adminUserId: string,
  input: { key: string; value: unknown },
  deps: { db?: DbPort } = {},
): Promise<{ key: string }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const key = input.key.trim();
  if (!["grading_scale", "pass_mark", "retake_policy"].includes(key)) {
    throw new Error(
      "INVALID_POLICY: only grading_scale, pass_mark and retake_policy may be set here.",
    );
  }
  const value = input.value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("INVALID_POLICY: policy value must be a JSON object.");
  }
  if (key === "grading_scale") {
    const v = value as Record<string, unknown>;
    if (
      !Array.isArray(v.scale) ||
      v.scale.length === 0 ||
      !Array.isArray(v.passing_grades) ||
      (v.retake !== "latest" && v.retake !== "best") ||
      typeof v.max_point !== "number"
    ) {
      throw new Error(
        "INVALID_POLICY: grading_scale needs scale[] (grade + point), passing_grades[], retake ('latest' or 'best') and max_point.",
      );
    }
    for (const entry of v.scale as unknown[]) {
      const e = entry as Record<string, unknown>;
      if (typeof e?.grade !== "string" || typeof e?.point !== "number") {
        throw new Error(
          "INVALID_POLICY: every grading_scale entry needs a grade string and a point number.",
        );
      }
    }
  }
  await db.query(
    `insert into academic_policies (key, value, updated_by, updated_at)
     values ($1, $2::jsonb, $3, now())
     on conflict (key) do update set value = excluded.value, updated_by = excluded.updated_by, updated_at = now()`,
    [key, JSON.stringify(value), adminUserId],
  );
  await db.query(
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
     values ($1, 'academic.policy.updated', null, 'academic_policy', $2, $3::jsonb, now())`,
    [adminUserId, key, JSON.stringify({ key })],
  );
  return { key };
}

/* ------------------------------------------------------------ approvals */

export interface ApprovalItem {
  kind:
    | "registration"
    | "faculty_approval"
    | "routine_publication"
    | "result_publication"
    | "marks_submission"
    | "result_correction";
  id: string;
  title: string;
  submitter: string | null;
  context: string | null;
  status: string;
  createdAt: string | null;
  detail: string;
  link: string;
}

export async function listApprovalsImpl(
  adminUserId: string,
  deps: { db?: DbPort } = {},
): Promise<{ items: ApprovalItem[] }> {
  const db = await resolveDb(deps);
  const admin = await requireAdmin(db, adminUserId);
  const items: ApprovalItem[] = [];

  // Registration applications: decidable ones, decided ones, AND
  // approved-awaiting-activation ones (0020). A
  // `pending_email_verification` request is live — approved, waiting
  // for the student to follow the activation link + OTP — so it must
  // stay visible in Approvals until it becomes `active`; omitting it
  // would make an approved application vanish from the queue. It is
  // NOT counted in `pendingApprovals` (see `getOverviewImpl`): that
  // total is work awaiting an ADMIN decision, and activation awaits
  // the student, so counting it there would double-count admin work.
  const regs = await db.query(
    `select vr.id, vr.status, vr.submitted_at, sp.full_name, sp.personal_email,
            sp.student_id, sp.department, sp.batch
     from verification_requests vr
     left join student_profiles sp on sp.user_id = vr.user_id
     where vr.status in ('pending_review','manual_review','approved','rejected','pending_email_verification')
     order by vr.submitted_at desc limit 20`,
    [],
  );
  for (const r of regs) {
    const pending = String(r.status) === "pending_review" || String(r.status) === "manual_review";
    const awaitingActivation = String(r.status) === "pending_email_verification";
    items.push({
      kind: "registration",
      id: String(r.id),
      title: `${(r.full_name as string | null) ?? "Applicant"} (${(r.student_id as string | null) ?? "no ID"})`,
      submitter: (r.personal_email as string | null) ?? null,
      context: `${(r.department as string | null) ?? ""} ${((r.batch as string | null) ?? "").trim()}`.trim() || null,
      status: String(r.status),
      createdAt: toIso(r.submitted_at),
      detail: pending
        ? "Registration application awaiting an approve/reject decision with a recorded reason."
        : awaitingActivation
          ? "Registration approved — awaiting student activation (activation link and one-time code)."
          : `Registration decided: ${String(r.status).replace("_", " ")}.`,
      link: "/admin",
    });
  }

  const faculty = await db.query(
    `select fp.id, fp.approval_status, fp.created_at, u.name, u.email
     from faculty_profiles fp
     left join "user" u on u.id = fp.user_id
     where fp.approval_status = 'PENDING'
     order by fp.created_at desc limit 20`,
  );
  for (const r of faculty) {
    items.push({
      kind: "faculty_approval",
      id: String(r.id),
      title: (r.name as string | null) ?? "Faculty applicant",
      submitter: (r.email as string | null) ?? null,
      context: "Faculty approval",
      status: String(r.approval_status),
      createdAt: toIso(r.created_at),
      detail: "Faculty profile awaiting approval before the member can sign in.",
      link: "/admin/faculty",
    });
  }

  const routines = await db.query(
    `select id, original_filename, status, created_at, academic_session_id
     from routine_uploads where status in ('extracted','validated')
     order by created_at desc limit 10`,
  );
  for (const r of routines) {
    items.push({
      kind: "routine_publication",
      id: String(r.id),
      title: (r.original_filename as string | null) ?? "Routine upload",
      submitter: null,
      context: "Routine publication",
      status: String(r.status),
      createdAt: toIso(r.created_at),
      detail: "Extracted routine awaiting Admin correction, validation and publication.",
      link: "/admin/routine",
    });
  }

  const results = await db.query(
    `select id, original_filename, status, created_at
     from result_uploads where status in ('extracted','validated')
     order by created_at desc limit 10`,
  );
  for (const r of results) {
    items.push({
      kind: "result_publication",
      id: String(r.id),
      title: (r.original_filename as string | null) ?? "Result upload",
      submitter: null,
      context: "Result publication",
      status: String(r.status),
      createdAt: toIso(r.created_at),
      detail: "Extracted results awaiting Admin correction, validation and publication.",
      link: "/admin/results",
    });
  }

  const marks = await db.query(
    `select id, section_course_id, status, submitted_at, submitted_by
     from fac_marks_sheets where status = 'SUBMITTED_TO_ADMIN'
     order by submitted_at desc limit 10`,
  );
  for (const r of marks) {
    items.push({
      kind: "marks_submission",
      id: String(r.id),
      title: `Marks sheet ${(r.section_course_id as string | null) ?? ""}`.trim(),
      submitter: (r.submitted_by as string | null) ?? null,
      context: "Marks submission",
      status: String(r.status),
      createdAt: toIso(r.submitted_at),
      detail: "Marks sheet submitted by faculty, awaiting Admin review.",
      // No Marks Sheets admin page since 2026-12-12 (owner directive);
      // the queue row stays for visibility, linking back to Approvals.
      link: "/admin?tab=approvals",
    });
  }

  const corrections = await db.query(
    `select id, result_record_id, field, old_value, new_value, created_at
     from result_corrections order by created_at desc limit 10`,
  );
  for (const r of corrections) {
    items.push({
      kind: "result_correction",
      id: String(r.id),
      title: `Result correction: ${String(r.field)}`,
      submitter: null,
      context: "Recorded correction",
      status: "recorded",
      createdAt: toIso(r.created_at),
      detail: `Changed from "${(r.old_value as string | null) ?? ""}" to "${(r.new_value as string | null) ?? ""}".`,
      link: "/admin/results",
    });
  }

  items.sort((a, b) =>
    (b.createdAt ?? "").localeCompare(a.createdAt ?? ""),
  );
  return { items: items.slice(0, 50) };
}

/* ------------------------------------------------------------- activity */

export async function listActivityImpl(
  adminUserId: string,
  input: { q?: string; action?: string; page?: number },
  deps: { db?: DbPort } = {},
): Promise<{ items: ActivityEntry[]; total: number; page: number; pageSize: number }> {
  const db = await resolveDb(deps);
  await requireAdmin(db, adminUserId);
  const q = (input.q ?? "").trim();
  const action = (input.action ?? "").trim();
  const page = Math.max(1, Math.floor(input.page ?? 1));
  const pageSize = 30;
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (action) {
    params.push(action);
    conditions.push(`action = $${params.length}`);
  }
  if (q) {
    params.push(`%${q}%`);
    const p = params.length;
    conditions.push(
      `(action ilike $${p} or target_id ilike $${p} or target_type ilike $${p})`,
    );
  }
  const where = conditions.length ? `where ${conditions.join(" and ")}` : "";
  const rows = await db.query(
    `select a.id, a.actor_user_id, au."name" as actor_name, a.action,
            a.target_user_id, tu."name" as target_name, a.target_type, a.target_id, a.created_at
     from audit_logs a
     left join "user" au on au.id = a.actor_user_id
     left join "user" tu on tu.id = a.target_user_id ${where} order by a.created_at desc
     limit $${params.length + 1} offset $${params.length + 2}`,
    [...params, pageSize, (page - 1) * pageSize],
  );
  const totalRows = await db.query(
    `select count(*)::int as count from audit_logs ${where}`,
    params,
  );
  return {
    items: rows.map((r) => ({
      id: String(r.id),
      actorId: (r.actor_user_id as string | null) ?? null,
      actorName: (r.actor_name as string | null) ?? null,
      action: String(r.action),
      targetUserId: (r.target_user_id as string | null) ?? null,
      targetName: (r.target_name as string | null) ?? null,
      targetType: (r.target_type as string | null) ?? null,
      targetId: (r.target_id as string | null) ?? null,
      createdAt: toIso(r.created_at),
    })),
    total: toNum(totalRows[0]?.count),
    page,
    pageSize,
  };
}
