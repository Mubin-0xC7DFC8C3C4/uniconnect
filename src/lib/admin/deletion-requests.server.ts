/**
 * Admin review of faculty account-deletion requests (Phase 2g, A8).
 *
 * Faculty only — student account deletion is OUT of scope (A9
 * modified) and no student flow exists here. The faculty member
 * requests deletion from Faculty Settings
 * (`src/lib/faculty/services/deletion.ts`); the request suspends the
 * account pending review. The admin then decides, in the Control
 * Center's Deletion Requests screen:
 *
 *   APPROVE → ANONYMIZE, never delete. The `"user"` row is KEPT (every
 *   FK that references it stays valid): name → "Deleted User", email →
 *   `deleted+<uuid>@invalid.local` (non-routable, uniqueness preserved),
 *   image cleared, `emailVerified` false. Phones are cleared on both
 *   faculty profile rows. ID images are deleted from storage (+ their
 *   `id_documents` rows), sessions revoked, OTP / re-registration /
 *   status tokens consumed, Google connections + OAuth states deleted.
 *   PRESERVED VERBATIM (counts asserted by the tests): enrollments,
 *   result_records, cgpa_records, fac_attendance_records,
 *   fac_marks_sheet_entries, result_corrections, audit_logs,
 *   admin_reviews, upload rows — and, for the faculty member's own
 *   teaching history, fac_section_courses / fac_section_schedules /
 *   fac_attendance_sessions / fac_marks_sheets / fac_approval_history /
 *   verification_requests / notifications. Nothing academic is ever
 *   deleted by this flow; the credential `account` row is also kept
 *   (sign-in is impossible under the placeholder email, and the row is
 *   auth-only — no FK points at it).
 *
 *   REJECT → account reactivated: the faculty profile returns to
 *   APPROVED (host profile and assignment `active` flags with it) and
 *   `"user"."emailVerified"` is restored to true, so the faculty member
 *   can sign in again and see the rejection and its reason in Settings.
 *   Sessions revoked at request time stay revoked — the requester
 *   signs in fresh.
 *
 *   SUSPENDED REQUESTERS (Q-012, owner decision 2026-12-10): a
 *   request from an already-suspended faculty member is decided
 *   case-by-case by an explicit Admin decision here — never
 *   auto-approved or auto-rejected. The list/detail surface
 *   `isSuspended` so the reviewing admin sees the state plainly.
 *   A PENDING request also cannot be bypassed by an unrelated
 *   re-approval: `decideFaculty` refuses APPROVE while a request is
 *   pending (M-18/D-C10) — the only way back to APPROVED is this
 *   flow's REJECT decision, or the request's own APPROVE (anonymize).
 *   Non-suspended behaviour is unchanged.
 *
 * TRANSACTIONALITY: the whole decision (status flip + anonymization /
 * reactivation + audit) runs in ONE transaction (`withTransaction` in
 * production; an injectable runner in tests — same pattern as
 * `academic-completion.server.ts`). The guarded status flip
 * (`... WHERE id = $1 AND status = 'pending'`) makes a concurrent
 * second decision a no-op reported as ALREADY_DECIDED. ID-image BYTES
 * are deleted BEFORE the transaction, best-effort per key but
 * fail-closed as a group (the purge precedent in
 * `../storage.server.ts`: bytes first, rows second, so a failed byte
 * delete never orphans a row, and a transaction failure after the
 * bytes are gone is recoverable — the byte delete is idempotent for a
 * missing key on every driver, so the admin simply decides again).
 *
 * AUTH: `platform_admin` ONLY (anonymization is irreversible, and
 * there is no second admin role — the `university_moderator` role was
 * removed by migration 0034). The role is read from `admin_roles`,
 * never from a client flag (same rule as `requireAdmin` in
 * `./review.server.ts` / `./suspend.server.ts`).
 *
 * TESTABILITY: this module takes injectable `{ db, transact, storage }`
 * ports and imports only relative modules, so the `node:test` suite
 * drives it with fakes and never needs a live DB (same pattern as
 * `./suspend.server.ts`).
 */
import type { DbPort } from "../registration/register.server.ts";
export type { DbPort } from "../registration/register.server.ts";
import { withTransaction } from "../registration/register.server.ts";
import { mintIdentityReference } from "./identity-references.server.ts";
import { warnIfReasonContainsPii } from "./audit-metadata.ts";

