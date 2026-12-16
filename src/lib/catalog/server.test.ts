/**
 * Public catalogue + student courses tests.
 *
 * Proves, on a fresh PGLite DB with synthetic data only, that:
 * - an empty catalogue renders empty (no invented courses/faculty);
 * - only offerings in the ACTIVE session appear, and only with an
 *   APPROVED faculty name (a suspended assignee shows no name);
 * - the faculty directory lists APPROVED profiles from both tables
 *   and never PENDING / SUSPENDED / REJECTED ones;
 * - courses-taught resolves through offerings and through the
 *   module section-course link;
 * - the public shape carries no internal ids, emails or phones;
 * - a student sees only their own enrolled courses (with the real
 *   credit total) and an unenrolled student gets `enrolled: false`;
 * - a suspended student is refused by `requireActiveStudent`.
 * The real application is never referenced.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import type { DbPort } from "../registration/register.server.ts";
import { getMyCoursesImpl, getPublicCatalogImpl } from "./server.ts";

const FAC_APPROVED = "fac-ok";
const FAC_SUSPENDED = "fac-sus";
const FAC_MODULE = "fac-mod";
const FAC_PENDING = "fac-pen";
const STU_A = "stu-a";
const STU_B = "stu-b";
const STU_SUSPENDED = "stu-s";

let t: TestPglite;
let db: DbPort;

async function seedAcademic(): Promise<void> {
  await t.pg.exec(`
    insert into "user"(id, name, email, "emailVerified") values
      ('${FAC_APPROVED}','Dr. Approved One','ok@e2e-test.example', true),
      ('${FAC_SUSPENDED}','Dr. Suspended Two','sus@e2e-test.example', true),
      ('${FAC_MODULE}','Ms. Module Three','mod@e2e-test.example', true),
      ('${FAC_PENDING}','Mr. Pending Four','pen@e2e-test.example', true),
      ('${STU_A}','Student A','a@e2e-test.example', true),
      ('${STU_B}','Student B','b@e2e-test.example', true),
      ('${STU_SUSPENDED}','Student S','s@e2e-test.example', true);
    insert into student_profiles(user_id, full_name, phone, personal_email, university, department, batch, student_id, status)
      values ('${STU_A}','Student A','01000000001','a@e2e-test.example','Metropolitan University','CSE','60','232-115-001','active'),
             ('${STU_B}','Student B','01000000002','b@e2e-test.example','Metropolitan University','CSE','60','232-115-002','active'),
             ('${STU_SUSPENDED}','Student S','01000000003','s@e2e-test.example','Metropolitan University','CSE','60','232-115-003','suspended');
    insert into departments(id, name, code) values ('d1','Computer Science & Engineering','CSE');
    insert into programs(id, department_id, name, code) values ('p1','d1','BSc CSE','BSC-CSE');
    insert into batches(id, program_id, batch_no, name) values ('b60','p1',60,'60th');
    insert into sections(id, batch_id, name) values ('s60a','b60','A');
    insert into faculty_profiles(id, user_id, designation, department_id, approval_status)
      values ('fp-ok','${FAC_APPROVED}','Associate Professor','d1','APPROVED'),
             ('fp-sus','${FAC_SUSPENDED}','Professor','d1','SUSPENDED');
    insert into fac_faculty_profiles(id, user_id, designation, department, approval_status, created_at, updated_at)
      values ('mfp-mod','${FAC_MODULE}','Lecturer','CSE','APPROVED', now(), now()),
             ('mfp-pen','${FAC_PENDING}','Lecturer','CSE','PENDING', now(), now());
    insert into academic_sessions(id, name, term, year, status) values
      ('sess-autumn','Autumn 2026','Autumn',2026,'active'),
      ('sess-spring','Spring 2026','Spring',2026,'closed');
    insert into courses(id, code, title, credit, type, department_id) values
      ('c-ai','CSE 421','Artificial Intelligence',3,'theory','d1'),
      ('c-se','CSE 418','Software Engineering',3,'theory','d1'),
      ('c-db','CSE 311','Database Management',3,'theory','d1');
    insert into course_offerings(id, course_id, academic_session_id, batch_id, section_id, faculty_profile_id, status) values
      ('o-ai','c-ai','sess-autumn','b60','s60a','fp-ok','active'),
      ('o-se','c-se','sess-autumn','b60','s60a','fp-sus','active'),
      ('o-db','c-db','sess-autumn','b60','s60a',null,'scheduled'),
      ('o-ai-old','c-ai','sess-spring','b60','s60a','fp-ok','completed');
    insert into fac_section_courses(id, faculty_profile_id, course_code, course_title, batch_ref, batch_label, section_ref, section_label, max_assignment_marks, max_project_marks, max_others_marks, max_attendance_marks, active, created_by, created_at, updated_at, course_offering_id)
      values ('sc-1','mfp-mod','CSE 421','Artificial Intelligence','b60','60th','s60a','A',10,10,10,10,true,'${FAC_MODULE}', now(), now(), 'o-ai');
    insert into enrollments(student_user_id, course_offering_id, batch_id, section_id, status)
      values ('${STU_A}','o-ai','b60','s60a','enrolled'),
             ('${STU_A}','o-se','b60','s60a','enrolled'),
             ('${STU_A}','o-db','b60','s60a','enrolled');
    insert into events_news(kind, title, body, status, published_at) values
      ('notice','Published notice','Body.','published', now()),
      ('notice','Draft notice','Body.','draft', null);
  `);
}

beforeEach(async () => {
  t = await createTestPglite();
  db = { query: async (text, params = []) => t.sql.query(text, params) };
});

describe("public catalogue", () => {
  it("is empty when nothing is configured — nothing is invented", async () => {
    const catalog = await getPublicCatalogImpl({ db });
    assert.equal(catalog.session, null);
    assert.deepEqual(catalog.courses, []);
    assert.deepEqual(catalog.faculty, []);
    assert.deepEqual(catalog.counts, { departments: 0, courses: 0, faculty: 0, publishedItems: 0 });
  });

  it("lists only the active session's offerings with APPROVED faculty names", async () => {
    await seedAcademic();
    const catalog = await getPublicCatalogImpl({ db });
    assert.equal(catalog.session?.name, "Autumn 2026");
    assert.deepEqual(
      catalog.courses.map((c) => c.code),
      ["CSE 311", "CSE 418", "CSE 421"],
    );
    const ai = catalog.courses.find((c) => c.code === "CSE 421");
    assert.equal(ai?.facultyName, "Dr. Approved One");
    assert.equal(ai?.facultyDesignation, "Associate Professor");
    // The suspended assignee's name never surfaces.
    const se = catalog.courses.find((c) => c.code === "CSE 418");
    assert.equal(se?.facultyName, null);
    // Unassigned offering: no invented instructor.
    const dbCourse = catalog.courses.find((c) => c.code === "CSE 311");
    assert.equal(dbCourse?.facultyName, null);
    // The closed-session offering does not appear twice.
    assert.equal(catalog.courses.filter((c) => c.code === "CSE 421").length, 1);
    assert.equal(catalog.counts.courses, 3);
    assert.equal(catalog.counts.publishedItems, 1);
  });


  it("distinct courses come from the current published routine when no session is active", async () => {
    await seedAcademic();
    // No active session and no scheduled/active offering: before the
    // routine fallback this rendered the empty state despite a
    // published routine.
    await t.pg.exec(`
      update academic_sessions set status = 'closed';
      update course_offerings set status = 'completed';
      insert into routine_uploads(id, uploaded_by, original_filename, storage_key, academic_session_id, status, published_at)
        values ('ru-cat','${FAC_APPROVED}','routine.pdf','k-cat','sess-autumn','published', now());
      insert into routine_versions(id, academic_session_id, routine_upload_id, version_no, published_by, is_current)
        values ('rv-cat','sess-autumn','ru-cat',1,'${FAC_APPROVED}',true);
      insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, match_status, course_code_raw)
        values ('re-cat-1','ru-cat','o-ai',0,'09:00','10:00','matched','CSE-421'),
               ('re-cat-2','ru-cat','o-ai',1,'09:00','10:00','matched','CSE-421'),
               ('re-cat-3','ru-cat',null,2,'09:00','10:00','matched','CSE-311'),
               ('re-cat-4','ru-cat','o-se',3,'09:00','10:00','removed','CSE-418');
    `);
    const catalog = await getPublicCatalogImpl({ db });
    // Distinct by code; removed entries excluded; the printed-code
    // fallback resolves CSE-311 with no offering link.
    assert.deepEqual(catalog.courses.map((c) => c.code), ["CSE 311", "CSE 421"]);
    assert.equal(catalog.courses.find((c) => c.code === "CSE 421")?.facultyName, "Dr. Approved One");
    assert.equal(catalog.session?.name, "Autumn 2026");
    assert.equal(catalog.counts.courses, 2);
  });

  it("resolves published-routine teacher initials through variant short-form matching", async () => {
    await seedAcademic();
    await t.pg.exec(`
      insert into "user"(id, name, email, "emailVerified")
        values ('fac-tj','Tajbin Jahan','tj@e2e-test.example', true);
      insert into faculty_profiles(id, user_id, designation, department_id, short_form, approval_status)
        values ('fp-tj','fac-tj','Lecturer','d1','TJ','APPROVED');
      insert into courses(id, code, title, credit, type, department_id) values
        ('c-variant','CSE 999','Variant Matching',3,'theory','d1'),
        ('c-unknown','CSE 998','Unknown Teacher',3,'theory','d1');
      insert into routine_uploads(id, uploaded_by, original_filename, storage_key, academic_session_id, status, published_at)
        values ('ru-variant','fac-tj','routine.pdf','k-variant','sess-autumn','published', now());
      insert into routine_versions(id, academic_session_id, routine_upload_id, version_no, published_by, is_current)
        values ('rv-variant','sess-autumn','ru-variant',1,'fac-tj',true);
      insert into routine_entries(
        id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time,
        match_status, course_code_raw, faculty_short_form_raw
      ) values
        ('re-variant','ru-variant',null,0,'09:00','10:00','matched','CSE-999','TJN'),
        ('re-unknown','ru-variant',null,1,'09:00','10:00','matched','CSE-998','ZZZ');
    `);

    const catalog = await getPublicCatalogImpl({ db });
    const variant = catalog.courses.find((c) => c.code === "CSE 999");
    assert.equal(variant?.facultyName, "Tajbin Jahan");
    assert.equal(variant?.facultyDesignation, "Lecturer");
    // No approved holder for ZZZ: no invented/pending faculty name.
    const unknown = catalog.courses.find((c) => c.code === "CSE 998");
    assert.equal(unknown?.facultyName, null);
    assert.equal(unknown?.facultyDesignation, null);
  });

  it("faculty directory lists APPROVED profiles only, with courses taught", async () => {
    await seedAcademic();
    const catalog = await getPublicCatalogImpl({ db });
    assert.deepEqual(
      catalog.faculty.map((f) => f.name),
      ["Dr. Approved One", "Ms. Module Three"],
    );
    const approved = catalog.faculty.find((f) => f.name === "Dr. Approved One");
    assert.equal(approved?.designation, "Associate Professor");
    assert.equal(approved?.department, "Computer Science & Engineering");
    assert.deepEqual(approved?.coursesTaught, ["CSE 421 Artificial Intelligence"]);
    const moduleOnly = catalog.faculty.find((f) => f.name === "Ms. Module Three");
    assert.equal(moduleOnly?.designation, "Lecturer");
    assert.deepEqual(moduleOnly?.coursesTaught, ["CSE 421 Artificial Intelligence"]);
    assert.equal(catalog.counts.faculty, 2);
  });

  it("public shape carries no internal ids, emails or phones", async () => {
    await seedAcademic();
    const catalog = await getPublicCatalogImpl({ db });
    const json = JSON.stringify(catalog);
    for (const secret of [FAC_APPROVED, FAC_MODULE, "ok@e2e-test.example", "mod@e2e-test.example"]) {
      assert.equal(json.includes(secret), false, `catalog leaked ${secret}`);
    }
    for (const course of catalog.courses) {
      assert.equal("id" in course, false);
      assert.equal("offeringId" in course, false);
    }
    for (const person of catalog.faculty) {
      assert.equal("id" in person, false);
      assert.equal("userId" in person, false);
      assert.equal("email" in person, false);
    }
  });
});

describe("student courses", () => {
  it("returns the student's own enrolled courses with the real credit total", async () => {
    await seedAcademic();
    const mine = await getMyCoursesImpl(STU_A, { db });
    assert.equal(mine.enrolled, true);
    assert.deepEqual(
      mine.courses.map((c) => c.code),
      ["CSE 311", "CSE 418", "CSE 421"],
    );
    assert.equal(mine.totalCredits, 9);
    const ai = mine.courses.find((c) => c.code === "CSE 421");
    assert.equal(ai?.facultyName, "Dr. Approved One");
    assert.equal(ai?.sessionName, "Autumn 2026");
    assert.equal(ai?.batchNo, 60);
    assert.equal(ai?.sectionName, "A");
  });

  it("an unenrolled student gets enrolled:false and no courses", async () => {
    await seedAcademic();
    const mine = await getMyCoursesImpl(STU_B, { db });
    assert.equal(mine.enrolled, false);
    assert.deepEqual(mine.courses, []);
    assert.equal(mine.totalCredits, 0);
  });

  it("a suspended student is refused", async () => {
    await seedAcademic();
    await assert.rejects(
      () => getMyCoursesImpl(STU_SUSPENDED, { db }),
      (err: unknown) =>
        err instanceof Error && (err as { code?: string }).code === "ACCOUNT_SUSPENDED",
    );
  });
});
