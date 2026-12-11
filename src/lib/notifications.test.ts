/**
 * Notification Gap Fix tests (migration 0018).
 *
 * The four academic events — routine publish, result publish, faculty
 * marks submission, marks approval decision (approve / return /
 * reopen) — previously wrote ONLY audit_logs rows. These tests prove,
 * on a fresh PGLite DB with synthetic data only, that each event now
 * produces BOTH a server-side in-app notification AND an email_outbox
 * row, that a notification failure can never roll back the academic
 * operation, that a replay creates no duplicate, and that a failed
 * delivery is visible in the Admin Control Center and retryable.
 * The real application c25b3803 is never referenced.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite, type TestPglite } from "./test-pglite.ts";
import type { DbPort } from "./registration/register.server.ts";
import {
  createRoutineUploadImpl,
  publishRoutineImpl,
  type RoutineStorage,
} from "./routine/admin.server.ts";
import {
  createResultUploadImpl,
  publishResultsImpl,
  type ResultStorage,
} from "./results/admin.server.ts";
import {
  claimDueEmails,
  enqueueOutboxEmail,
  markOutboxFailed,
  parseOutboxRow,
  renderOutboxEmail,
} from "./email-outbox.server.ts";
import {
  createNotification,
  enqueueNotificationEmailIfAbsent,
  listNotifications,
  markAllNotificationsRead,
  markNotificationRead,
  notifyEventsNewsPublished,
  notifyResultsPublished,
  notifyRoutinePublished,
  resolveEventsNewsRecipients,
  resolveResultRecipients,
  resolveRoutineRecipients,
  type DispatchResult,
} from "./notifications.server.ts";
import { getOverviewImpl, retryFailedNotificationImpl } from "./admin/control-center.server.ts";
import { createTestPgDb, createHostMarksNotifier, UniConnectAuditSink, UniConnectDirectoryAdapter } from "./faculty/adapters.ts";
import { systemClock } from "./faculty/adapters/defaults.ts";
import type { Deps, ModuleConfig } from "./faculty/services/context.ts";
import {
  adminApproveSheet,
  adminReopenSheet,
  adminReturnForCorrection,
  submitSheet,
} from "./faculty/services/marksSheet.ts";

const ADMIN = "admin-1";
const ADMIN2 = "admin-2";
const FACULTY_USER = "fac-1";

let t: TestPglite;
let db: DbPort;

/** Transaction runner over the test PGLite (mirrors withTransaction). */
async function tx<T>(fn: (txDb: DbPort) => Promise<T>): Promise<T> {
  return t.pg.transaction(async (txc) => {
    const txDb: DbPort = {
      query: async (text, params = []) =>
        (await txc.query(text, params)).rows as Record<string, unknown>[],
    };
    return fn(txDb);
  });
}

