/**
 * Academic-event notifications (Notification Gap Fix, migration 0018).
 *
 * Until this module, routine publish, result publish, faculty marks
 * submission and marks approval decisions wrote ONLY `audit_logs`
 * rows — nobody was told. This module is the single place that turns
 * those four events into (a) a server-side in-app `notifications`
 * row per recipient and (b) one `email_outbox` row per recipient,
 * sent by the existing Brevo worker. No new provider, no second
 * outbox, no new failure list: failed outbox rows already surface in
 * the Admin Control Center (`failedNotifications`) and are retryable
 * via `requeueOutboxEmail`.
 *
 * FAILURE ISOLATION (the critical property): the academic operation
 * (publish / submit / approve) commits FIRST, and only then does the
 * caller invoke one of the `notify*` dispatchers through
 * `runNotificationBestEffort`. That wrapper NEVER throws: a
 * dispatcher failure is recorded as an `audit_logs` row with action
 * `notification.failed` (plus the failed outbox row, when email is
 * the failing half) and swallowed, so it can never roll back — or
 * even report as failed — the academic operation. Tests prove this
 * by stubbing the dispatcher to throw.
 *
 * NO DUPLICATES: the in-app side has a DB backstop — the unique
 * index on (type, entity_type, entity_id, user_id) (migration 0018)
 * — and the insert uses `ON CONFLICT DO NOTHING`. The email side
 * has no entity column, so it is guarded in code:
 * `enqueueNotificationEmailIfAbsent` refuses a second row for the
 * same (purpose, entityId, recipient) while one is
 * queued/sending/sent. A retried publish/submit/approve therefore
 * creates no second notification and no second email.
 *
 * TEMPLATE DATA is secret-free by construction: `{ name, title,
 * body, detail, entityId }` — plain strings only. `enqueueOutboxEmail`
 * rejects secret-looking keys, and the render path
 * (`renderOutboxEmail`, generic notification branch) builds the body
 * at SEND time.
 *
 * DB PORT: functions take a minimal `{ query }` client (same pattern
 * as `email-outbox.server.ts`), so routine/results callers pass their
 * `DbPort` directly and the faculty-module host adapter passes a
 * `$n`->`?` adapter over the module `Db` (see
 * `createHostMarksNotifier` in `./faculty/adapters.ts`).
 */
import {
  enqueueOutboxEmail,
  type OutboxDb,
  type OutboxPurpose,
} from "./email-outbox.server.ts";
import { requireActiveStudent } from "./registration/student-status.server.ts";

export type NotifyDb = OutboxDb;

export type NotificationType =
  | "routine_published"
  | "result_published"
  | "marks_submitted"
  | "marks_approved"
  | "marks_returned"
  | "marks_reopened"
  | "events_news_published";

export type MarksDecision = "approved" | "returned" | "reopened";

export interface NotificationRecipient {
  userId: string;
  email: string | null;
  name: string | null;
}

export interface NotificationRow {
  id: string;
  userId: string;
  type: NotificationType;
  title: string;
  body: string;
  entityType: string;
  entityId: string;
  isRead: boolean;
  createdAt: string | null;
}

export interface DispatchResult {
  notified: number;
  emailed: number;
  failures: string[];
}

export interface NotificationContent {
  type: NotificationType;
  title: string;
  body: string;
  detail: string;
  entityType: string;
  entityId: string;
}

function toIso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