/** 403 — the caller is signed in but holds no (sufficient) admin role. */
export class AdminForbiddenError extends Error {
  readonly status = 403;
  constructor(message = "Forbidden: a platform admin role is required.") {
    super(message);
    this.name = "AdminForbiddenError";
  }
}

/** Minimal storage port: only the delete this flow needs. */
export interface DeletionStoragePort {
  delete(key: string): Promise<void>;
}

export type DeletionRequestDeps = {
  db?: DbPort;
  /** Transaction runner (tests inject one over their DB). Defaults to `withTransaction`. */
  transact?: <T>(fn: (db: DbPort) => Promise<T>) => Promise<T>;
  /** Storage (tests inject a fake). Defaults to the configured `getStorage()` driver. */
  storage?: DeletionStoragePort;
};

export type DeletionRequestStatus = "pending" | "approved" | "rejected";

export interface DeletionRequestListItem {
  id: string;
  userId: string;
  requesterName: string;
  requesterEmail: string;
  department: string | null;
  designation: string | null;
  profileStatus: string | null;
  /**
   * Q-012 (owner decision 2026-12-10): true when the requester's
   * faculty profile is SUSPENDED at read time. The Admin review
   * screen must surface this clearly — a suspended requester is
   * decided case-by-case by an explicit Admin decision, never
   * auto-approved or auto-rejected. (A requester is SUSPENDED either
   * because the request itself suspended them, or because they were
   * already suspended when they submitted under Q-012.)
   */
  isSuspended: boolean;
  status: DeletionRequestStatus;
  reason: string | null;
  reviewReason: string | null;
  requestedAt: string | null;
  reviewedAt: string | null;
}

/** Counts shown on the review detail: what anonymization preserves vs clears. */
export interface DeletionRequestPreservationCounts {
  /** Attendance records for classes this faculty member taught. */
  attendanceRecords: number;
  /** Marks-sheet entries on this faculty member's sheets. */
  marksSheetEntries: number;
  /** Assigned section courses (preserved; deactivated while suspended). */
  sectionCourses: number;
  /** Routine entries referencing the host faculty profile. */
  routineEntries: number;
  /** Their own application record(s). */
  verificationRequests: number;
  /** Audit rows naming this user as actor or target. */
  auditLogs: number;
  /** In-app notifications addressed to this user. */
  notifications: number;
  /** ID images (bytes + rows) — DELETED on approve. */
  idDocuments: number;
  /** Live sessions — REVOKED on approve (already revoked at request time). */
  sessions: number;
  /** OTP codes — CONSUMED (deleted) on approve. */
  otpCodes: number;
  /** Google Classroom connection present (tokens deleted on approve). */
  googleConnected: boolean;
}

export interface DeletionRequestDetail extends DeletionRequestListItem {
  counts: DeletionRequestPreservationCounts;
}

export interface DecideDeletionRequestResult {
  requestId: string;
  status: DeletionRequestStatus;
  /** The placeholder email on approve; the restored email on reject. */
  email: string;
  /** Rows deleted / consumed by an approval (0 on reject). */
  deleted: {
    idDocuments: number;
    sessions: number;
    otpCodes: number;
    reregistrationTokens: number;
    googleConnections: number;
    oauthStates: number;
  };
  /**
   * Q-007 restricted identity reference minted on approve (the
   * platform's handle for this person after anonymization).
   * Undefined on reject — nothing was anonymized.
   */
  identityReference?: string;
}

/** Max decision-reason length, mirroring the suspension-reason cap. */
export const MAX_DELETION_DECISION_REASON_LENGTH = 1000;

async function resolveDb(deps: DeletionRequestDeps): Promise<DbPort> {
  if (deps.db) return deps.db;
  const { getSql } = await import("../db.ts");
  const sql = await getSql();
  return {
    query: async (text, params = []) => sql.query(text, params),
  };
}

async function resolveStorage(deps: DeletionRequestDeps): Promise<DeletionStoragePort> {
  if (deps.storage) return deps.storage;
  const { getStorage } = await import("../storage.server.ts");
  const storage = getStorage();
  return { delete: (key: string) => storage.delete(key) };
}

