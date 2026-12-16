/**
 * Student profile + dashboard tests.
 *
 * Proves, on a fresh PGLite DB with synthetic data only, that:
 * - the profile read returns the caller's own registration record
 *   (name, student ID, department, batch) with section/session from
 *   the latest enrollment, never from free text;
 * - a student with no profile row gets nulls, not an invented
 *   identity, and a student with no enrollment gets `enrolled: false`;
 * - the dashboard composes the existing impls (routine, results,
 *   attendance, courses, notifications, published events/notices)
 *   into one payload — the routine entry flows through, empty
 *   sections stay empty, and drafts never appear;
 * - a suspended student is refused by the dashboard gate.
 * The real application is never referenced.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import type { DbPort } from "../registration/register.server.ts";
import { getMyProfileImpl } from "./profile.server.ts";
import { getMyDashboardImpl } from "./dashboard.server.ts";

const ADMIN = "admin-1";
const STU_A = "stu-a";
const STU_B = "stu-b";
const STU_SUSPENDED = "stu-s";
const STU_PENDING_SELECTION = "stu-p";
const NO_PROFILE = "ghost-1";

let t: TestPglite;
let db: DbPort;

async function seed(): Promise<void> {
  await t.pg.exec(`
    insert into "user"(id, name, email, "emailVerified") values
      ('${ADMIN}','Admin One','admin@e2e-test.example', true),
      ('${STU_A}','Student A','a@e2e-test.example', true),
      ('${STU_B}','Student B','b@e2e-test.example', true),
      ('${STU_SUSPENDED}','Student S','s@e2e-test.example', true),
      ('${NO_PROFILE}','Ghost','ghost@e2e-test.example', true),
      ('${STU_PENDING_SELECTION}','Student P','p@e2e-test.example', true);
    insert into student_profiles(user_id, full_name, phone, personal_email, university, department, batch, student_id, status)
      values ('${STU_A}','Student A','01000000001','a@e2e-test.example','Metropolitan University','CSE','60','232-115-001','active'),
             ('${STU_B}','Student B','01000000002','b@e2e-test.example','Metropolitan University','CSE','60','232-115-002','active'),
             ('${STU_SUSPENDED}','Student S','01000000003','s@e2e-test.example','Metropolitan University','CSE','60','232-115-003','suspended'),
             ('${STU_PENDING_SELECTION}','Student P','01000000004','p@e2e-test.example','Metropolitan University','CSE','60','232-115-004','active');
    insert into verification_requests(id, user_id, status, submitted_at, academic_selection) values
      ('req-p','${STU_PENDING_SELECTION}','approved', now() - interval '2 days',
       '{"departmentName":"CSE","batchNo":60,"sectionName":"A","pending":true}'::jsonb);
    insert into departments(id, name, code) values ('d1','Computer Science & Engineering','CSE');
    insert into programs(id, department_id, name, code) values ('p1','d1','BSc CSE','BSC-CSE');
    insert into batches(id, program_id, batch_no, name) values ('b60','p1',60,'60th');
    insert into sections(id, batch_id, name) values ('s60a','b60','A');
    insert into academic_sessions(id, name, term, year, status) values
      ('sess-autumn','Autumn 2026','Autumn',2026,'active');
    insert into courses(id, code, title, credit, type, department_id) values
      ('c-ai','CSE 421','Artificial Intelligence',3,'theory','d1');
    insert into course_offerings(id, course_id, academic_session_id, batch_id, section_id, status) values
      ('o-ai','c-ai','sess-autumn','b60','s60a','active');
    insert into enrollments(student_user_id, course_offering_id, batch_id, section_id, status)
      values ('${STU_A}','o-ai','b60','s60a','enrolled');
    insert into routine_uploads(id, uploaded_by, original_filename, storage_key, academic_session_id, status)
      values ('ru-1','${ADMIN}','routine.pdf','routine-uploads/ru-1/routine.pdf','sess-autumn','published');
    insert into routine_versions(id, academic_session_id, routine_upload_id, version_no, is_current)
      values ('rv-1','sess-autumn','ru-1',1,true);
    insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, course_code_raw, match_status)
      values ('re-1','ru-1','o-ai',0,'09:00','10:30','Room 301','b60','s60a','CSE 421','matched');
    insert into notifications(user_id, type, title, body, entity_type, entity_id, is_read) values
      ('${STU_A}','routine_published','Routine published','A new routine was published.','routine_version','rv-1', false),
      ('${STU_A}','result_published','Results published','Your results are out.','result_publication','rp-1', false);
    insert into events_news(kind, title, body, status, published_at) values
      ('notice','Midterm routine published','Details.','published', now()),
      ('notice','Draft notice','Details.','draft', null),
      ('event','Programming contest','Details.','published', now());
  `);
}

beforeEach(async () => {
  t = await createTestPglite();
  db = { query: async (text, params = []) => t.sql.query(text, params) };
});

describe("student profile", () => {
  it("returns the caller's own record with enrollment-derived section/session", async () => {
    await seed();
    const profile = await getMyProfileImpl(STU_A, { db });
    assert.equal(profile.name, "Student A");
    assert.equal(profile.email, "a@e2e-test.example");
    assert.equal(profile.studentId, "232-115-001");
    assert.equal(profile.department, "CSE");
    assert.equal(profile.batch, "60");
    assert.equal(profile.section, "A");
    assert.equal(profile.sessionName, "Autumn 2026");
    assert.equal(profile.status, "active");
    assert.equal(profile.enrolled, true);
  });

  it("a student with no enrollment gets enrolled:false and no section", async () => {
    await seed();
    const profile = await getMyProfileImpl(STU_B, { db });
    assert.equal(profile.enrolled, false);
    assert.equal(profile.section, null);
    assert.equal(profile.sessionName, null);
    assert.equal(profile.studentId, "232-115-002");
  });

  it("a user with no profile row gets nulls, never an invented identity", async () => {
    await seed();
    const profile = await getMyProfileImpl(NO_PROFILE, { db });
    assert.equal(profile.name, null);
    assert.equal(profile.studentId, null);
    assert.equal(profile.status, null);
    assert.equal(profile.enrolled, false);
  });
});

describe("student dashboard", () => {
  it("composes routine, courses, notifications and published items", async () => {
    await seed();
    const dash = await getMyDashboardImpl(STU_A, { db });
    assert.equal(dash.profile.name, "Student A");
    assert.equal(dash.routine.enrolled, true);
    assert.equal(dash.routine.entries.length, 1);
    assert.equal(dash.routine.entries[0].courseCode, "CSE 421");
    assert.equal(dash.routine.entries[0].dayOfWeek, 0);
    assert.equal(dash.courses.enrolled, true);
    assert.equal(dash.courses.courses.length, 1);
    assert.equal(dash.courses.totalCredits, 3);
    assert.equal(dash.results.semesters.length, 0);
    // No published records: no CGPA and no blocked reason (the policy
    // check only runs when records exist).
    assert.equal(dash.results.overallCgpa, null);
    assert.equal(dash.results.cgpaBlockedReason, null);
    assert.deepEqual(dash.attendance.courses, []);
    assert.equal(dash.notifications.unreadCount, 2);
    assert.equal(dash.notifications.notifications.length, 2);
    // Notice feed = published notices + routine publications (E13):
    // the seeded notice and the seeded published routine version.
    assert.equal(dash.notices.length, 2);
    assert.ok(dash.notices.some((n) => n.title === "Midterm routine published"));
    assert.ok(dash.notices.some((n) => n.kind === "routine"));
    assert.equal(dash.events.length, 1);
    assert.equal(dash.events[0].title, "Programming contest");
  });

  it("an unenrolled active student gets empty sections, not invented data", async () => {
    await seed();
    const dash = await getMyDashboardImpl(STU_B, { db });
    assert.equal(dash.routine.enrolled, false);
    assert.deepEqual(dash.routine.entries, []);
    assert.equal(dash.courses.enrolled, false);
    assert.equal(dash.notifications.unreadCount, 0);
    // Part 4: every per-student section is empty — no published
    // routine, no published results, no attendance. The university-wide
    // published notice + event still appear (real published data, not
    // per-student), while the draft notice never does.
    assert.deepEqual(dash.results.semesters, []);
    assert.deepEqual(dash.attendance.courses, []);
    assert.equal(dash.notices.length, 2);
    assert.ok(dash.notices.some((n) => n.title === "Midterm routine published"));
    assert.ok(dash.notices.some((n) => n.kind === "routine"));
    assert.equal(dash.events.length, 1);
    assert.equal(dash.events[0].title, "Programming contest");
  });

  it("auto-enrols from the sign-up selection on first dashboard load (routine appears)", async () => {
    await seed();
    const dash = await getMyDashboardImpl(STU_PENDING_SELECTION, { db });
    assert.equal(dash.profile.enrolled, true);
    assert.equal(dash.routine.enrolled, true);
    assert.equal(dash.routine.entries.length, 1);
    assert.equal(dash.courses.enrolled, true);
    const audit = await t.pg.query<{ n: number }>(
      `select count(*)::int as n from audit_logs where action = 'enrollment.auto_resolved' and target_user_id = '${STU_PENDING_SELECTION}'`,
    );
    assert.equal(audit.rows[0].n, 1);
  });

  it("a suspended student is refused", async () => {
    await seed();
    await assert.rejects(
      () => getMyDashboardImpl(STU_SUSPENDED, { db }),
      (err: unknown) =>
        err instanceof Error && (err as { code?: string }).code === "ACCOUNT_SUSPENDED",
    );
  });
});