async function seed() {
  t = await createTestPglite();
  db = { query: async (text, params = []) => t.sql.query(text, params) };
  await t.pg.exec(`
    insert into "user"(id, name, email, "emailVerified") values
      ('${ADMIN}','Admin One','admin@e2e-test.example', true),
      ('${ADMIN2}','Admin Two','admin2@e2e-test.example', true),
      ('stu-a','Student A','a@e2e-test.example', true),
      ('stu-b','Student B','b@e2e-test.example', true),
      ('${FACULTY_USER}','Faculty One','fac@e2e-test.example', true);
    insert into admin_roles(user_id, role, university) values
      ('${ADMIN}','platform_admin', null);
    -- NOTE (2026-12-11, migration 0037): the single-admin rule is
    -- DB-enforced — at most one platform_admin row can exist.
    -- ADMIN2 stays as a plain user (a former admin) so the
    -- marks-submit test can assert non-admins are NOT notified.
    insert into student_profiles(user_id, full_name, phone, personal_email, university, department, batch, student_id, status)
      values ('stu-a','Student A','01000000001','a@e2e-test.example','Metropolitan University','CSE','60','232-115-001','active'),
             ('stu-b','Student B','01000000002','b@e2e-test.example','Metropolitan University','CSE','60','232-115-002','active');
    insert into faculty_profiles(id, user_id, short_form, approval_status)
      values ('fp-1','${FACULTY_USER}','SRC','APPROVED');
    insert into departments(id, name, code) values ('d1','CSE','CSE');
    insert into programs(id, department_id, name, code) values ('p1','d1','BSc CSE','BSC-CSE');
    insert into batches(id, program_id, batch_no, name) values ('b60','p1',60,'60th'), ('b58','p1',58,'58th');
    insert into sections(id, batch_id, name) values ('s60a','b60','A'), ('s60b','b60','B'), ('s58c','b58','C');
    insert into academic_sessions(id, name, term, year, status) values ('as1','Autumn 2026','Autumn',2026,'active');
    insert into semesters(id, academic_session_id, name, year_no, term_no) values ('sem1','as1','3rd year 1st term',3,1);
    insert into courses(id, code, title, short_form, credit) values
      ('c-ai','CSE-401','Artificial Intelligence','AI',3),
      ('c-dsp','CSE-134','Data Structure Lab','DSP',1.5);
    insert into course_offerings(id, course_id, academic_session_id, batch_id, section_id, faculty_profile_id)
      values ('o-ai-a','c-ai','as1','b60','s60a','fp-1'),
             ('o-ai-b','c-ai','as1','b60','s60b',null),
             ('o-dsp','c-dsp','as1','b58','s58c',null);
    insert into enrollments(id, student_user_id, course_offering_id, batch_id, section_id, status)
      values ('e-a','stu-a','o-ai-a','b60','s60a','enrolled');
    insert into fac_faculty_profiles(id, user_id, designation, department, approval_status, created_at, updated_at)
      values ('ff-1','${FACULTY_USER}','Lecturer','CSE','APPROVED',now(),now());
    insert into fac_section_courses(id, faculty_profile_id, course_code, course_title, batch_ref, batch_label, section_ref, section_label, max_assignment_marks, max_project_marks, max_others_marks, max_attendance_marks, active, created_by, created_at, updated_at)
      values ('sc-1','ff-1','CSE-421','Artificial Intelligence','b60','60 Batch','s60a','A',10,15,5,10,true,'${ADMIN}',now(),now());
  `);
}

function fakeStorage(): RoutineStorage & ResultStorage {
  return {
    put: async () => undefined,
    get: async () => ({ body: new Uint8Array(Buffer.from("%PDF-1.4 fake")), contentType: "application/pdf" }),
  };
}

async function countNotifications(userId: string, type?: string): Promise<number> {
  const rows = await t.sql.query<{ n: number }>(
    type
      ? `select count(*)::int as n from notifications where user_id = $1 and type = $2`
      : `select count(*)::int as n from notifications where user_id = $1`,
    type ? [userId, type] : [userId],
  );
  return Number(rows[0]?.n ?? 0);
}

async function countOutbox(purpose?: string, recipient?: string): Promise<number> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (purpose) { params.push(purpose); where.push(`purpose = $${params.length}`); }
  if (recipient) { params.push(recipient); where.push(`recipient = $${params.length}`); }
  const rows = await t.sql.query<{ n: number }>(
    `select count(*)::int as n from email_outbox${where.length ? ` where ${where.join(" and ")}` : ""}`,
    params,
  );
  return Number(rows[0]?.n ?? 0);
}

async function makePublishableRoutineUpload(): Promise<string> {
  const { uploadId } = await createRoutineUploadImpl(
    ADMIN,
    { filename: "r.pdf", base64: Buffer.from("%PDF-1.4 fake").toString("base64") },
    { db, storage: fakeStorage() },
  );
  // The upload's session is set by extraction; this test bypasses it, so it links as1 directly.
  await t.pg.exec(`update routine_uploads set academic_session_id = 'as1' where id = '${uploadId}'`);
  await t.pg.exec(`
    insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, course_short_form_raw, faculty_short_form_raw, match_status)
      values ('re-${uploadId.slice(0, 8)}','${uploadId}','o-ai-a',0,'09:00','10:30','503','b60','s60a','AI','SRC','matched');
  `);
  return uploadId;
}

async function makePublishableResultUpload(): Promise<string> {
  const { uploadId } = await createResultUploadImpl(
    ADMIN,
    { filename: "r.pdf", base64: Buffer.from("%PDF-1.4 fake").toString("base64") },
    { db, storage: fakeStorage() },
  );
  // The upload's session + semester are set by extraction; this test bypasses it, so it links as1/sem1 directly.
  await t.pg.exec(`update result_uploads set academic_session_id = 'as1', semester_id = 'sem1' where id = '${uploadId}'`);
  await t.pg.exec(`
    insert into result_records(id, result_upload_id, student_user_id, student_id_raw, course_id, course_code_raw, course_title_raw, credit, letter_grade, grade_point, status, semester_id, academic_session_id, attempt_no, ocr_confidence, match_status)
      values ('rr-1','${uploadId}','stu-a','232-115-001','c-ai','CSE-401','Artificial Intelligence',3,'A','4','regular','sem1','as1',1,92,'matched');
  `);
  return uploadId;
}