/**
 * Read the caller's admin role from the DB. Throws 403 when there is
 * none or when the caller is not the platform admin — deletion review
 * is a platform-admin action (see the module header). Mirrors
 * `requireAdminRole` in `./suspend.server.ts` (same SQL); the two must
 * stay in sync.
 */
async function requirePlatformAdmin(
  db: DbPort,
  userId: string,
): Promise<void> {
  const rows = await db.query(
    `select role from admin_roles where user_id = $1 limit 1`,
    [userId],
  );
  const row = rows[0];
  if (!row || String(row.role) !== "platform_admin") {
    throw new AdminForbiddenError(
      "Forbidden: deletion requests are reviewed by a platform admin.",
    );
  }
}

function toIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function mapListRow(r: Record<string, unknown>): DeletionRequestListItem {
  const profileStatus = (r.profile_status as string | null) ?? null;
  return {
    id: String(r.id),
    userId: String(r.user_id),
    requesterName: (r.requester_name as string | null) ?? "Deleted User",
    requesterEmail: (r.requester_email as string | null) ?? "",
    department: (r.department as string | null) ?? null,
    designation: (r.designation as string | null) ?? null,
    profileStatus,
    isSuspended: profileStatus === "SUSPENDED",
    status: String(r.status) as DeletionRequestStatus,
    reason: (r.reason as string | null) ?? null,
    reviewReason: (r.review_reason as string | null) ?? null,
    requestedAt: toIso(r.requested_at),
    reviewedAt: toIso(r.reviewed_at),
  };
}

async function countRows(db: DbPort, text: string, params: unknown[]): Promise<number> {
  const rows = await db.query(text, params);
  return Number((rows[0] as Record<string, unknown> | undefined)?.n ?? 0);
}

/**
 * List deletion requests, pending first, newest first. Admin only
 * (platform_admin). The requester's name/email come from the live
 * `"user"` row — after an approval those read "Deleted User" and the
 * non-routable placeholder, which is the honest display for a decided
 * request (no PII snapshot is kept on the request row itself).
 */
export async function listDeletionRequestsImpl(
  adminUserId: string,
  input: { status?: string } = {},
  deps: DeletionRequestDeps = {},
): Promise<{ items: DeletionRequestListItem[] }> {
  const db = await resolveDb(deps);
  await requirePlatformAdmin(db, adminUserId);
  const status = (input.status ?? "all").trim();
  const filter =
    status === "pending" || status === "approved" || status === "rejected"
      ? `and dr.status = $1`
      : "";
  const rows = await db.query(
    `select dr.id, dr.user_id, dr.status, dr.reason, dr.review_reason,
            dr.requested_at, dr.reviewed_at,
            u.name as requester_name, u.email as requester_email,
            fp.designation, fp.department, fp.approval_status as profile_status
     from faculty_deletion_requests dr
     join "user" u on u.id = dr.user_id
     join fac_faculty_profiles fp on fp.id = dr.faculty_profile_id
     where 1 = 1 ${filter}
     order by (dr.status = 'pending') desc, dr.requested_at desc`,
    filter ? [status] : [],
  );
  return { items: rows.map(mapListRow) };
}

/**
 * One request with its preservation counts, for the review detail.
 * 404 when the request does not exist.
 */
