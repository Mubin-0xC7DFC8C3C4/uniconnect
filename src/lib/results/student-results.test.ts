/**
 * Student result view verification (Phase 2D).
 *
 * `getMyResultsImpl` takes ONLY the authenticated caller's userId —
 * there is no student parameter to forge — and returns only that
 * student's own PUBLISHED records, with per-row credit from the
 * course record. Proven here against a throwaway PGlite:
 * - student A sees only A's rows (never B's, never an unpublished
 *   row, never a row matched to another student);
 * - per-row credit is present (1.50 for a 1.5-credit lab);
 * - overall CGPA is calculated on the standard 4.00 scale with
 *   the basis note (owner ruling 2026-12-12).
 *
 * All data is synthetic (*.e2e-test.example). No production data.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import type { DbPort } from "../registration/register.server.ts";
import { getMyResultsImpl } from "./student.server.ts";

let t: TestPglite;
let db: DbPort;

async function seed() {
  t = await createTestPglite();
  db = { query: async (text, params = []) => t.sql.query(text, params) };
  await t.pg.exec(`
    insert into "user"(id, name, email, "emailVerified") values
      ('stu-a','Student A','a@e2e-test.example', true),
      ('stu-b','Student B','b@e2e-test.example', true);
    insert into student_profiles(user_id, full_name, phone, personal_email, university, department, batch, student_id, status)
      values ('stu-a','Student A','01000000001','a@e2e-test.example','Metropolitan University','CSE','60','232-115-001','active'),
             ('stu-b','Student B','01000000002','b@e2e-test.example','Metropolitan University','CSE','60','232-115-002','active');
    insert into departments(id, name, code) values ('d1','CSE','CSE');
    insert into programs(id, department_id, name, code) values ('p1','d1','BSc CSE','BSC-CSE');
    insert into batches(id, program_id, batch_no, name) values ('b60','p1',60,'60th');
    insert into academic_sessions(id, name, term, year, status) values ('as1','Spring 2026','Spring',2026,'active');
    insert into semesters(id, academic_session_id, name, year_no, term_no) values ('sem1','as1','3rd year 1st term',3,1);
    insert into courses(id, code, title, short_form, credit) values
      ('c-134','CSE-134','Data Structure Lab','DSP','1.5'),
      ('c-238','CSE-238','Microprocessor and Interfacing Lab','MPL','1.5');
    insert into result_uploads(id, uploaded_by, original_filename, storage_key, academic_session_id, semester_id, status)
      values ('u1','stu-a','results.pdf','k-u1','as1','sem1','published');
    insert into result_records(id, result_upload_id, student_user_id, student_id_raw, course_id, course_code_raw, letter_grade, grade_point, status, semester_id, academic_session_id, attempt_no, match_status, is_published, published_at)
      values
      ('rr-a134','u1','stu-a','232-115-001','c-134','CSE-134','A-','3.5','regular','sem1','as1',1,'matched',true,now()),
      ('rr-a238','u1','stu-a','232-115-001','c-238','CSE-238','B+','3.25','regular','sem1','as1',1,'matched',true,now()),
      ('rr-b134','u1','stu-b','232-115-002','c-134','CSE-134','A+','4','regular','sem1','as1',1,'matched',true,now()),
      -- Unpublished row for A: must never appear in A's view.
      ('rr-a-unpub','u1','stu-a','232-115-001','c-134','CSE-134','C','2.25','regular','sem1','as1',2,'matched',false,null)`,
  );
}

describe("getMyResultsImpl (Phase 2D)", () => {
  beforeEach(seed);

  it("returns only the caller's own published rows, with per-row credit", async () => {
    const mine = await getMyResultsImpl("stu-a", { db });
    assert.equal(mine.studentId, "232-115-001");
    assert.equal(mine.name, "Student A");
    assert.equal(mine.semesters.length, 1);
    const rows = mine.semesters[0].records;
    assert.equal(rows.length, 2, `A must see exactly 2 rows, got ${JSON.stringify(rows)}`);
    const byCode = new Map(rows.map((r) => [r.courseCode, r]));
    assert.equal(byCode.get("CSE-134")?.letterGrade, "A-");
    assert.equal(byCode.get("CSE-134")?.credit, 1.5);
    assert.equal(byCode.get("CSE-238")?.letterGrade, "B+");
    assert.equal(byCode.get("CSE-238")?.credit, 1.5);
    // No trace of student B's A+, and no unpublished C.
    assert.ok(!rows.some((r) => r.letterGrade === "A+"), "another student's A+ leaked into A's view");
    assert.ok(!rows.some((r) => r.letterGrade === "C"), "an unpublished row leaked into A's view");
    assert.ok(!rows.some((r) => r.studentId === "232-115-002"));
  });

  it("a second student sees only their own rows — the two views are disjoint", async () => {
    const mineA = await getMyResultsImpl("stu-a", { db });
    const mineB = await getMyResultsImpl("stu-b", { db });
    assert.equal(mineB.semesters.length, 1);
    assert.equal(mineB.semesters[0].records.length, 1);
    assert.equal(mineB.semesters[0].records[0].letterGrade, "A+");
    assert.equal(mineB.semesters[0].records[0].credit, 1.5);
    const idsA = new Set(mineA.semesters[0].records.map((r) => `${r.courseCode}:${r.letterGrade}`));
    const idsB = new Set(mineB.semesters[0].records.map((r) => `${r.courseCode}:${r.letterGrade}`));
    assert.equal([...idsA].filter((x) => idsB.has(x)).length, 0);
  });

  it("overall CGPA is calculated on the standard 4.00 scale, labelled as such", async () => {
    const mine = await getMyResultsImpl("stu-a", { db });
    // A- (3.50 x 1.5) + B+ (3.25 x 1.5) over 3 attempted credits.
    assert.equal(mine.overallCgpa, 3.38);
    assert.equal(mine.cgpaBlockedReason, null);
    assert.equal(mine.cgpaNote, "Calculated on standard 4.00 scale");
    assert.equal(mine.semesters[0].gpa, 3.38);
    assert.equal(mine.totalCreditsCompleted, 3);
  });
});

describe("getMyResultsImpl header (Phase 2F, §8.3 — batch/section from the enrollment)", () => {
  beforeEach(seed);

  it("without an enrollment the header falls back to the profile's free-text batch and no section", async () => {
    const mine = await getMyResultsImpl("stu-a", { db });
    assert.equal(mine.department, "CSE");
    assert.equal(mine.batch, "60");
    assert.equal(mine.section, null);
  });

  it("with an enrollment the header reads batch + section from the enrollment, not the free text", async () => {
    await t.pg.exec(
      `insert into sections(id, batch_id, name) values ('s60a','b60','A');
       insert into course_offerings(id, course_id, academic_session_id, batch_id, section_id)
         values ('o-134','c-134','as1','b60','s60a');
       insert into enrollments(id, student_user_id, course_offering_id, batch_id, section_id, status)
         values ('e-a','stu-a','o-134','b60','s60a','enrolled')`,
    );
    const mine = await getMyResultsImpl("stu-a", { db });
    assert.equal(mine.batch, "60th");
    assert.equal(mine.section, "A");
    // The other student has no enrollment: their header is untouched.
    const other = await getMyResultsImpl("stu-b", { db });
    assert.equal(other.batch, "60");
    assert.equal(other.section, null);
  });
});