const MARKS_CONFIG: ModuleConfig = {
  allowedEmailDomains: ["e2e-test.example"],
  adminRoles: ["ADMIN"],
  reopenRoles: ["FACULTY", "ADMIN"],
  categoryRules: { projectKeywords: ["project"], othersKeywords: ["quiz"] },
  appBaseUrl: "https://uniconnect.tahmidanwarmubin.workers.dev",
  demoMode: false,
  driveVerify: false,
};

function makeMarksDeps(
  notifyMarks?: Deps["notifyMarks"],
): { deps: Deps; moduleDb: ReturnType<typeof createTestPgDb> } {
  const moduleDb = createTestPgDb(t.pg);
  const sqlProvider = () => Promise.resolve(t.sql);
  // Only the fields the exercised marks paths touch are real (db,
  // directory, audit, clock, config, notifyMarks); the rest are
  // never called by submit/approve/return/reopen.
  const deps = {
    db: moduleDb,
    directory: new UniConnectDirectoryAdapter(sqlProvider),
    audit: new UniConnectAuditSink(sqlProvider),
    clock: systemClock,
    config: MARKS_CONFIG,
    notifyMarks,
  } as unknown as Deps;
  return { deps, moduleDb };
}

async function sheetStatus(sheetId: string): Promise<string> {
  const rows = await t.sql.query<{ status: string }>(
    `select status from fac_marks_sheets where id = $1`,
    [sheetId],
  );
  return String(rows[0]?.status ?? "");
}

describe("notifications: routine publish", () => {
  beforeEach(seed);

  it("notifies enrolled students + assigned faculty in-app and by email", async () => {
    const uploadId = await makePublishableRoutineUpload();
    const published = await publishRoutineImpl(ADMIN, uploadId, { db, tx });
    assert.equal(published.versionNo, 1);

    // In-app: the enrolled student and the offering's faculty are
    // notified; the unenrolled student is not.
    assert.equal(await countNotifications("stu-a", "routine_published"), 1);
    assert.equal(await countNotifications(FACULTY_USER, "routine_published"), 1);
    assert.equal(await countNotifications("stu-b", "routine_published"), 0);
    const inbox = await listNotifications(db, "stu-a");
    assert.equal(inbox.unreadCount, 1);
    assert.equal(inbox.notifications[0].entityType, "routine_upload");
    assert.equal(inbox.notifications[0].entityId, uploadId);
    assert.match(inbox.notifications[0].title, /routine/i);

    // Email: one outbox row per recipient, same purpose, renderable.
    assert.equal(await countOutbox("routine_published", "a@e2e-test.example"), 1);
    assert.equal(await countOutbox("routine_published", "fac@e2e-test.example"), 1);
    const rows = await t.sql.query<Record<string, unknown>>(
      `select * from email_outbox where purpose = 'routine_published' and recipient = 'a@e2e-test.example'`,
    );
    const rendered = renderOutboxEmail(parseOutboxRow(rows[0]), { baseUrl: "https://example.invalid" });
    assert.match(rendered.text, /routine/i);
    await t.pg.close();
  });

  it("a throwing notifier does not roll back the publish", async () => {
    const uploadId = await makePublishableRoutineUpload();
    const throwing = async (): Promise<DispatchResult> => {
      throw new Error("notification service down");
    };
    const published = await publishRoutineImpl(ADMIN, uploadId, {
      db,
      tx,
      notifyPublished: throwing,
    });
    assert.equal(published.versionNo, 1);
    // The publish committed: the version is current.
    const versions = await t.sql.query<{ is_current: boolean }>(
      `select is_current from routine_versions where routine_upload_id = $1`,
      [uploadId],
    );
    assert.equal(versions[0]?.is_current, true);
    // The failure was recorded, and nothing was notified.
    const failed = await t.sql.query<{ n: number }>(
      `select count(*)::int as n from audit_logs where action = 'notification.failed' and target_id = $1`,
      [uploadId],
    );
    assert.equal(Number(failed[0]?.n), 1);
    assert.equal(await countNotifications("stu-a"), 0);
    assert.equal(await countOutbox("routine_published"), 0);
    await t.pg.close();
  });

  it("replaying the dispatcher creates no second notification or email", async () => {
    const uploadId = await makePublishableRoutineUpload();
    await publishRoutineImpl(ADMIN, uploadId, { db, tx });
    assert.equal(await countNotifications("stu-a", "routine_published"), 1);
    assert.equal(await countOutbox("routine_published", "a@e2e-test.example"), 1);
    // A replay of the same event (e.g. a retried publish handler).
    await notifyRoutinePublished(db, { uploadId, versionNo: 1, entries: 1, sessionId: "as1" });
    assert.equal(await countNotifications("stu-a", "routine_published"), 1);
    assert.equal(await countNotifications(FACULTY_USER, "routine_published"), 1);
    assert.equal(await countOutbox("routine_published", "a@e2e-test.example"), 1);
    assert.equal(await countOutbox("routine_published", "fac@e2e-test.example"), 1);
    // The in-app unique index is the backstop, not just the code path.
    const again = await createNotification(db, {
      userId: "stu-a",
      type: "routine_published",
      title: "dup",
      body: "dup",
      entityType: "routine_upload",
      entityId: uploadId,
    });
    assert.equal(again.created, false);
    await t.pg.close();
  });
});