export async function getDeletionRequestImpl(
  adminUserId: string,
  requestId: string,
  deps: DeletionRequestDeps = {},
): Promise<DeletionRequestDetail> {
  const db = await resolveDb(deps);
  await requirePlatformAdmin(db, adminUserId);
  const rows = await db.query(
    `select dr.id, dr.user_id, dr.status, dr.reason, dr.review_reason,
            dr.requested_at, dr.reviewed_at,
            u.name as requester_name, u.email as requester_email,
            fp.id as faculty_profile_id, fp.designation, fp.department,
            fp.approval_status as profile_status
     from faculty_deletion_requests dr
     join "user" u on u.id = dr.user_id
     join fac_faculty_profiles fp on fp.id = dr.faculty_profile_id
     where dr.id = $1 limit 1`,
    [requestId],
  );
  const row = rows[0];
  if (!row) {
    throw new Error("NOT_FOUND: no deletion request with this id.");
  }
  const userId = String(row.user_id);
  const facultyProfileId = String(row.faculty_profile_id);
  const hostRows = await db.query(
    `select id from faculty_profiles where user_id = $1 limit 1`,
    [userId],
  );
  const hostProfileId = hostRows[0] ? String((hostRows[0] as Record<string, unknown>).id) : null;
  const counts: DeletionRequestPreservationCounts = {
    attendanceRecords: await countRows(
      db,
      `select count(*) as n from fac_attendance_records r
        join fac_attendance_sessions s on s.id = r.session_id
        join fac_section_courses c on c.id = s.section_course_id
       where c.faculty_profile_id = $1`,
      [facultyProfileId],
    ),
    marksSheetEntries: await countRows(
      db,
      `select count(*) as n from fac_marks_sheet_entries e
        join fac_marks_sheets m on m.id = e.marks_sheet_id
        join fac_section_courses c on c.id = m.section_course_id
       where c.faculty_profile_id = $1`,
      [facultyProfileId],
    ),
    sectionCourses: await countRows(
      db,
      `select count(*) as n from fac_section_courses where faculty_profile_id = $1`,
      [facultyProfileId],
    ),
    routineEntries: hostProfileId
      ? await countRows(
          db,
          `select count(*) as n from routine_entries where faculty_profile_id = $1`,
          [hostProfileId],
        )
      : 0,
    verificationRequests: await countRows(
      db,
      `select count(*) as n from verification_requests where user_id = $1`,
      [userId],
    ),
    auditLogs: await countRows(
      db,
      `select count(*) as n from audit_logs where actor_user_id = $1 or target_user_id = $1`,
      [userId],
    ),
    notifications: await countRows(
      db,
      `select count(*) as n from notifications where user_id = $1`,
      [userId],
    ),
    idDocuments: await countRows(
      db,
      `select count(*) as n from id_documents where user_id = $1`,
      [userId],
    ),
    sessions: await countRows(
      db,
      `select count(*) as n from "session" where "userId" = $1`,
      [userId],
    ),
    otpCodes: await countRows(
      db,
      `select count(*) as n from otp_codes where user_id = $1`,
      [userId],
    ),
    googleConnected: (await countRows(
      db,
      `select count(*) as n from fac_google_connections where user_id = $1`,
      [userId],
    )) > 0,
  };
  return { ...mapListRow(row), counts };
}

/**
 * Decide a PENDING deletion request.
 *
 * @throws `AdminForbiddenError` (403) without a platform-admin role.
 * @throws `Error("NOT_FOUND: …")` for an unknown request id.
 * @throws `Error("ALREADY_DECIDED: …")` when the request is already
 *   approved/rejected (including a concurrent decision that won).
 * @throws `Error("REASON_REQUIRED: …")` when rejecting without a
 *   reason, or `Error("REASON_TOO_LONG: …")` over 1000 chars.
 * @throws on any ID-image byte-delete failure: the request stays
 *   pending and nothing is anonymized (fail closed; the admin retries).
 */
