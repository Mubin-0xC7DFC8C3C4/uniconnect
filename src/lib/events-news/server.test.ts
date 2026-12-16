/**
 * Events & news tests (migration 0033).
 *
 * Proves, on a fresh PGLite DB with synthetic data only, that:
 * - drafts are never visible to public/student readers (list or single);
 * - publishing makes an item visible, archiving hides it again, and
 *   unpublishing (back to draft) hides it;
 * - the state machine refuses same-state and illegal moves;
 * - validation rejects empty titles, over-long fields, bad kinds and
 *   an end date before the start date;
 * - non-admins cannot create, update, publish, delete, or list the
 *   Admin view (requireAdmin throws before any write);
 * - the public shape exposes no `created_by` / admin fields;
 * - admin mutations write an `audit_logs` row.
 * The real application is never referenced.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import type { DbPort } from "../registration/register.server.ts";
import {
  createImpl,
  deleteImpl,
  getPublishedImpl,
  listAdminImpl,
  listPublishedImpl,
  setStatusImpl,
  updateImpl,
  type EventNewsInput,
} from "./server.ts";

const ADMIN = "admin-1";
const STUDENT = "stu-a";

let t: TestPglite;
let db: DbPort;

beforeEach(async () => {
  t = await createTestPglite();
  db = { query: async (text, params = []) => t.sql.query(text, params) };
  await t.pg.exec(`
    insert into "user"(id, name, email, "emailVerified") values
      ('${ADMIN}','Admin One','admin@e2e-test.example', true),
      ('${STUDENT}','Student A','a@e2e-test.example', true);
    insert into admin_roles(user_id, role, university) values
      ('${ADMIN}','platform_admin', null);
  `);
});

const noticeInput: EventNewsInput = {
  kind: "notice",
  title: "Midterm routine published",
  body: "The midterm routine is now available on the Routine page.",
  category: "Academic",
};

const eventInput: EventNewsInput = {
  kind: "event",
  title: "Programming contest",
  body: "Annual inter-batch programming contest.",
  category: "Contest",
  venue: "CSE Lab 3",
  startsAt: "2026-12-20T09:00:00.000Z",
  endsAt: "2026-12-20T13:00:00.000Z",
};

describe("events & news (0033)", () => {
  it("a draft is invisible to public readers until published", async () => {
    const { item } = await createImpl(ADMIN, noticeInput, { db });
    assert.equal(item.status, "draft");
    assert.equal(item.publishedAt, null);

    const listed = await listPublishedImpl("notice", { db });
    assert.deepEqual(listed.items, []);
    await assert.rejects(() => getPublishedImpl(item.id, { db }), /NOT_FOUND/);

    const published = await setStatusImpl(ADMIN, item.id, "published", { db });
    assert.equal(published.item.status, "published");
    assert.ok(published.item.publishedAt);

    const visible = await listPublishedImpl("notice", { db });
    assert.equal(visible.items.length, 1);
    assert.equal(visible.items[0].id, item.id);
    assert.equal(visible.items[0].title, noticeInput.title);
    // Public shape exposes no admin fields.
    assert.equal("createdBy" in visible.items[0], false);
    assert.equal("status" in visible.items[0], false);

    const single = await getPublishedImpl(item.id, { db });
    assert.equal(single.title, noticeInput.title);
  });

  it("archiving and unpublishing hide the item again", async () => {
    const { item } = await createImpl(ADMIN, eventInput, { db });
    await setStatusImpl(ADMIN, item.id, "published", { db });
    assert.equal((await listPublishedImpl("event", { db })).items.length, 1);

    await setStatusImpl(ADMIN, item.id, "archived", { db });
    assert.deepEqual((await listPublishedImpl("event", { db })).items, []);
    await assert.rejects(() => getPublishedImpl(item.id, { db }), /NOT_FOUND/);

    await setStatusImpl(ADMIN, item.id, "draft", { db });
    assert.deepEqual((await listPublishedImpl("event", { db })).items, []);

    await setStatusImpl(ADMIN, item.id, "published", { db });
    assert.equal((await listPublishedImpl("event", { db })).items.length, 1);
  });

  it("refuses same-state and illegal status moves", async () => {
    const { item } = await createImpl(ADMIN, noticeInput, { db });
    await assert.rejects(() => setStatusImpl(ADMIN, item.id, "draft", { db }), /already draft/);
    await assert.rejects(() => setStatusImpl(ADMIN, "missing-id", "published", { db }), /NOT_FOUND/);
    await assert.rejects(
      () => setStatusImpl(ADMIN, item.id, "deleted" as never, { db }),
      /INVALID_INPUT/,
    );
  });

  it("validates input on create and update", async () => {
    await assert.rejects(() => createImpl(ADMIN, { ...noticeInput, title: "  " }, { db }), /title is required/);
    await assert.rejects(
      () => createImpl(ADMIN, { ...noticeInput, title: "x".repeat(201) }, { db }),
      /at most 200/,
    );
    await assert.rejects(
      () => createImpl(ADMIN, { ...noticeInput, body: "x".repeat(20001) }, { db }),
      /at most 20000/,
    );
    await assert.rejects(
      () => createImpl(ADMIN, { ...noticeInput, kind: "announcement" as never }, { db }),
      /kind must be/,
    );
    await assert.rejects(
      () =>
        createImpl(
          ADMIN,
          { ...eventInput, startsAt: "2026-12-20T13:00:00.000Z", endsAt: "2026-12-20T09:00:00.000Z" },
          { db },
        ),
      /endsAt must not be before startsAt/,
    );
    await assert.rejects(
      () => createImpl(ADMIN, { ...eventInput, startsAt: "not-a-date" }, { db }),
      /not a valid date/,
    );

    const { item } = await createImpl(ADMIN, noticeInput, { db });
    await assert.rejects(
      () => updateImpl(ADMIN, item.id, { ...noticeInput, title: "" }, { db }),
      /title is required/,
    );
    const updated = await updateImpl(ADMIN, item.id, { ...noticeInput, title: "Updated title" }, { db });
    assert.equal(updated.item.title, "Updated title");
    assert.equal(updated.item.status, "draft");
  });

  it("non-admins cannot mutate or list the Admin view", async () => {
    await assert.rejects(() => createImpl(STUDENT, noticeInput, { db }), /AdminForbidden|FORBIDDEN|admin/i);
    await assert.rejects(() => listAdminImpl(STUDENT, { db }), /AdminForbidden|FORBIDDEN|admin/i);
    const { item } = await createImpl(ADMIN, noticeInput, { db });
    await assert.rejects(() => updateImpl(STUDENT, item.id, noticeInput, { db }), /AdminForbidden|FORBIDDEN|admin/i);
    await assert.rejects(() => setStatusImpl(STUDENT, item.id, "published", { db }), /AdminForbidden|FORBIDDEN|admin/i);
    await assert.rejects(() => deleteImpl(STUDENT, item.id, { db }), /AdminForbidden|FORBIDDEN|admin/i);
    // Nothing was written by the refused calls.
    assert.equal((await listAdminImpl(ADMIN, { db })).items.length, 1);
  });

  it("public list filters by kind and orders events by start date", async () => {
    const a = await createImpl(ADMIN, { ...eventInput, title: "Later event", startsAt: "2026-12-21T09:00:00.000Z", endsAt: "2026-12-21T13:00:00.000Z" }, { db });
    const b = await createImpl(ADMIN, { ...eventInput, title: "Earlier event", startsAt: "2026-12-19T09:00:00.000Z", endsAt: "2026-12-19T13:00:00.000Z" }, { db });
    const n = await createImpl(ADMIN, noticeInput, { db });
    for (const row of [a, b, n]) await setStatusImpl(ADMIN, row.item.id, "published", { db });

    const events = await listPublishedImpl("event", { db });
    assert.deepEqual(events.items.map((i) => i.title), ["Later event", "Earlier event"]);
    const notices = await listPublishedImpl("notice", { db });
    assert.deepEqual(notices.items.map((i) => i.title), ["Midterm routine published"]);
  });

  it("delete removes the row and writes an audit row; mutations are audited", async () => {
    const { item } = await createImpl(ADMIN, noticeInput, { db });
    await setStatusImpl(ADMIN, item.id, "published", { db });
    await deleteImpl(ADMIN, item.id, { db });
    assert.deepEqual((await listPublishedImpl("notice", { db })).items, []);
    assert.deepEqual((await listAdminImpl(ADMIN, { db })).items, []);

    const audit = await t.sql.query<{ action: string }>(
      `select action from audit_logs where target_type = 'events_news' and target_id = $1 order by created_at`,
      [item.id],
    );
    assert.deepEqual(
      audit.map((r) => String(r.action)),
      ["EVENT_NEWS_CREATED", "EVENT_NEWS_PUBLISHED", "EVENT_NEWS_DELETED"],
    );
  });

  it("admin list shows drafts with status", async () => {
    const { item } = await createImpl(ADMIN, noticeInput, { db });
    const rows = await listAdminImpl(ADMIN, { db });
    assert.equal(rows.items.length, 1);
    assert.equal(rows.items[0].id, item.id);
    assert.equal(rows.items[0].status, "draft");
    assert.equal(rows.items[0].createdBy, ADMIN);
    const onlyEvents = await listAdminImpl(ADMIN, { db }, "event");
    assert.deepEqual(onlyEvents.items, []);
  });
});

describe("events & news publish notifications (0046)", () => {
  async function seedStudents() {
    await t.pg.exec(`
      insert into "user"(id, name, email, "emailVerified") values
        ('stu-b','Student B','b@e2e-test.example', true),
        ('stu-c','Student C','c@e2e-test.example', true);
      insert into student_profiles(user_id, full_name, phone, personal_email, university, department, batch, student_id, status)
        values ('${STUDENT}','Student A','01000000001','a@e2e-test.example','Metropolitan University','CSE','60','232-115-001','active'),
               ('stu-b','Student B','01000000002','b@e2e-test.example','Metropolitan University','CSE','60','232-115-002','suspended'),
               ('stu-c','Student C','01000000003','c@e2e-test.example','Metropolitan University','CSE','60','232-115-003','pending_review');
    `);
  }

  async function notificationRows() {
    return t.sql.query<{ user_id: string; type: string }>(
      `select user_id, type from notifications order by created_at`,
    );
  }

  async function outboxRows() {
    return t.sql.query<{ recipient: string; purpose: string }>(
      `select recipient, purpose from email_outbox order by created_at`,
    );
  }

  it("publish notifies exactly the active students, in-app + email", async () => {
    await seedStudents();
    const { item } = await createImpl(ADMIN, noticeInput, { db });
    await setStatusImpl(ADMIN, item.id, "published", { db });

    const notes = await notificationRows();
    assert.deepEqual(
      notes.map((r) => [r.user_id, r.type]),
      [[STUDENT, "events_news_published"]],
    );
    const note = await t.sql.query<{ title: string; body: string; entity_type: string }>(
      `select title, body, entity_type from notifications`,
    );
    assert.equal(note[0].title, `New notice: ${noticeInput.title}`);
    assert.equal(note[0].body, noticeInput.body);
    assert.equal(note[0].entity_type, "events_news");

    const outbox = await outboxRows();
    assert.deepEqual(
      outbox.map((r) => [r.recipient, r.purpose]),
      [["a@e2e-test.example", "events_news_published"]],
    );
  });

  it("no notification on draft-create, update, archive or unpublish", async () => {
    await seedStudents();
    const { item } = await createImpl(ADMIN, noticeInput, { db });
    await updateImpl(ADMIN, item.id, { ...noticeInput, title: "Edited title" }, { db });
    assert.deepEqual(await notificationRows(), []);
    assert.deepEqual(await outboxRows(), []);

    await setStatusImpl(ADMIN, item.id, "archived", { db });
    assert.deepEqual(await notificationRows(), []);
    assert.deepEqual(await outboxRows(), []);

    await setStatusImpl(ADMIN, item.id, "draft", { db });
    assert.deepEqual(await notificationRows(), []);
    assert.deepEqual(await outboxRows(), []);
  });

  it("re-publish after unpublish notifies again (distinct publication event)", async () => {
    await seedStudents();
    const { item } = await createImpl(ADMIN, noticeInput, { db });
    await setStatusImpl(ADMIN, item.id, "published", { db });
    await setStatusImpl(ADMIN, item.id, "archived", { db });
    await setStatusImpl(ADMIN, item.id, "published", { db });

    const notes = await notificationRows();
    assert.equal(notes.length, 2);
    assert.ok(notes.every((r) => r.user_id === STUDENT && r.type === "events_news_published"));
    const entityIds = await t.sql.query<{ entity_id: string }>(
      `select entity_id from notifications order by created_at`,
    );
    assert.notEqual(entityIds[0].entity_id, entityIds[1].entity_id);
    assert.equal((await outboxRows()).length, 2);
  });

  it("a throwing notifier never rolls back the publish", async () => {
    await seedStudents();
    const { item } = await createImpl(ADMIN, noticeInput, { db });
    const published = await setStatusImpl(ADMIN, item.id, "published", {
      db,
      notifyPublished: async () => {
        throw new Error("BOOM: notifier down");
      },
    });
    assert.equal(published.item.status, "published");
    assert.deepEqual(await notificationRows(), []);
    const audit = await t.sql.query<{ action: string }>(
      `select action from audit_logs where target_type = 'events_news' and target_id = $1 and action = 'notification.failed'`,
      [item.id],
    );
    assert.equal(audit.length, 1);
  });

  it("delete notifies nobody (and does not retract the publish notice)", async () => {
    await seedStudents();
    const { item } = await createImpl(ADMIN, noticeInput, { db });
    await setStatusImpl(ADMIN, item.id, "published", { db });
    await deleteImpl(ADMIN, item.id, { db });
    assert.equal((await notificationRows()).length, 1);
  });
});

describe("homepage notices feed includes routine publications", () => {
  async function seedRoutinePublication(publishedAt: string, versionNo = 1) {
    await t.pg.exec(`
      insert into academic_sessions(id, name, term, year, status)
        values ('sess-feed','Autumn 2026','Autumn',2026,'active')
        on conflict (id) do nothing;
      insert into routine_uploads(id, uploaded_by, original_filename, storage_key, academic_session_id, status, published_at)
        values ('ru-feed-${versionNo}','${ADMIN}','routine.pdf','k${versionNo}','sess-feed','published','${publishedAt}');
      insert into routine_versions(id, academic_session_id, routine_upload_id, version_no, published_by, published_at, is_current)
        values ('rv-feed-${versionNo}','sess-feed','ru-feed-${versionNo}',${versionNo},'${ADMIN}','${publishedAt}',true);
      insert into routine_entries(id, routine_upload_id, day_of_week, start_time, end_time, match_status)
        values ('re-feed-${versionNo}a','ru-feed-${versionNo}',0,'09:00','10:00','matched'),
               ('re-feed-${versionNo}b','ru-feed-${versionNo}',1,'09:00','10:00','matched'),
               ('re-feed-${versionNo}c','ru-feed-${versionNo}',2,'09:00','10:00','removed');
    `);
  }

  it("notice feed unions routine publications, newest first (published_at DESC)", async () => {
    await t.pg.exec(`
      insert into events_news(id, kind, title, body, status, published_at, created_at) values
        ('n-old','notice','Older notice','Body.','published','2026-12-01T09:00:00Z','2026-12-01T09:00:00Z'),
        ('n-new','notice','Newer notice','Body.','published','2026-12-10T09:00:00Z','2026-12-10T09:00:00Z'),
        ('n-draft','notice','Draft notice','Body.','draft',null,'2026-12-12T09:00:00Z');
    `);
    await seedRoutinePublication("2026-12-05T09:00:00Z");

    const feed = await listPublishedImpl("notice", { db });
    assert.deepEqual(
      feed.items.map((i) => [i.kind, i.title]),
      [
        ["notice", "Newer notice"],
        ["routine", "New class routine published"],
        ["notice", "Older notice"],
      ],
    );
    const routine = feed.items[1];
    assert.equal(routine.id, "routine:rv-feed-1");
    assert.equal(routine.category, "Routine");
    // Removed entries are not counted; wording mirrors the notification.
    assert.equal(
      routine.body,
      "A new class routine (version 1) for Autumn 2026 is now available — 2 classes.",
    );
    assert.equal(routine.publishedAt, "2026-12-05T09:00:00.000Z");
  });

  it("kind 'routine' returns only routine publications; events stay separate", async () => {
    await seedRoutinePublication("2026-12-05T09:00:00Z");
    const only = await listPublishedImpl("routine", { db });
    assert.deepEqual(only.items.map((i) => i.kind), ["routine"]);
    assert.deepEqual((await listPublishedImpl("event", { db })).items, []);
    // Single-record read resolves the routine feed id too.
    const single = await getPublishedImpl("routine:rv-feed-1", { db });
    assert.equal(single.kind, "routine");
    await assert.rejects(() => getPublishedImpl("routine:missing", { db }), /NOT_FOUND/);
  });

  it("a routine published after the latest notice leads the feed (no stale snapshot)", async () => {
    await t.pg.exec(`
      insert into events_news(id, kind, title, body, status, published_at, created_at) values
        ('n-1','notice','Existing notice','Body.','published','2026-12-01T09:00:00Z','2026-12-01T09:00:00Z');
    `);
    assert.deepEqual(
      (await listPublishedImpl("notice", { db })).items.map((i) => i.title),
      ["Existing notice"],
    );
    await seedRoutinePublication("2026-12-15T09:00:00Z");
    const feed = await listPublishedImpl("notice", { db }, 4);
    assert.equal(feed.items[0].kind, "routine");
    assert.equal(feed.items.length, 2);
  });
});