describe("notifications: result publish", () => {
  beforeEach(seed);

  it("notifies only the students whose results were published", async () => {
    const uploadId = await makePublishableResultUpload();
    const published = await publishResultsImpl(ADMIN, uploadId, { db, tx });
    assert.equal(published.published, 1);
    assert.equal(await countNotifications("stu-a", "result_published"), 1);
    assert.equal(await countNotifications("stu-b", "result_published"), 0);
    assert.equal(await countOutbox("result_published", "a@e2e-test.example"), 1);
    assert.equal(await countOutbox("result_published", "b@e2e-test.example"), 0);
    const inbox = await listNotifications(db, "stu-a");
    assert.equal(inbox.notifications[0].entityId, uploadId);
    await t.pg.close();
  });

  it("a throwing notifier does not roll back the publish", async () => {
    const uploadId = await makePublishableResultUpload();
    const published = await publishResultsImpl(ADMIN, uploadId, {
      db,
      tx,
      notifyPublished: async (): Promise<DispatchResult> => {
        throw new Error("notification service down");
      },
    });
    assert.equal(published.published, 1);
    const records = await t.sql.query<{ is_published: boolean }>(
      `select is_published from result_records where result_upload_id = $1`,
      [uploadId],
    );
    assert.equal(records[0]?.is_published, true);
    const failed = await t.sql.query<{ n: number }>(
      `select count(*)::int as n from audit_logs where action = 'notification.failed' and target_id = $1`,
      [uploadId],
    );
    assert.equal(Number(failed[0]?.n), 1);
    assert.equal(await countNotifications("stu-a"), 0);
    await t.pg.close();
  });

  it("replaying the dispatcher creates no second notification or email", async () => {
    const uploadId = await makePublishableResultUpload();
    await publishResultsImpl(ADMIN, uploadId, { db, tx });
    await notifyResultsPublished(db, { uploadId, published: 1, sessionId: "as1", semesterId: "sem1" });
    assert.equal(await countNotifications("stu-a", "result_published"), 1);
    assert.equal(await countOutbox("result_published", "a@e2e-test.example"), 1);
    await t.pg.close();
  });
});

