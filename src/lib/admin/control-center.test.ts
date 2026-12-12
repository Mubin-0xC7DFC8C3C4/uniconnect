/**
 * Admin Control Center server tests (Phase 2 Stage B).
 *
 * Fresh PGLite per file, synthetic data only. The real application
 * c25b3803 is never referenced.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import type { DbPort } from "../registration/register.server.ts";
import {
  AcademicSessionConflictError,
  deleteAcademicImpl,
  getOverviewImpl,
  getPoliciesImpl,
  getStudentDetailImpl,
  listAcademicImpl,
  listActivityImpl,
  listApprovalsImpl,
  listStudentsImpl,
  saveAcademicImpl,
  setPolicyImpl,
  setStudentStatusImpl,
} from "./control-center.server.ts";

let t: TestPglite;
let db: DbPort;
const ADMIN = "admin-1";
const STUDENT = "student-1";
const STUDENT2 = "student-2";

async function seed() {
  t = await createTestPglite();
  db = { query: async (text, params = []) => t.sql.query(text, params) };
  await t.pg.exec(`
    insert into "user"(id, name, email, "emailVerified") values
      ('${ADMIN}','Admin One','admin@e2e-test.example', true),
      ('${STUDENT}','Test One','one@e2e-test.example', true),
      ('${STUDENT2}','Test Two','two@e2e-test.example', true),
      ('fac-1','Faculty One','fac@e2e-test.example', true);
    insert into admin_roles(user_id, role, university) values ('${ADMIN}','platform_admin', null);
    insert into student_profiles(user_id, full_name, phone, personal_email, university, department, batch, student_id, status)
      values ('${STUDENT}','Test One','01000000001','one@e2e-test.example','Metropolitan University','CSE','60','232-115-001','active'),
             ('${STUDENT2}','Test Two','01000000002','two@e2e-test.example','Metropolitan University','CSE','60','232-115-002','pending_review');
    insert into verification_requests(id, user_id, status) values ('vr-1','${STUDENT2}','pending_review');
    insert into departments(id, name, code) values ('d1','Computer Science & Engineering','CSE');
    insert into programs(id, department_id, name, code) values ('p1','d1','BSc CSE','BSC-CSE');
    insert into batches(id, program_id, batch_no, name) values ('b60','p1',60,'60th');
    insert into sections(id, batch_id, name) values ('s60a','b60','A');
    insert into academic_sessions(id, name, term, year, status) values ('as1','Autumn 2026','Autumn',2026,'active');
    insert into courses(id, code, title, short_form, credit) values ('c1','CSE-134','Data Structure Lab','DSP',1.5);
    insert into faculty_profiles(id, user_id, short_form, approval_status) values ('fp1','fac-1','SAS','PENDING');
    insert into audit_logs(actor_user_id, action, target_user_id, target_type, target_id, created_at)
      values ('${ADMIN}','APPLICATION_APPROVED','${STUDENT2}','verification_request','vr-1', now());
    insert into email_outbox(id, recipient, subject, purpose, template, status, last_error)
      values ('eo-1','x@e2e-test.example','Test','rejection','rejection','failed','provider refused');
  `);
}

describe("control center overview", () => {
  beforeEach(seed);

  it("returns real counts from the DB, never invented figures", async () => {
    const o = await getOverviewImpl(ADMIN, { db });
    assert.equal(o.counts.studentsTotal, 2);
    assert.equal(o.counts.studentsActive, 1);
    assert.equal(o.counts.studentsPending, 1);
    assert.equal(o.counts.facultyPending, 1);
    assert.equal(o.counts.departments, 1);
    assert.equal(o.counts.batches, 1);
    assert.equal(o.counts.sections, 1);
    assert.equal(o.counts.courses, 1);
    assert.equal(o.counts.academicSessions, 1);
    assert.equal(o.counts.pendingApprovals, 2); // 1 registration + 1 faculty
    assert.equal(o.failedNotifications.length, 1);
    assert.equal(o.failedNotifications[0].recipient, "x@e2e-test.example");
    assert.equal(o.recentActivity.length, 1);
    assert.equal(o.recentActivity[0].action, "APPLICATION_APPROVED");
    // Part 4: the overview shows the actor/target names, never raw UUIDs.
    assert.equal(o.recentActivity[0].actorName, "Admin One");
    assert.equal(o.recentActivity[0].targetName, "Test Two");
    assert.equal(o.policiesMissing.length, 0);
    assert.ok(!o.warnings.some((w) => w.includes("CGPA finalisation is blocked")));
    assert.ok(o.warnings.some((w) => w.includes("No routine is currently published")));
    await t.pg.close();
  });

  it("refuses a non-admin with 403", async () => {
    await assert.rejects(getOverviewImpl(STUDENT, { db }), /Forbidden/);
    await t.pg.close();
  });
});

describe("student management", () => {
  beforeEach(seed);

  it("searches by name/ID/email and filters by status", async () => {
    const all = await listStudentsImpl(ADMIN, {}, { db });
    assert.equal(all.total, 2);
    const byId = await listStudentsImpl(ADMIN, { q: "232-115-002" }, { db });
    assert.equal(byId.total, 1);
    assert.equal(byId.items[0].name, "Test Two");
    const active = await listStudentsImpl(ADMIN, { status: "active" }, { db });
    assert.equal(active.total, 1);
    const dept = await listStudentsImpl(ADMIN, { department: "CSE", batch: "60" }, { db });
    assert.equal(dept.total, 2);
    await t.pg.close();
  });

  it("suspends an active student and reactivates a suspended one", async () => {
    const suspended = await setStudentStatusImpl(
      ADMIN,
      { userId: STUDENT, action: "suspend", reason: "test suspension" },
      { db },
    );
    assert.equal(suspended.status, "suspended");
    const detail = await getStudentDetailImpl(ADMIN, STUDENT, { db });
    assert.equal(detail.status, "suspended");
    assert.equal(detail.activity[0].action, "student.suspended");
    const reactivated = await setStudentStatusImpl(
      ADMIN,
      { userId: STUDENT, action: "reactivate", reason: "appeal upheld" },
      { db },
    );
    assert.equal(reactivated.status, "active");
    await assert.rejects(
      setStudentStatusImpl(ADMIN, { userId: STUDENT2, action: "reactivate" }, { db }),
      /STUDENT_NOT_SUSPENDED/,
    );
    await t.pg.close();
  });

  it("student detail shows requests, enrollments and published-result count", async () => {
    const detail = await getStudentDetailImpl(ADMIN, STUDENT2, { db });
    assert.equal(detail.requests.length, 1);
    assert.equal(detail.requests[0].status, "pending_review");
    assert.equal(detail.publishedResultCount, 0);
    await t.pg.close();
  });
});

describe("academic management + policies", () => {
  beforeEach(seed);

  it("creates, updates and lists departments; refuses to delete a session", async () => {
    const created = await saveAcademicImpl(
      ADMIN,
      { kind: "department", fields: { name: "EEE", code: "EEE" } },
      { db },
    );
    assert.ok(created.id);
    const list = await listAcademicImpl(ADMIN, { kind: "department" }, { db });
    assert.equal(list.total, 2);
    await saveAcademicImpl(
      ADMIN,
      { kind: "department", id: created.id, fields: { name: "Electrical & Electronic Engineering" } },
      { db },
    );
    const after = await listAcademicImpl(ADMIN, { kind: "department", q: "Electrical" }, { db });
    assert.equal(after.total, 1);
    await assert.rejects(
      deleteAcademicImpl(ADMIN, { kind: "session", id: "as1" }, { db }),
      /DELETE_REFUSED/,
    );
    const deleted = await deleteAcademicImpl(ADMIN, { kind: "department", id: created.id }, { db });
    assert.equal(deleted.id, created.id);
    await t.pg.close();
  });

  it("rejects a malformed grading scale and accepts a complete policy set", async () => {
    await assert.rejects(
      setPolicyImpl(ADMIN, { key: "grading_scale", value: { scale: [] } }, { db }),
      /INVALID_POLICY/,
    );
    await setPolicyImpl(
      ADMIN,
      {
        key: "grading_scale",
        value: {
          scale: [{ grade: "A+", point: 4 }, { grade: "F", point: 0 }],
          passing_grades: ["A+"],
          retake: "latest",
          max_point: 4,
        },
      },
      { db },
    );
    await setPolicyImpl(ADMIN, { key: "pass_mark", value: { minimum_grade: "D" } }, { db });
    await setPolicyImpl(ADMIN, { key: "retake_policy", value: { mode: "latest" } }, { db });
    const policies = await getPoliciesImpl(ADMIN, { db });
    assert.equal(policies.missing.length, 0);
    assert.equal(policies.policies.length, 3);
    await t.pg.close();
  });

  it("approval center aggregates real workflows only", async () => {
    const { items } = await listApprovalsImpl(ADMIN, { db });
    const kinds = items.map((i) => i.kind);
    assert.ok(kinds.includes("registration"));
    assert.ok(kinds.includes("faculty_approval"));
    const reg = items.find((i) => i.kind === "registration");
    assert.equal(reg?.status, "pending_review");
    assert.ok(reg?.title.includes("Test Two"));
    await t.pg.close();
  });

  it("activity log lists audit rows newest first", async () => {
    const log = await listActivityImpl(ADMIN, {}, { db });
    assert.equal(log.total, 1);
    assert.equal(log.items[0].action, "APPLICATION_APPROVED");
    // Part 4: the panel shows the actor/target names, never raw UUIDs.
    assert.equal(log.items[0].actorName, "Admin One");
    assert.equal(log.items[0].targetName, "Test Two");
    const filtered = await listActivityImpl(ADMIN, { action: "NOPE" }, { db });
    assert.equal(filtered.total, 0);
    await t.pg.close();
  });
});

describe("academic sessions: at most one active (P-1, 0030)", () => {
  beforeEach(seed);

  it("refuses a second active session with 409 ACTIVE_SESSION_EXISTS, on create and on update", async () => {
    // The seed already has one active session ('as1').
    await assert.rejects(
      saveAcademicImpl(
        ADMIN,
        { kind: "session", fields: { name: "Spring 2027", term: "Spring", year: 2027, status: "active" } },
        { db },
      ),
      (err: unknown) =>
        err instanceof AcademicSessionConflictError &&
        err.status === 409 &&
        err.code === "ACTIVE_SESSION_EXISTS",
    );
    const upcoming = await saveAcademicImpl(
      ADMIN,
      { kind: "session", fields: { name: "Spring 2027", term: "Spring", year: 2027, status: "upcoming" } },
      { db },
    );
    await assert.rejects(
      saveAcademicImpl(
        ADMIN,
        { kind: "session", id: upcoming.id, fields: { status: "active" } },
        { db },
      ),
      (err: unknown) => err instanceof AcademicSessionConflictError && err.status === 409,
    );
    await t.pg.close();
  });

  it("does NOT translate an unrelated unique violation into 409", async () => {
    // Same (term, year) as the seeded session: the (term, year)
    // unique refuses it, and that 23505 must surface raw.
    await assert.rejects(
      saveAcademicImpl(
        ADMIN,
        { kind: "session", fields: { name: "Autumn 2026 dup", term: "Autumn", year: 2026, status: "upcoming" } },
        { db },
      ),
      (err: unknown) =>
        !(err instanceof AcademicSessionConflictError) &&
        /duplicate key/.test((err as Error).message),
    );
    await t.pg.close();
  });

  it("deactivate-then-activate succeeds, with no active session between the two saves", async () => {
    await saveAcademicImpl(ADMIN, { kind: "session", id: "as1", fields: { status: "closed" } }, { db });
    // Documented P-1 behaviour (Decision 3): switching is two
    // separate saves, so between them no session is active.
    const between = await db.query(
      `select count(*)::int as count from academic_sessions where status = 'active'`,
    );
    assert.equal(between[0].count, 0);
    // D5: a session cannot be created `active` without both
    // milestones — it starts draft, and activation needs a Routine
    // and a Result published for it.
    const draft = await saveAcademicImpl(
      ADMIN,
      { kind: "session", fields: { name: "Spring 2027", term: "Spring", year: 2027, status: "draft" } },
      { db },
    );
    await assert.rejects(
      saveAcademicImpl(
        ADMIN,
        { kind: "session", id: draft.id, fields: { status: "active" } },
        { db },
      ),
      /ACTIVATION_BLOCKED/,
    );
    await t.pg.exec(
      `insert into routine_uploads(id,uploaded_by,original_filename,storage_key) values('ru-1','${ADMIN}','r.pdf','k1');
       insert into routine_versions(id,academic_session_id,routine_upload_id,version_no,is_current)
         values('rv-1','${draft.id}','ru-1',1,true);
       insert into result_uploads(id,uploaded_by,original_filename,storage_key) values('res-1','${ADMIN}','r.pdf','k2');
       insert into semesters(id,academic_session_id,name) values('sem-1','${draft.id}','3rd year 1st term');
       insert into result_publications(id,academic_session_id,semester_id,result_upload_id,is_current)
         values('rp-1','${draft.id}','sem-1','res-1',true)`,
    );
    const next = await saveAcademicImpl(
      ADMIN,
      { kind: "session", id: draft.id, fields: { status: "active" } },
      { db },
    );
    assert.equal(next.id, draft.id);
    const active = await db.query(`select id from academic_sessions where status = 'active'`);
    assert.deepEqual(active.map((r) => String(r.id)), [draft.id]);
    await t.pg.close();
  });

  it("refuses to create a session as active when no session is active and it has no publications (D5)", async () => {
    await saveAcademicImpl(ADMIN, { kind: "session", id: "as1", fields: { status: "closed" } }, { db });
    await assert.rejects(
      saveAcademicImpl(
        ADMIN,
        { kind: "session", fields: { name: "Spring 2027", term: "Spring", year: 2027, status: "active" } },
        { db },
      ),
      /ACTIVATION_BLOCKED/,
    );
    // ...but creating it as draft is fine.
    const draft = await saveAcademicImpl(
      ADMIN,
      { kind: "session", fields: { name: "Spring 2027", term: "Spring", year: 2027, status: "draft" } },
      { db },
    );
    assert.ok(draft.id);
    await t.pg.close();
  });
});

describe("approvals include approved-awaiting-activation (0020)", () => {
  beforeEach(seed);

  it("lists a pending_email_verification application but does not count it as admin work", async () => {
    // A third student whose application was approved and now awaits
    // the student's activation (link + OTP). Profile stays
    // pending_review until activation, per the restored flow.
    await t.pg.exec(
      `insert into "user" (id, name, email, "emailVerified") values
         ('student-3', 'Test Three', 'three@e2e-test.example', false);
       insert into student_profiles (user_id, full_name, phone, personal_email, student_id, status)
         values ('student-3', 'Test Three', '01000000003', 'three@e2e-test.example', '232-115-003', 'pending_review');
       insert into verification_requests (id, user_id, status) values ('vr-pev', 'student-3', 'pending_email_verification')`,
    );
    const { items } = await listApprovalsImpl(ADMIN, { db });
    const awaiting = items.find((i) => i.id === "vr-pev");
    assert.ok(awaiting, "pending_email_verification must stay visible in Approvals");
    assert.equal(awaiting.kind, "registration");
    assert.equal(awaiting.status, "pending_email_verification");
    assert.match(awaiting.detail, /awaiting student activation/);
    // ...but it is NOT admin work: pendingApprovals stays 2 (1 pending
    // registration + 1 pending faculty), not 3.
    const overview = await getOverviewImpl(ADMIN, { db });
    assert.equal(overview.counts.pendingApprovals, 2);
    await t.pg.close();
  });
});