export async function decideDeletionRequestImpl(
  adminUserId: string,
  requestId: string,
  decision: "approve" | "reject",
  reasonIn: unknown,
  deps: DeletionRequestDeps = {},
): Promise<DecideDeletionRequestResult> {
  const db = await resolveDb(deps);
  await requirePlatformAdmin(db, adminUserId);
  if (decision !== "approve" && decision !== "reject") {
    throw new Error("INVALID_INPUT: decision must be approve or reject.");
  }
  const reason = typeof reasonIn === "string" ? reasonIn.trim() : "";
  if (decision === "reject" && !reason) {
    throw new Error("REASON_REQUIRED: a reason is required to reject a deletion request.");
  }
  // Q-005: warn-only PII scan of the free-text reason (logged once,
  // flagged in both decision audit rows; never rejected).
  const deletionPii = warnIfReasonContainsPii(reason);
  const deletionPiiWarning = deletionPii.warning;
  if (deletionPiiWarning) console.warn(`[audit] deletion decision reason PII warning: ${deletionPiiWarning}`);
  if (reason.length > MAX_DELETION_DECISION_REASON_LENGTH) {
    throw new Error(
      `REASON_TOO_LONG: Reason must be ${MAX_DELETION_DECISION_REASON_LENGTH} characters or fewer.`,
    );
  }

  // The request must be PENDING before any byte is touched: an
  // already-decided approve must not delete ID images and then throw.
  // (The guarded flip inside the transaction stays the concurrency
  // backstop for two admins deciding at once.)
  const preRows = await db.query(
    `select id, user_id, status from faculty_deletion_requests where id = $1 limit 1`,
    [requestId],
  );
  const pre = preRows[0];
  if (!pre) {
    throw new Error("NOT_FOUND: no deletion request with this id.");
  }
  if (String((pre as Record<string, unknown>).status) !== "pending") {
    throw new Error(
      `ALREADY_DECIDED: this deletion request is already ${String((pre as Record<string, unknown>).status)}.`,
    );
  }
  const requestUserId = String((pre as Record<string, unknown>).user_id);

  // Approve only: delete the ID-image BYTES before the transaction
  // (purge precedent — bytes first, rows second). Any failure aborts
  // the whole decision; the request stays pending and the user row is
  // untouched. The byte delete is idempotent for a missing key on
  // every driver, so a retry after a mid-flight failure is safe.
  let idDocumentKeys: string[] = [];
  if (decision === "approve") {
    const docs = await db.query(
      `select storage_key from id_documents where user_id = $1`,
      [requestUserId],
    );
    idDocumentKeys = docs.map((d) => String((d as Record<string, unknown>).storage_key));
    if (idDocumentKeys.length > 0) {
      const storage = await resolveStorage(deps);
      for (const key of idDocumentKeys) {
        await storage.delete(key);
      }
    }
  }

  const transact = deps.transact ?? withTransaction;
  return transact(async (tx) => {
    const reqRows = await tx.query(
      `select id, user_id, faculty_profile_id, status from faculty_deletion_requests where id = $1 limit 1`,
      [requestId],
    );
    const req = reqRows[0];
    if (!req) {
      throw new Error("NOT_FOUND: no deletion request with this id.");
    }
    const status = String((req as Record<string, unknown>).status);
    if (status !== "pending") {
      throw new Error(`ALREADY_DECIDED: this deletion request is already ${status}.`);
    }
    const userId = String((req as Record<string, unknown>).user_id);
    const facultyProfileId = String((req as Record<string, unknown>).faculty_profile_id);
    const now = new Date().toISOString();

    const flipped = await tx.query(
      `update faculty_deletion_requests
          set status = $2, reviewed_by = $3, reviewed_at = $4, review_reason = $5, updated_at = $4
        where id = $1 and status = 'pending'
        returning id`,
      [requestId, decision === "approve" ? "approved" : "rejected", adminUserId, now, reason || null],
    );
    if (flipped.length !== 1) {
      throw new Error(`ALREADY_DECIDED: this deletion request is already ${status}.`);
    }

    if (decision === "reject") {
      // Reactivate: profile + host profile back to APPROVED (guarded —
      // a no-op when an admin already re-approved by hand), assignment
      // flags restored, login re-enabled. Sessions stay revoked; the
      // requester signs in fresh and sees the rejection + reason.
      await tx.query(
        `update fac_faculty_profiles
            set approval_status = 'APPROVED', reviewed_by = $2, reviewed_at = $3,
                review_reason = $4, updated_at = $3
          where id = $1 and approval_status = 'SUSPENDED'`,
        [facultyProfileId, adminUserId, now, reason],
      );
      await tx.query(
        `update faculty_profiles
            set approval_status = 'APPROVED', reviewed_by = $2, reviewed_at = $3,
                review_reason = $4, updated_at = $3
          where user_id = $1 and approval_status = 'SUSPENDED'`,
        [userId, adminUserId, now, reason],
      );
      await tx.query(
        `update faculty_assignments set active = true, updated_at = $2
          where faculty_profile_id = (select id from faculty_profiles where user_id = $1)`,
        [userId, now],
      );
      await tx.query(
        `update fac_section_courses set active = true, updated_at = $2 where faculty_profile_id = $1`,
        [facultyProfileId, now],
      );
      const restored = await tx.query(
        `update "user" set "emailVerified" = true, "updatedAt" = $2 where id = $1 returning email`,
        [userId, now],
      );
      const email = String((restored[0] as Record<string, unknown> | undefined)?.email ?? "");
      await tx.query(
        `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
         values ($1, 'faculty.deletion_request.rejected', $2, 'faculty_deletion_request', $3, $4::jsonb, $5)`,
        [
          adminUserId,
          userId,
          requestId,
          JSON.stringify({
            reason,
            // Q-005: warn-only PII scan of the free-text reason.
            ...(deletionPiiWarning ? { reasonPiiWarning: true } : {}),
          }),
          now,
        ],
      );
      return {
        requestId,
        status: "rejected" as const,
        email,
        deleted: {
          idDocuments: 0,
          sessions: 0,
          otpCodes: 0,
          reregistrationTokens: 0,
          googleConnections: 0,
          oauthStates: 0,
        },
      };
    }

    // APPROVE — anonymize, never delete the "user" row.
    const anonymized = await tx.query(
      `update "user"
          set name = 'Deleted User',
              email = ('deleted+' || gen_random_uuid()::text || '@invalid.local'),
              "emailVerified" = false, image = null, "updatedAt" = $2
        where id = $1
        returning email`,
      [userId, now],
    );
    const anonymizedEmail = String(
      (anonymized[0] as Record<string, unknown> | undefined)?.email ?? "",
    );
    // Q-007: mint the restricted identity reference in the SAME
    // transaction as the anonymization, so an anonymized account
    // never exists without its reference. One reference per person,
    // ever — a second approval for the same user returns the
    // existing one (the mint is idempotent per subject).
    const { reference: identityReference } = await mintIdentityReference(tx, {
      subjectUserId: userId,
      subjectKind: "faculty",
      createdBy: adminUserId,
    });
    await tx.query(
      `update fac_faculty_profiles set phone = null, updated_at = $2 where id = $1`,
      [facultyProfileId, now],
    );
    await tx.query(
      `update faculty_profiles set phone = null, updated_at = $2 where user_id = $1`,
      [userId, now],
    );
    // The teaching assignment rows stay (history), but they must not
    // be live for an account that no longer exists — deactivated here
    // even if an admin re-activated them while the request was pending.
    await tx.query(
      `update faculty_assignments set active = false, updated_at = $2
        where faculty_profile_id = (select id from faculty_profiles where user_id = $1)`,
      [userId, now],
    );
    await tx.query(
      `update fac_section_courses set active = false, updated_at = $2 where faculty_profile_id = $1`,
      [facultyProfileId, now],
    );
    const deletedDocs = await tx.query(
      `delete from id_documents where user_id = $1 returning id`,
      [userId],
    );
    const deletedSessions = await tx.query(
      `delete from "session" where "userId" = $1 returning id`,
      [userId],
    );
    const deletedOtps = await tx.query(
      `delete from otp_codes where user_id = $1 returning id`,
      [userId],
    );
    const deletedTokens = await tx.query(
      `delete from reregistration_tokens where user_id = $1 returning token_hash`,
      [userId],
    );
    const deletedGoogle = await tx.query(
      `delete from fac_google_connections where user_id = $1 returning id`,
      [userId],
    );
    const deletedOauth = await tx.query(
      `delete from fac_oauth_states where user_id = $1 returning state_hash`,
      [userId],
    );
    await tx.query(
      `delete from verification_status_tokens
        where verification_request_id in (select id from verification_requests where user_id = $1)`,
      [userId],
    );
    await tx.query(
      `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       values ($1, 'faculty.deletion_request.approved', $2, 'faculty_deletion_request', $3, $4::jsonb, $5)`,
      [
        adminUserId,
        userId,
        requestId,
        JSON.stringify({
          reason: reason || null,
          // Q-005: the anonymized PLACEHOLDER email is the only email
          // ever allowed in audit metadata (non-routable, identifies
          // nobody). The pre-anonymization address never appears.
          anonymizedEmail,
          identityReference,
          // Q-005: warn-only PII scan of the free-text reason.
          ...(deletionPiiWarning ? { reasonPiiWarning: true } : {}),
          idImagesDeleted: deletedDocs.length,
          sessionsRevoked: deletedSessions.length,
          otpCodesConsumed: deletedOtps.length,
        }),
        now,
      ],
    );
    return {
      requestId,
      status: "approved" as const,
      email: anonymizedEmail,
      identityReference,
      deleted: {
        idDocuments: deletedDocs.length,
        sessions: deletedSessions.length,
        otpCodes: deletedOtps.length,
        reregistrationTokens: deletedTokens.length,
        googleConnections: deletedGoogle.length,
        oauthStates: deletedOauth.length,
      },
    };
  });
}