describe("notifications: events/news publish (0046)", () => {
  beforeEach(seed);

  const INPUT = {
    itemId: "ev-1",
    kind: "notice" as const,
    title: "Midterm routine published",
    body: "The midterm routine is now available on the Routine page.",
    category: "Academic",
    publishedAt: "2026-12-12T01:00:00.000Z",
  };

  it("notifies every active student in-app and by email; suspended students get nothing", async () => {
    await t.pg.exec(`
      insert into "user"(id, name, email, "emailVerified") values
        ('stu-sus','Student Suspended','sus@e2e-test.example', true);
      insert into student_profiles(user_id, full_name, phone, personal_email, university, department, batch, student_id, status)
        values ('stu-sus','Student Suspended','01000000003','sus@e2e-test.example','Metropolitan University','CSE','60','232-115-003','suspended');
    `);
    const recipients = await resolveEventsNewsRecipients(db);
    assert.deepEqual(
      recipients.map((r) => r.userId).sort(),
      ["stu-a", "stu-b"],
    );

    const result = await notifyEventsNewsPublished(db, INPUT);
    assert.equal(result.notified, 2);
    assert.equal(result.emailed, 2);
    assert.deepEqual(result.failures, []);
    assert.equal(await countNotifications("stu-a", "events_news_published"), 1);
    assert.equal(await countNotifications("stu-b", "events_news_published"), 1);
    assert.equal(await countNotifications("stu-sus", "events_news_published"), 0);
    const inbox = await listNotifications(db, "stu-a");
    assert.equal(inbox.unreadCount, 1);
    assert.equal(inbox.notifications[0].entityType, "events_news");
    assert.equal(inbox.notifications[0].entityId, `${INPUT.itemId}#${INPUT.publishedAt}`);
    assert.match(inbox.notifications[0].title, /Midterm routine published/);
    assert.equal(await countOutbox("events_news_published", "a@e2e-test.example"), 1);
    assert.equal(await countOutbox("events_news_published", "b@e2e-test.example"), 1);
    assert.equal(await countOutbox("events_news_published", "sus@e2e-test.example"), 0);
    const rows = await t.sql.query<Record<string, unknown>>(
      `select * from email_outbox where purpose = 'events_news_published' and recipient = 'a@e2e-test.example'`,
    );
    const rendered = renderOutboxEmail(parseOutboxRow(rows[0]), { baseUrl: "https://example.invalid" });
    assert.match(rendered.text, /Midterm routine published/);
    await t.pg.close();
  });

  it("replaying the same publication creates no duplicate; a re-publish notifies again", async () => {
    await notifyEventsNewsPublished(db, INPUT);
    assert.equal(await countNotifications("stu-a", "events_news_published"), 1);
    assert.equal(await countOutbox("events_news_published", "a@e2e-test.example"), 1);
    // Same publication event replayed (same published_at): dedup.
    await notifyEventsNewsPublished(db, INPUT);
    assert.equal(await countNotifications("stu-a", "events_news_published"), 1);
    assert.equal(await countOutbox("events_news_published", "a@e2e-test.example"), 1);
    // A new publication of the same item (new published_at): a new notice.
    await notifyEventsNewsPublished(db, { ...INPUT, publishedAt: "2026-12-12T02:00:00.000Z" });
    assert.equal(await countNotifications("stu-a", "events_news_published"), 2);
    assert.equal(await countOutbox("events_news_published", "a@e2e-test.example"), 2);
    await t.pg.close();
  });
});

describe("notifications: suspended faculty are never notified (H-10)", () => {
  beforeEach(seed);

  it("routine + result resolvers exclude SUSPENDED faculty from every branch", async () => {
    await t.pg.exec(`
      insert into "user"(id, name, email, "emailVerified") values
        ('fac-sus','Suspended Host','sush@e2e-test.example', true),
        ('fac-mod-sus','Suspended Module','susm@e2e-test.example', true);
      insert into faculty_profiles(id, user_id, short_form, approval_status)
        values ('fp-sus','fac-sus','SUS','SUSPENDED');
      insert into fac_faculty_profiles(id, user_id, designation, department, approval_status, created_at, updated_at)
        values ('ff-sus','fac-mod-sus','Lecturer','CSE','SUSPENDED', now(), now());
      insert into course_offerings(id, course_id, academic_session_id, batch_id, section_id, faculty_profile_id)
        values ('o-sus','c-ai','as1','b58','s58c','fp-sus');
      insert into fac_section_courses(id, faculty_profile_id, course_code, course_title, batch_ref, batch_label, section_ref, section_label, max_assignment_marks, max_project_marks, max_others_marks, max_attendance_marks, active, created_by, created_at, updated_at, course_offering_id)
        values ('sc-sus','ff-sus','CSE-401','Artificial Intelligence','b60','60 Batch','s60a','A',10,15,5,10,true,'${ADMIN}',now(),now(),'o-ai-a');
    `);
    const routineUploadId = await makePublishableRoutineUpload();
    // Extra routine entry pointing at the suspended offering and its
    // suspended faculty (covers the entry-faculty and offering-faculty
    // branches); the section-course link above covers the third branch.
    await t.pg.exec(`
      insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, faculty_profile_id, course_code_raw, match_status)
        values ('re-sus','${routineUploadId}','o-sus',1,'11:00','12:30','504','b58','s58c','fp-sus','AI','matched');
    `);
    const routineRecipients = await resolveRoutineRecipients(db, routineUploadId);
    const routineIds = routineRecipients.map((r) => r.userId);
    assert.ok(routineIds.includes(FACULTY_USER), "APPROVED faculty is still notified");
    assert.ok(!routineIds.includes("fac-sus"), "suspended host faculty must not be notified");
    assert.ok(!routineIds.includes("fac-mod-sus"), "suspended module faculty must not be notified");

    // Result publish: the enrolled student's offering links the
    // APPROVED faculty (via the offering) and the suspended module
    // faculty (via the section-course link). NOTE: the seeded offering
    // carries no semester_id, so the record must not either — the
    // resolver joins on `semester_id is not distinct from`, and a
    // NULL offering semester never matches a set record semester
    // (pre-existing matching quirk, P-2 territory, not changed here).
    await t.pg.exec(`
      insert into result_uploads(id, uploaded_by, original_filename, storage_key, academic_session_id, semester_id, status)
        values ('ru-res','${ADMIN}','r.pdf','result-uploads/ru-res/r.pdf','as1','sem1','extracted');
      insert into result_records(id, result_upload_id, student_user_id, student_id_raw, course_id, academic_session_id, semester_id, match_status, is_published)
        values ('rr-1','ru-res','stu-a','232-115-001','c-ai','as1',null,'matched',true);
    `);
    const resultRecipients = await resolveResultRecipients(db, "ru-res");
    const resultIds = resultRecipients.map((r) => r.userId);
    assert.ok(resultIds.includes(FACULTY_USER), "APPROVED faculty is still notified");
    assert.ok(resultIds.includes("stu-a"), "the student is still notified");
    assert.ok(!resultIds.includes("fac-mod-sus"), "suspended module faculty must not be notified");
    await t.pg.close();
  });
});