function asStr(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Insert one in-app notification. Idempotent: the unique index on
 * (type, entity_type, entity_id, user_id) drops a replay silently.
 */
export async function createNotification(
  db: NotifyDb,
  input: {
    userId: string;
    type: NotificationType;
    title: string;
    body: string;
    entityType: string;
    entityId: string;
  },
): Promise<{ created: boolean; id: string | null }> {
  const rows = await db.query(
    `insert into notifications (user_id, type, title, body, entity_type, entity_id)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (type, entity_type, entity_id, user_id) do nothing
     returning id`,
    [input.userId, input.type, input.title, input.body, input.entityType, input.entityId],
  );
  const row = rows[0];
  return { created: Boolean(row), id: row ? String(row.id) : null };
}

/** One user's inbox, newest first, with the unread count. */
export async function listNotifications(
  db: NotifyDb,
  userId: string,
  limit = 50,
): Promise<{ notifications: NotificationRow[]; unreadCount: number }> {
  // Defence in depth (SEC-33, H2 2026-11-30): a non-active student (stale
  // session) must not read the inbox via a direct server-function call.
  // Users with no student profile (e.g. faculty) are unaffected — the
  // check only refuses an existing non-active profile.
  await requireActiveStudent(userId, db);
  const rows = await db.query(
    `select id, user_id, type, title, body, entity_type, entity_id, is_read, created_at
     from notifications where user_id = $1 order by created_at desc limit $2`,
    [userId, Math.max(1, Math.min(200, Math.floor(limit)))],
  );
  const unread = await db.query(
    `select count(*)::int as n from notifications where user_id = $1 and not is_read`,
    [userId],
  );
  return {
    notifications: rows.map((r) => ({
      id: String(r.id),
      userId: String(r.user_id),
      type: String(r.type) as NotificationType,
      title: String(r.title),
      body: String(r.body),
      entityType: String(r.entity_type),
      entityId: String(r.entity_id),
      isRead: r.is_read === true,
      createdAt: toIso(r.created_at),
    })),
    unreadCount: Number(unread[0]?.n ?? 0),
  };
}

/** Mark one notification read — only the owner's own row can change. */
export async function markNotificationRead(
  db: NotifyDb,
  userId: string,
  notificationId: string,
): Promise<{ updated: boolean }> {
  await requireActiveStudent(userId, db);
  const rows = await db.query(
    `update notifications set is_read = true
     where id = $1 and user_id = $2 and not is_read returning id`,
    [notificationId, userId],
  );
  return { updated: rows.length > 0 };
}

/** Mark all of one user's notifications read. */
export async function markAllNotificationsRead(
  db: NotifyDb,
  userId: string,
): Promise<{ updated: number }> {
  await requireActiveStudent(userId, db);
  const rows = await db.query(
    `update notifications set is_read = true
     where user_id = $1 and not is_read returning id`,
    [userId],
  );
  return { updated: rows.length };
}

/**
 * Enqueue one outbox email unless an equivalent row (same purpose,
 * same entity, same recipient) is already queued / sending / sent.
 * The outbox has no entity column, so the entity travels inside
 * `template_data.entityId` and the check reads it back with `->>`.
 * Returns whether a new row was created.
 */
export async function enqueueNotificationEmailIfAbsent(
  db: NotifyDb,
  input: {
    recipient: string;
    subject: string;
    purpose: OutboxPurpose;
    templateData: Record<string, unknown>;
  },
): Promise<{ created: boolean; id: string | null }> {
  const entityId = input.templateData.entityId;
  if (typeof entityId === "string" && entityId.length > 0) {
    const existing = await db.query(
      `select id from email_outbox
        where purpose = $1 and recipient = $2
          and template_data ->> 'entityId' = $3
          and status in ('queued', 'sending', 'sent')
        limit 1`,
      [input.purpose, input.recipient, entityId],
    );
    if (existing[0]) return { created: false, id: String(existing[0].id) };
  }
  const { id } = await enqueueOutboxEmail(db, {
    recipient: input.recipient,
    subject: input.subject,
    purpose: input.purpose,
    template: input.purpose,
    templateData: input.templateData,
  });
  return { created: true, id };
}

/**
 * Notify a resolved recipient set: one in-app row + (when the
 * recipient has an email) one outbox email each. Per-recipient
 * failures are collected, never thrown, so one bad recipient cannot
 * block the rest — the caller decides what to do with `failures`
 * (normally: `runNotificationBestEffort` audits them).
 */
export async function notifyRecipients(
  db: NotifyDb,
  input: { recipients: NotificationRecipient[]; content: NotificationContent },
): Promise<DispatchResult> {
  const { recipients, content } = input;
  const seen = new Set<string>();
  let notified = 0;
  let emailed = 0;
  const failures: string[] = [];
  for (const recipient of recipients) {
    if (!recipient.userId || seen.has(recipient.userId)) continue;
    seen.add(recipient.userId);
    try {
      const { created } = await createNotification(db, {
        userId: recipient.userId,
        type: content.type,
        title: content.title,
        body: content.body,
        entityType: content.entityType,
        entityId: content.entityId,
      });
      if (created) notified += 1;
    } catch (err) {
      failures.push(
        `${recipient.userId}: in-app notification failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    if (recipient.email && recipient.email.includes("@")) {
      try {
        const { created } = await enqueueNotificationEmailIfAbsent(db, {
          recipient: recipient.email,
          subject: content.title,
          purpose: content.type,
          templateData: {
            name: recipient.name ?? "",
            title: content.title,
            body: content.body,
            detail: content.detail,
            entityId: content.entityId,
          },
        });
        if (created) emailed += 1;
      } catch (err) {
        failures.push(
          `${recipient.userId}: email enqueue failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  return { notified, emailed, failures };
}

/**
 * Record a notification-delivery failure as an audit row. Best
 * effort itself: it never throws, so a failing audit write cannot
 * break the academic operation either. The email half of a failure
 * additionally leaves its failed outbox row, which the Admin Control
 * Center surfaces and an admin can retry.
 */
export async function recordNotificationFailure(
  db: NotifyDb,
  input: {
    actorUserId: string | null;
    targetType: string;
    targetId: string;
    detail: string;
    error: string;
  },
): Promise<void> {
  try {
    await db.query(
      `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       values ($1, 'notification.failed', null, $2, $3, $4::jsonb, now())`,
      [
        input.actorUserId,
        input.targetType,
        input.targetId,
        JSON.stringify({ detail: input.detail, error: input.error.slice(0, 500) }),
      ],
    );
  } catch {
    // Delivery failure must never break the academic operation, and
    // neither may the record of it.
  }
}

export interface BestEffortContext {
  actorUserId: string | null;
  targetType: string;
  targetId: string;
  detail: string;
}

/**
 * Run a notification dispatcher AFTER the academic operation has
 * committed, with total failure isolation: the dispatcher may throw
 * or report per-recipient failures — either way the failure is
 * audited and swallowed, and this function resolves (never rejects).
 * Callers must invoke it only after the academic writes have
 * committed; it is not a transaction participant.
 */
export async function runNotificationBestEffort(
  db: NotifyDb,
  dispatch: () => Promise<DispatchResult>,
  context: BestEffortContext,
): Promise<{ ok: boolean; failures: string[] }> {
  try {
    const result = await dispatch();
    if (result.failures.length > 0) {
      await recordNotificationFailure(db, {
        actorUserId: context.actorUserId,
        targetType: context.targetType,
        targetId: context.targetId,
        detail: context.detail,
        error: result.failures.join("; "),
      });
      return { ok: false, failures: result.failures };
    }
    return { ok: true, failures: [] };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await recordNotificationFailure(db, {
      actorUserId: context.actorUserId,
      targetType: context.targetType,
      targetId: context.targetId,
      detail: context.detail,
      error: message,
    });
    return { ok: false, failures: [message] };
  }
}

/* ---------------------------------------------------------- recipients */

async function loadRecipients(
  db: NotifyDb,
  text: string,
  params: unknown[],
): Promise<NotificationRecipient[]> {
  const rows = await db.query(text, params);
  const out: NotificationRecipient[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const userId = asStr(r.user_id);
    if (!userId || seen.has(userId)) continue;
    seen.add(userId);
    out.push({
      userId,
      email: asStr(r.email),
      name: asStr(r.name),
    });
  }
  return out;
}

/**
 * Routine publish recipients: students enrolled in the affected
 * batches/sections (via enrollments — by batch/section AND by
 * course offering, unioned) AND the faculty assigned to those
 * courses (via the routine entries' faculty profile, falling back
 * to the course offering's faculty). A student with no enrollment
 * row for the affected offering is NOT notified — enrollment is the
 * source of truth for who takes a class.
 */
export async function resolveRoutineRecipients(
  db: NotifyDb,
  uploadId: string,
): Promise<NotificationRecipient[]> {
  // X-11 (owner decision 2026-12-10): suspended students receive NO
  // publication notifications, in-app or email. Both student paths
  // below therefore join `student_profiles` and require
  // `status = 'active'`. The faculty path is untouched — faculty
  // exclusion is governed by `approval_status = 'APPROVED'` only.
  const byBatchSection = await loadRecipients(
    db,
    `select distinct e.student_user_id as user_id, u.email, u."name" as name
     from enrollments e
     join "user" u on u.id = e.student_user_id
     join student_profiles sp on sp.user_id = e.student_user_id and sp.status = 'active'
     where e.status = 'enrolled'
       and (e.batch_id, e.section_id) in (
         select batch_id, section_id from routine_entries
         where routine_upload_id = $1 and batch_id is not null and section_id is not null
           and match_status <> 'removed'
       )`,
    [uploadId],
  );
  const byOffering = await loadRecipients(
    db,
    `select distinct e.student_user_id as user_id, u.email, u."name" as name
     from enrollments e
     join "user" u on u.id = e.student_user_id
     join student_profiles sp on sp.user_id = e.student_user_id and sp.status = 'active'
     where e.status = 'enrolled'
       and e.course_offering_id in (
         select course_offering_id from routine_entries
         where routine_upload_id = $1 and course_offering_id is not null
           and match_status <> 'removed'
       )`,
    [uploadId],
  );
  const faculty = await loadRecipients(
    db,
    `select distinct fp.user_id as user_id, u.email, u."name" as name
     from routine_entries re
     join faculty_profiles fp on fp.id = re.faculty_profile_id and fp.approval_status = 'APPROVED'
     join "user" u on u.id = fp.user_id
     where re.routine_upload_id = $1 and re.faculty_profile_id is not null
       and re.match_status <> 'removed'
     union
     select distinct fp.user_id as user_id, u.email, u."name" as name
     from routine_entries re
     join course_offerings co on co.id = re.course_offering_id
     join faculty_profiles fp on fp.id = co.faculty_profile_id and fp.approval_status = 'APPROVED'
     join "user" u on u.id = fp.user_id
     where re.routine_upload_id = $1 and re.course_offering_id is not null
       and co.faculty_profile_id is not null
       and re.match_status <> 'removed'
     union
     -- Phase 2C (A12): faculty linked to an affected offering through
     -- the 0022 fac_section_courses link — notified even when neither
     -- the entry nor the offering carries a faculty pointer (e.g. the
     -- offering pointer was never set). Inactive links do not notify.
     -- Suspended faculty are never notified (owner decision 2026-12-08,
     -- reconciliation C1/#3): only APPROVED profiles receive publication
     -- notifications.
     select distinct ffp.user_id as user_id, u.email, u."name" as name
     from routine_entries re
     join fac_section_courses sc on sc.course_offering_id = re.course_offering_id
     join fac_faculty_profiles ffp on ffp.id = sc.faculty_profile_id and ffp.approval_status = 'APPROVED'
     join "user" u on u.id = ffp.user_id
     where re.routine_upload_id = $1 and re.course_offering_id is not null
       and sc.active = true
       and re.match_status <> 'removed'`,
    [uploadId],
  );
  const merged = new Map<string, NotificationRecipient>();
  for (const r of [...byBatchSection, ...byOffering, ...faculty]) {
    merged.set(r.userId, r);
  }
  return [...merged.values()];
}

/**
 * Result publish recipients: the students whose records are in the
 * upload, PLUS the faculty linked to the affected offerings (Phase
 * 2D, A12 — mirroring what Phase 2C did for routine publish).
 *
 * Faculty paths (deduped by user id — a faculty member reachable by
 * two paths is notified exactly once). BOTH paths are gated on the
 * recorded student's ENROLLMENT, and that gate is load-bearing: a
 * result record carries no offering or section, so a section-blind
 * join (course + session + semester only) would notify every
 * section's faculty for a shared course. The enrollment join is
 * what makes the recipient the faculty member who actually teaches
 * that student:
 * 1. via enrollment → offering's `faculty_profile_id` pointer;
 * 2. via enrollment → offering → the 0022 `fac_section_courses`
 *    link — notified even when the offering carries no faculty
 *    pointer (e.g. the pointer was never set). Inactive links do
 *    not notify.
 * A faculty member linked to a DIFFERENT offering (no recorded
 * student enrolled there) is never notified. Students with no
 * enrollment are still notified themselves (path: the record) —
 * enrollment gates only the faculty paths.
 */
export async function resolveResultRecipients(
  db: NotifyDb,
  uploadId: string,
): Promise<NotificationRecipient[]> {
  // X-11 (owner decision 2026-12-10): suspended students receive NO
  // publication notifications, in-app or email. The student path
  // therefore joins `student_profiles` and requires
  // `status = 'active'`. The faculty paths are untouched — faculty
  // exclusion is governed by `approval_status = 'APPROVED'` only, and
  // a suspended student still does not gate faculty: the faculty
  // joins below are keyed to the recorded student's enrollment, and a
  // faculty member teaching an ACTIVE student is notified even when
  // another student on the same upload is suspended.
  // D3 (2026-12-11): only PUBLISHED records count — a student whose
  // only records in this upload were voided (or never published)
  // must not be told their results are published, and must receive
  // no hint about pending/unlinked/mismatched records.
  const students = await loadRecipients(
    db,
    `select distinct rr.student_user_id as user_id, u.email, u."name" as name
     from result_records rr
     join "user" u on u.id = rr.student_user_id
     join student_profiles sp on sp.user_id = rr.student_user_id and sp.status = 'active'
     where rr.result_upload_id = $1 and rr.student_user_id is not null and rr.is_published`,
    [uploadId],
  );
  const faculty = await loadRecipients(
    db,
    `select distinct fp.user_id as user_id, u.email, u."name" as name
     from result_records rr
     join enrollments e on e.student_user_id = rr.student_user_id and e.status = 'enrolled'
     join course_offerings co on co.id = e.course_offering_id
       and co.course_id = rr.course_id
       and co.academic_session_id is not distinct from rr.academic_session_id
       and co.semester_id is not distinct from rr.semester_id
     join faculty_profiles fp on fp.id = co.faculty_profile_id and fp.approval_status = 'APPROVED'
     join "user" u on u.id = fp.user_id
     where rr.result_upload_id = $1 and rr.student_user_id is not null and rr.is_published
       and co.faculty_profile_id is not null
     union
     -- Phase 2D (A12): faculty linked to the enrolled student's
     -- offering through the 0022 fac_section_courses link —
     -- notified even when the offering carries no faculty pointer.
     -- Inactive links do not notify. Suspended faculty are never
     -- notified (owner decision 2026-12-08, reconciliation C1/#3):
     -- only APPROVED profiles receive publication notifications.
     select distinct ffp.user_id as user_id, u.email, u."name" as name
     from result_records rr
     join enrollments e on e.student_user_id = rr.student_user_id and e.status = 'enrolled'
     join course_offerings co on co.id = e.course_offering_id
       and co.course_id = rr.course_id
       and co.academic_session_id is not distinct from rr.academic_session_id
       and co.semester_id is not distinct from rr.semester_id
     join fac_section_courses sc on sc.course_offering_id = co.id
     join fac_faculty_profiles ffp on ffp.id = sc.faculty_profile_id and ffp.approval_status = 'APPROVED'
     join "user" u on u.id = ffp.user_id
     where rr.result_upload_id = $1 and rr.student_user_id is not null and rr.is_published
       and sc.active = true`,
    [uploadId],
  );
  const merged = new Map<string, NotificationRecipient>();
  for (const r of [...students, ...faculty]) {
    merged.set(r.userId, r);
  }
  return [...merged.values()];
}

/** Marks-submission recipients: every platform_admin (the reviewers). */
export async function resolveAdminRecipients(db: NotifyDb): Promise<NotificationRecipient[]> {
  return loadRecipients(
    db,
    `select ar.user_id as user_id, u.email, u."name" as name
     from admin_roles ar
     join "user" u on u.id = ar.user_id
     where ar.role = 'platform_admin'`,
    [],
  );
}

/**
 * The faculty member who owns a marks sheet (via the section course's
 * faculty profile). Falls back to the user who submitted the sheet,
 * so a decision is still delivered when the profile link is missing.
 */
export async function resolveMarksSheetFaculty(
  db: NotifyDb,
  sheetId: string,
): Promise<NotificationRecipient | null> {
  const rows = await db.query(
    `select fp.user_id as user_id, u.email, u."name" as name
     from fac_marks_sheets ms
     join fac_section_courses sc on sc.id = ms.section_course_id
     join fac_faculty_profiles fp on fp.id = sc.faculty_profile_id
     join "user" u on u.id = fp.user_id
     where ms.id = $1 limit 1`,
    [sheetId],
  );
  const row = rows[0];
  if (row && asStr(row.user_id)) {
    return { userId: String(row.user_id), email: asStr(row.email), name: asStr(row.name) };
  }
  const sub = await db.query(
    `select ms.submitted_by as user_id, u.email, u."name" as name
     from fac_marks_sheets ms
     left join "user" u on u.id = ms.submitted_by
     where ms.id = $1 limit 1`,
    [sheetId],
  );
  const s = sub[0];
  if (s && asStr(s.user_id)) {
    return { userId: String(s.user_id), email: asStr(s.email), name: asStr(s.name) };
  }
  return null;
}

async function sessionName(db: NotifyDb, sessionId: string | null): Promise<string | null> {
  if (!sessionId) return null;
  const rows = await db.query(`select name from academic_sessions where id = $1 limit 1`, [sessionId]);
  return rows[0] ? asStr(rows[0].name) : null;
}

async function semesterName(db: NotifyDb, semesterId: string | null): Promise<string | null> {
  if (!semesterId) return null;
  const rows = await db.query(`select name from semesters where id = $1 limit 1`, [semesterId]);
  return rows[0] ? asStr(rows[0].name) : null;
}

/* ------------------------------------------------------------ dispatchers */

export interface RoutinePublishedInput {
  uploadId: string;
  versionNo: number;
  entries: number;
  sessionId: string | null;
  /**
   * D6 (2026-12-11): the notification dedup key. Defaults to the
   * upload id. A restore notifies about the SAME upload again, so it
   * passes `${uploadId}#restore:${newVersionId}` — otherwise the
   * restore notice would be swallowed behind the original publish
   * notice (same pattern as the D7 corrected-result notice).
   */
  entityId?: string;
}

export async function notifyRoutinePublished(
  db: NotifyDb,
  input: RoutinePublishedInput,
): Promise<DispatchResult> {
  const recipients = await resolveRoutineRecipients(db, input.uploadId);
  const session = (await sessionName(db, input.sessionId)) ?? "the current session";
  return notifyRecipients(db, {
    recipients,
    content: {
      type: "routine_published",
      title: "New class routine published",
      body: `A new class routine (version ${input.versionNo}) for ${session} is now available — ${input.entries} classes.`,
      detail: `Session: ${session} · Routine version ${input.versionNo}`,
      entityType: "routine_upload",
      entityId: input.entityId ?? input.uploadId,
    },
  });
}

export interface ResultsPublishedInput {
  uploadId: string;
  published: number;
  sessionId: string | null;
  semesterId: string | null;
  /**
   * User ids that must NOT receive the initial-publication
   * notification because they are receiving the corrected-result
   * notification for the same upload instead (see
   * `notifyResultsCorrected`). Empty/absent = no exclusion.
   */
  excludeUserIds?: string[];
}

export async function notifyResultsPublished(
  db: NotifyDb,
  input: ResultsPublishedInput,
): Promise<DispatchResult> {
  const recipients = await resolveResultRecipients(db, input.uploadId);
  const excluded = new Set(input.excludeUserIds ?? []);
  const kept = excluded.size === 0 ? recipients : recipients.filter((r) => !excluded.has(r.userId));
  const semester = await semesterName(db, input.semesterId);
  const session = await sessionName(db, input.sessionId);
  const label = semester ?? session ?? "the current term";
  return notifyRecipients(db, {
    recipients: kept,
    content: {
      type: "result_published",
      title: "Your results are published",
      body: `Results for ${label} have been published — ${input.published} record${input.published === 1 ? "" : "s"} in this publication.`,
      detail: `Term: ${label} · ${input.published} record${input.published === 1 ? "" : "s"}`,
      entityType: "result_upload",
      entityId: input.uploadId,
    },
  });
}

/**
 * Events/news publish recipients (Part 3, owner directive
 * 2026-12-12 ~01:11 +06): every student with an ACTIVE profile.
 * Unlike routine/result publish, an event/notice is not tied to a
 * batch, section or course offering, so there is no enrollment to
 * gate on — the whole active student body is the audience. X-11
 * (owner decision 2026-12-10): suspended students receive NO
 * publication notifications. Pending students cannot read the inbox
 * anyway (`listNotifications` requires an active student), so they
 * are excluded here as well. Faculty and admin are NOT notified:
 * the owner's direction is students.
 */
export async function resolveEventsNewsRecipients(
  db: NotifyDb,
): Promise<NotificationRecipient[]> {
  return loadRecipients(
    db,
    `select distinct sp.user_id as user_id, u.email, u."name" as name
     from student_profiles sp
     join "user" u on u.id = sp.user_id
     where sp.status = 'active'`,
    [],
  );
}

export interface EventsNewsPublishedInput {
  itemId: string;
  kind: "event" | "notice";
  title: string;
  body: string;
  category: string | null;
  /**
   * The `published_at` timestamp of THIS publication (set by the
   * publish UPDATE). The notification dedup key is
   * (type, entity_type, entity_id, user_id), so the entity id must
   * be distinct per publication event: publish → unpublish →
   * publish again is a new publication and notifies again. Without
   * the suffix the second publish would be silently swallowed
   * behind the first notice (and the same for the email
   * check-before-enqueue on (purpose, entityId, recipient)).
   */
  publishedAt: string | null;
}

export async function notifyEventsNewsPublished(
  db: NotifyDb,
  input: EventsNewsPublishedInput,
): Promise<DispatchResult> {
  const recipients = await resolveEventsNewsRecipients(db);
  const kindLabel = input.kind === "event" ? "event" : "notice";
  return notifyRecipients(db, {
    recipients,
    content: {
      type: "events_news_published",
      title: `New ${kindLabel}: ${input.title}`,
      body: input.body,
      detail: `${kindLabel === "event" ? "Event" : "Notice"} · ${input.category ?? "General"}`,
      entityType: "events_news",
      entityId: input.publishedAt ? `${input.itemId}#${input.publishedAt}` : input.itemId,
    },
  });
}

/**
 * Corrected-result recipients (Q-004, owner decision 2026-12-10):
 * only the students whose (student, course) pair was superseded by
 * this publication, the faculty linked to THOSE students' offerings
 * (same two enrollment-gated paths as `resolveResultRecipients`,
 * restricted to the superseded student set), and every
 * platform_admin. Anyone else on the upload gets the ordinary
 * initial-publication notification instead — a corrected student is
 * never told twice about the same upload.
 *
 * Suspended students are excluded here too (X-11): the student path
 * requires `student_profiles.status = 'active'`. Faculty/admin
 * recipients are unaffected by a student's suspension.
 */
export async function resolveCorrectedResultRecipients(
  db: NotifyDb,
  uploadId: string,
  supersededStudentUserIds: string[],
): Promise<NotificationRecipient[]> {
  if (supersededStudentUserIds.length === 0) return [];
  // D3 (2026-12-11): only PUBLISHED records — the corrected
  // student is notified about their live, corrected result, never
  // about a voided or unpublished record.
  const students = await loadRecipients(
    db,
    `select distinct rr.student_user_id as user_id, u.email, u."name" as name
     from result_records rr
     join "user" u on u.id = rr.student_user_id
     join student_profiles sp on sp.user_id = rr.student_user_id and sp.status = 'active'
     where rr.result_upload_id = $1 and rr.student_user_id = any($2) and rr.is_published`,
    [uploadId, supersededStudentUserIds],
  );
  const faculty = await loadRecipients(
    db,
    `select distinct fp.user_id as user_id, u.email, u."name" as name
     from result_records rr
     join enrollments e on e.student_user_id = rr.student_user_id and e.status = 'enrolled'
     join course_offerings co on co.id = e.course_offering_id
       and co.course_id = rr.course_id
       and co.academic_session_id is not distinct from rr.academic_session_id
       and co.semester_id is not distinct from rr.semester_id
     join faculty_profiles fp on fp.id = co.faculty_profile_id and fp.approval_status = 'APPROVED'
     join "user" u on u.id = fp.user_id
     where rr.result_upload_id = $1 and rr.student_user_id = any($2) and rr.is_published
       and co.faculty_profile_id is not null
     union
     select distinct ffp.user_id as user_id, u.email, u."name" as name
     from result_records rr
     join enrollments e on e.student_user_id = rr.student_user_id and e.status = 'enrolled'
     join course_offerings co on co.id = e.course_offering_id
       and co.course_id = rr.course_id
       and co.academic_session_id is not distinct from rr.academic_session_id
       and co.semester_id is not distinct from rr.semester_id
     join fac_section_courses sc on sc.course_offering_id = co.id
     join fac_faculty_profiles ffp on ffp.id = sc.faculty_profile_id and ffp.approval_status = 'APPROVED'
     join "user" u on u.id = ffp.user_id
     where rr.result_upload_id = $1 and rr.student_user_id = any($2) and rr.is_published
       and sc.active = true`,
    [uploadId, supersededStudentUserIds],
  );
  const admins = await resolveAdminRecipients(db);
  const merged = new Map<string, NotificationRecipient>();
  for (const r of [...students, ...faculty, ...admins]) {
    merged.set(r.userId, r);
  }
  return [...merged.values()];
}

export interface ResultsCorrectedInput {
  uploadId: string;
  /** (student, course) pairs this publication superseded. */
  supersededPairs: { studentUserId: string; courseId: string }[];
  sessionId: string | null;
  semesterId: string | null;
  /**
   * Notification entity id. Defaults to the upload id (the old
   * publish path, where the correcting upload was always a NEW
   * upload). The D7 replacement-approval path MUST pass a distinct
   * entity (e.g. `<uploadId>#replacement:<requestId>`): the approval
   * corrects records of the ORIGINAL upload, and the initial
   * publication notification for that upload already occupies the
   * (type, entity, user) dedup key — without a distinct entity the
   * corrected notice would be silently swallowed as a replay, and
   * the corrected student would never be told. A distinct entity
   * per approval also means a SECOND approved replacement for the
   * same record notifies again (a new event), while a replay of the
   * SAME approval still dedups.
   */
  entityId?: string;
}

/**
 * Corrected-result notification (Q-004). Sent ONLY after the
 * correcting publication has committed, and only to the recipients
 * from `resolveCorrectedResultRecipients` — never for a failed or
 * rolled-back publication (the caller invokes this after commit).
 *
 * No new `notifications.type` value is introduced: migration 0018
 * CHECK-constrains `type` (and the outbox purpose/template) to six
 * values, so a dedicated `result_corrected` type would need a
 * migration. The corrected notification therefore reuses
 * `result_published` with a distinct title/body and the correcting
 * upload as its entity — a student who also receives the initial
 * notification for a different upload is never confused with this
 * one, and the (type, entity, user) dedup backstop still suppresses
 * retries. A dedicated type is a documented follow-up, not a silent
 * schema change: see the Batch D proposals / next-phase report.
 */
export async function notifyResultsCorrected(
  db: NotifyDb,
  input: ResultsCorrectedInput,
): Promise<DispatchResult> {
  const studentIds = [...new Set(input.supersededPairs.map((p) => p.studentUserId))];
  const recipients = await resolveCorrectedResultRecipients(db, input.uploadId, studentIds);
  const semester = await semesterName(db, input.semesterId);
  const session = await sessionName(db, input.sessionId);
  const label = semester ?? session ?? "the current term";
  const n = input.supersededPairs.length;
  return notifyRecipients(db, {
    recipients,
    content: {
      type: "result_published",
      title: "A published result was corrected",
      body: `A previously published result for ${label} was corrected — ${n} record${n === 1 ? "" : "s"} superseded by this publication. Please check your updated result.`,
      detail: `Term: ${label} · corrected records: ${n}`,
      entityType: "result_upload",
      entityId: input.entityId ?? input.uploadId,
    },
  });
}

export interface MarksSubmittedInput {
  sheetId: string;
  courseId: string;
  courseCode: string;
  submittedBy: string;
  /** Sheet version at submit time. Each submission bumps the version,
   * so the notification entity is per submission, not per sheet —
   * a resubmission after a return notifies admins again instead of
   * being swallowed by the (type, entity, user) dedup key. */
  version?: number;
}

export async function notifyMarksSubmitted(
  db: NotifyDb,
  input: MarksSubmittedInput,
): Promise<DispatchResult> {
  const recipients = await resolveAdminRecipients(db);
  // Per-submission entity: the sheet version distinguishes a
  // resubmission after a return from a replay of the same submit.
  // Without a version the caller is a replay, so the plain sheet id
  // keeps the old dedup behaviour.
  const entityId =
    input.version != null ? `${input.sheetId}#v${input.version}` : input.sheetId;
  return notifyRecipients(db, {
    recipients,
    content: {
      type: "marks_submitted",
      title: "Marks sheet submitted for review",
      body: `The marks sheet for ${input.courseCode} has been submitted by faculty and is awaiting Admin review.`,
      detail: `Course: ${input.courseCode}`,
      entityType: "marks_sheet",
      entityId,
    },
  });
}

export interface MarksDecisionInput {
  sheetId: string;
  courseId: string;
  courseCode: string;
  decision: MarksDecision;
  reason: string | null;
  actorUserId: string;
}

const MARKS_DECISION_CONTENT: Record<
  MarksDecision,
  { type: NotificationType; title: string; body: (courseCode: string) => string }
> = {
  approved: {
    type: "marks_approved",
    title: "Your marks sheet was approved",
    body: (courseCode) => `The marks sheet for ${courseCode} has been approved by Admin.`,
  },
  returned: {
    type: "marks_returned",
    title: "Your marks sheet was returned for correction",
    body: (courseCode) =>
      `The marks sheet for ${courseCode} was returned for correction. Please correct it and resubmit.`,
  },
  reopened: {
    type: "marks_reopened",
    title: "Your approved marks sheet was reopened",
    body: (courseCode) =>
      `An approved marks sheet for ${courseCode} was reopened for correction. Please correct it and resubmit.`,
  },
};

export async function notifyMarksDecision(
  db: NotifyDb,
  input: MarksDecisionInput,
): Promise<DispatchResult> {
  const faculty = await resolveMarksSheetFaculty(db, input.sheetId);
  const recipients = faculty ? [faculty] : [];
  const content = MARKS_DECISION_CONTENT[input.decision];
  const detail =
    input.reason && input.reason.trim()
      ? `Course: ${input.courseCode} · Reason: ${input.reason.trim()}`
      : `Course: ${input.courseCode}`;
  return notifyRecipients(db, {
    recipients,
    content: {
      type: content.type,
      title: content.title,
      body: content.body(input.courseCode),
      detail,
      entityType: "marks_sheet",
      entityId: input.sheetId,
    },
  });
}

/**
 * The faculty module's notify hook (see `Deps.notifyMarks`): one
 * entry point for all four marks events, so the module service never
 * touches the host's notification tables directly.
 */
export interface MarksNotificationEvent {
  kind: NotificationType;
  sheetId: string;
  courseId: string;
  courseCode: string;
  actorUserId: string;
  actorRole: string;
  reason?: string | null;
  /** Sheet version at the time of the event (submit bumps it).
   * Carried so a resubmission is a distinct notification event. */
  version?: number;
}

export async function notifyMarksEvent(
  db: NotifyDb,
  event: MarksNotificationEvent,
): Promise<DispatchResult> {
  if (event.kind === "marks_submitted") {
    return notifyMarksSubmitted(db, {
      sheetId: event.sheetId,
      courseId: event.courseId,
      courseCode: event.courseCode,
      submittedBy: event.actorUserId,
      version: event.version,
    });
  }
  const decision: MarksDecision =
    event.kind === "marks_approved"
      ? "approved"
      : event.kind === "marks_reopened"
        ? "reopened"
        : "returned";
  return notifyMarksDecision(db, {
    sheetId: event.sheetId,
    courseId: event.courseId,
    courseCode: event.courseCode,
    decision,
    reason: event.reason ?? null,
    actorUserId: event.actorUserId,
  });
}