describe("notifications: marks submission + decisions", () => {
  beforeEach(seed);

  it("submit notifies the admin; approve/return/reopen notify the faculty member", async () => {
    const moduleDb = createTestPgDb(t.pg);
    const { deps } = makeMarksDeps(createHostMarksNotifier(moduleDb));
    const faculty = { userId: FACULTY_USER, role: "FACULTY" };
    const admin = { userId: ADMIN, role: "ADMIN" };

    const submitted = await submitSheet(deps, faculty, "sc-1");
    const sheetId = submitted.sheet.id;
    assert.equal(submitted.sheet.status, "SUBMITTED_TO_ADMIN");
    // The single platform admin is notified; a former admin (plain
    // user now) is not; faculty is not.
    assert.equal(await countNotifications(ADMIN, "marks_submitted"), 1);
    assert.equal(await countNotifications(ADMIN2, "marks_submitted"), 0);
    assert.equal(await countNotifications(FACULTY_USER, "marks_submitted"), 0);
    assert.equal(await countOutbox("marks_submitted", "admin@e2e-test.example"), 1);
    assert.equal(await countOutbox("marks_submitted", "admin2@e2e-test.example"), 0);

    // Approve: the faculty member is notified (in-app + email).
    const approved = await adminApproveSheet(deps, admin, sheetId);
    assert.equal(approved.status, "APPROVED");
    assert.equal(await sheetStatus(sheetId), "APPROVED");
    assert.equal(await countNotifications(FACULTY_USER, "marks_approved"), 1);
    assert.equal(await countOutbox("marks_approved", "fac@e2e-test.example"), 1);
    // A second approve is a conflict, not a second notification.
    await assert.rejects(adminApproveSheet(deps, admin, sheetId), /Only a sheet that is currently submitted/);
    assert.equal(await countNotifications(FACULTY_USER, "marks_approved"), 1);

    // Reopen: the faculty member is notified again, under its own type.
    const reopened = await adminReopenSheet(deps, admin, sheetId, "Totals look off, please recheck");
    assert.equal(reopened.status, "RETURNED_FOR_CORRECTION");
    assert.equal(await countNotifications(FACULTY_USER, "marks_reopened"), 1);
    assert.equal(await countOutbox("marks_reopened", "fac@e2e-test.example"), 1);
    // The reason travels in the email detail (and the audit row), not
    // in the short in-app body.
    const reopenedMail = await t.sql.query<{ template_data: unknown }>(
      `select template_data from email_outbox where purpose = 'marks_reopened'`,
    );
    assert.match(JSON.stringify(reopenedMail[0]?.template_data ?? ""), /Totals look off/);

    // Resubmit after the reopen: the sheet is submitted again, and
    // because the submit bumped the sheet version, the resubmission
    // is a distinct notification event — the admins ARE notified a
    // second time (in-app + email) that the corrected sheet is back.
    const resubmitted = await submitSheet(deps, faculty, "sc-1");
    assert.equal(resubmitted.sheet.status, "SUBMITTED_TO_ADMIN");
    assert.equal(await countNotifications(ADMIN, "marks_submitted"), 2);
    assert.equal(await countOutbox("marks_submitted", "admin@e2e-test.example"), 2);

    // Return for correction: the faculty member is notified.
    const returned = await adminReturnForCorrection(deps, admin, sheetId, "Assignment marks look wrong");
    assert.equal(returned.status, "RETURNED_FOR_CORRECTION");
    assert.equal(await countNotifications(FACULTY_USER, "marks_returned"), 1);
    assert.equal(await countOutbox("marks_returned", "fac@e2e-test.example"), 1);
    await t.pg.close();
  });

  it("a throwing marks notifier does not roll back the submit", async () => {
    const { deps } = makeMarksDeps(async () => {
      throw new Error("notification service down");
    });
    const submitted = await submitSheet(deps, { userId: FACULTY_USER, role: "FACULTY" }, "sc-1");
    assert.equal(submitted.sheet.status, "SUBMITTED_TO_ADMIN");
    assert.equal(await sheetStatus(submitted.sheet.id), "SUBMITTED_TO_ADMIN");
    const failed = await t.sql.query<{ n: number }>(
      `select count(*)::int as n from audit_logs where action = 'MARKS_NOTIFICATION_FAILED' and target_id = $1`,
      [submitted.sheet.id],
    );
    assert.equal(Number(failed[0]?.n), 1);
    assert.equal(await countNotifications(ADMIN, "marks_submitted"), 0);
    await t.pg.close();
  });

  it("approve of a draft sheet fails and notifies nobody", async () => {
    const moduleDb = createTestPgDb(t.pg);
    const { deps } = makeMarksDeps(createHostMarksNotifier(moduleDb));
    // A draft sheet exists only after getFacultySheet/ensureSheet; force
    // one directly so approve has a sheet to reject.
    await t.pg.exec(
      `insert into fac_marks_sheets(id, section_course_id, status, version, created_at, updated_at)
         values ('ms-draft','sc-1','DRAFT',1,now(),now())`,
    );
    await assert.rejects(
      adminApproveSheet(deps, { userId: ADMIN, role: "ADMIN" }, "ms-draft"),
      /not found|Only a sheet that is currently submitted/i,
    );
    assert.equal(await countNotifications(FACULTY_USER), 0);
    await t.pg.close();
  });
});

describe("notifications: inbox, rendering, failure visibility + retry", () => {
  beforeEach(seed);

  it("lists newest first with unread counts; mark one/all read is per-user", async () => {
    const uploadId = await makePublishableRoutineUpload();
    await publishRoutineImpl(ADMIN, uploadId, { db, tx });
    const inbox = await listNotifications(db, "stu-a");
    assert.equal(inbox.unreadCount, 1);
    const id = inbox.notifications[0].id;
    // Another user cannot mark my notification read.
    assert.equal((await markNotificationRead(db, "stu-b", id)).updated, false);
    assert.equal((await listNotifications(db, "stu-a")).unreadCount, 1);
    assert.equal((await markNotificationRead(db, "stu-a", id)).updated, true);
    assert.equal((await listNotifications(db, "stu-a")).unreadCount, 0);
    // A second publish of a different upload adds a second row; mark-all clears both.
    const uploadId2 = await makePublishableRoutineUpload();
    await publishRoutineImpl(ADMIN, uploadId2, { db, tx });
    assert.equal((await listNotifications(db, "stu-a")).unreadCount, 1);
    assert.equal((await markAllNotificationsRead(db, "stu-a")).updated, 1);
    assert.equal((await listNotifications(db, "stu-a")).unreadCount, 0);
    await t.pg.close();
  });

  it("all seven notification email templates render without secrets", async () => {
    const purposes = [
      "routine_published",
      "result_published",
      "marks_submitted",
      "marks_approved",
      "marks_returned",
      "marks_reopened",
      "events_news_published",
    ] as const;
    for (const purpose of purposes) {
      const { id } = await enqueueOutboxEmail(db, {
        recipient: "a@e2e-test.example",
        subject: `Test ${purpose}`,
        purpose,
        templateData: {
          name: "Student A",
          title: `Title for ${purpose}`,
          body: `Body for ${purpose}`,
          detail: "Detail line",
          entityId: `entity-${purpose}`,
        },
      });
      const rows = await t.sql.query<Record<string, unknown>>(
        `select * from email_outbox where id = $1`,
        [id],
      );
      const rendered = renderOutboxEmail(parseOutboxRow(rows[0]), { baseUrl: "https://example.invalid" });
      assert.match(rendered.text, new RegExp(`Title for ${purpose}`));
      assert.match(rendered.text, new RegExp(`Body for ${purpose}`));
      assert.doesNotMatch(rendered.text, /otp|password|token/i);
    }
    // The outbox still refuses secret-looking template data.
    await assert.rejects(
      enqueueOutboxEmail(db, {
        recipient: "a@e2e-test.example",
        subject: "x",
        purpose: "routine_published",
        templateData: { otpCode: "123456" },
      }),
      /must never hold secrets/,
    );
    await t.pg.close();
  });

  it("check-before-enqueue refuses a second email for the same event", async () => {
    const first = await enqueueNotificationEmailIfAbsent(db, {
      recipient: "a@e2e-test.example",
      subject: "New class routine published",
      purpose: "routine_published",
      templateData: { name: "A", title: "T", body: "B", detail: "D", entityId: "ru-1" },
    });
    assert.equal(first.created, true);
    const second = await enqueueNotificationEmailIfAbsent(db, {
      recipient: "a@e2e-test.example",
      subject: "New class routine published",
      purpose: "routine_published",
      templateData: { name: "A", title: "T", body: "B", detail: "D", entityId: "ru-1" },
    });
    assert.equal(second.created, false);
    assert.equal(second.id, first.id);
    // A different recipient is a different email, not a duplicate.
    const other = await enqueueNotificationEmailIfAbsent(db, {
      recipient: "b@e2e-test.example",
      subject: "New class routine published",
      purpose: "routine_published",
      templateData: { name: "B", title: "T", body: "B", detail: "D", entityId: "ru-1" },
    });
    assert.equal(other.created, true);
    assert.equal(await countOutbox("routine_published"), 2);
    await t.pg.close();
  });

  it("a failed delivery is visible in the Admin overview and retryable", async () => {
    // One routine notification email, failed terminally by the worker path.
    const { id } = await enqueueOutboxEmail(db, {
      recipient: "a@e2e-test.example",
      subject: "New class routine published",
      purpose: "routine_published",
      templateData: { name: "A", title: "T", body: "B", detail: "D", entityId: "ru-9" },
    });
    const claimed = await claimDueEmails(db, { batchSize: 10 });
    assert.equal(claimed.length, 1);
    await markOutboxFailed(db, claimed[0], "Brevo rejected the recipient", { retry: false });
    const failedRow = await t.sql.query<{ status: string }>(
      `select status from email_outbox where id = $1`,
      [id],
    );
    assert.equal(failedRow[0]?.status, "failed");

    // Visible: the Admin Control Center failed list carries it.
    const overview = await getOverviewImpl(ADMIN, { db });
    assert.ok(
      overview.failedNotifications.some((n) => n.id === id && n.recipient === "a@e2e-test.example"),
      "failed notification must appear in failedNotifications",
    );
    assert.ok(overview.jobStatus.outboxFailed >= 1);

    // Retryable: an admin re-queues it; a non-admin cannot; a
    // non-failed row cannot be retried.
    await assert.rejects(retryFailedNotificationImpl("stu-a", id, { db }), /Forbidden/);
    const retried = await retryFailedNotificationImpl(ADMIN, id, { db });
    assert.equal(retried.status, "queued");
    const row = await t.sql.query<{ status: string; attempts: number }>(
      `select status, attempts from email_outbox where id = $1`,
      [id],
    );
    assert.equal(row[0]?.status, "queued");
    assert.equal(Number(row[0]?.attempts), 0);
    await assert.rejects(retryFailedNotificationImpl(ADMIN, id, { db }), /INVALID_STATUS/);
    await assert.rejects(retryFailedNotificationImpl(ADMIN, "missing-id", { db }), /NOT_FOUND/);
    // The retry itself is audited.
    const audit = await t.sql.query<{ n: number }>(
      `select count(*)::int as n from audit_logs where action = 'notification.retried' and target_id = $1`,
      [id],
    );
    assert.equal(Number(audit[0]?.n), 1);
    await t.pg.close();
  });
});
