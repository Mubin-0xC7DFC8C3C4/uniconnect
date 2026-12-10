/**
 * Student attendance projection tests (Phase 2B).
 *
 * The projection reads the SAME `fac_attendance_records` rows the
 * faculty module writes — there is no second copy to drift. These
 * tests prove, against the real migrations on PGLite:
 * - per-course totals / attended / missed / percentage from HELD
 *   sessions only (cancelled sessions never count);
 * - a faculty correction (record update) is reflected on the next
 *   call;
 * - a student sees ONLY their own records (no other student's rows,
 *   no cross-contamination between two callers);
 * - courses with no sessions held yet still list, with zero
 *   conducted and a null percentage (never an invented number);
 * - a non-active student is refused (403); a student with no
 *   enrollment sees an empty projection.
 *
 * All data is synthetic (*.e2e-test.example). No production data.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import { getMyAttendanceImpl } from "./student.server.ts";

const NOW = "2026-03-02T00:00:00.000Z";

async function seed(t: TestPglite): Promise<void> {
  await t.pg.exec(
    `insert into departments(id,name,code) values('d1','CSE','CSE');
     insert into programs(id,department_id,name,code) values('p1','d1','BSc CSE','BSC-CSE');
     insert into batches(id,program_id,batch_no,name) values('b60','p1',60,'60th');
     insert into sections(id,batch_id,name) values('s60a','b60','A');
     insert into academic_sessions(id,name,term,year) values('as1','Autumn 2026','Autumn',2026);
     insert into courses(id,code,title,short_form) values('c1','CSE-421','Artificial Intelligence','AI'),
       ('c2','CSE-422','Machine Learning','ML');
     insert into course_offerings(id,course_id,academic_session_id,batch_id,section_id)
       values('o1','c1','as1','b60','s60a');
     insert into "user"(id,name,email,"emailVerified") values
       ('admin-1','Test Admin','admin@e2e-test.example',true),
       ('fac-1','Test Faculty','faculty@e2e-test.example',true),
       ('stu-1','Student One','student1@e2e-test.example',true),
       ('stu-2','Student Two','student2@e2e-test.example',true),
       ('stu-3','Student Three','student3@e2e-test.example',true),
       ('stu-4','Student Four','student4@e2e-test.example',true);
     insert into student_profiles(user_id,full_name,phone,personal_email,student_id,status)
       values('stu-1','Student One','01000000001','student1@e2e-test.example','222-115-068','active'),
             ('stu-2','Student Two','01000000002','student2@e2e-test.example','222-115-133','active'),
             ('stu-3','Student Three','01000000003','student3@e2e-test.example','222-115-200','pending_review'),
             ('stu-4','Student Four','01000000004','student4@e2e-test.example','222-115-201','active');
     insert into enrollments(id,student_user_id,course_offering_id,batch_id,section_id)
       values('e1','stu-1','o1','b60','s60a'),('e2','stu-2','o1','b60','s60a');
     insert into fac_faculty_profiles(id,user_id,designation,department,phone,approval_status,created_at,updated_at)
       values('fp1','fac-1','Lecturer','CSE','01000000009','APPROVED','${NOW}','${NOW}');
     insert into fac_section_courses(id,faculty_profile_id,course_code,course_title,batch_ref,batch_label,section_ref,section_label,course_offering_id,max_assignment_marks,max_project_marks,max_others_marks,max_attendance_marks,active,created_by,created_at,updated_at)
       values('sc1','fp1','CSE-421','Artificial Intelligence','b60','60','s60a','A','o1',10,15,5,10,true,'admin-1','${NOW}','${NOW}'),
             -- Unlinked assignment (no offering): same batch+section, so
             -- both students take it; the free-text code/title are used.
             ('sc2','fp1','CSE-422','Machine Learning','b60','60','s60a','A',NULL,10,15,5,10,true,'admin-1','${NOW}','${NOW}');
     insert into fac_attendance_sessions(id,section_course_id,session_date,status,created_by,created_at,updated_at)
       values('s1','sc1','2026-03-02','HELD','fac-1','${NOW}','${NOW}'),
             ('s2','sc1','2026-03-03','HELD','fac-1','${NOW}','${NOW}'),
             -- Cancelled session with preserved records: must never count.
             ('s3','sc1','2026-03-04','CANCELLED','fac-1','${NOW}','${NOW}');
     insert into fac_attendance_records(id,session_id,student_ref,status)
       values('r1','s1','stu-1','PRESENT'),('r2','s1','stu-2','ABSENT'),
             ('r3','s2','stu-1','PRESENT'),('r4','s2','stu-2','PRESENT'),
             ('r5','s3','stu-1','ABSENT'),('r6','s3','stu-2','ABSENT')`,
  );
}

describe("getMyAttendanceImpl (student projection)", () => {
  let t: TestPglite;
  beforeEach(async () => {
    t = await createTestPglite();
    await seed(t);
  });

  it("projects per-course totals from HELD sessions only, with the linked course code", async () => {
    const mine = await getMyAttendanceImpl("stu-1", { db: t.sql });
    assert.equal(mine.studentId, "222-115-068");
    const c421 = mine.courses.find((c) => c.courseCode === "CSE-421");
    assert.ok(c421, "CSE-421 must be listed");
    assert.equal(c421.totalConducted, 2, "the cancelled 2026-03-04 session must not count");
    assert.equal(c421.attended, 2);
    assert.equal(c421.missed, 0);
    assert.equal(c421.percentage, 100);
    assert.equal(c421.courseTitle, "Artificial Intelligence");
    assert.deepEqual(
      mine.history.map((h) => [h.date, h.status]),
      [
        ["2026-03-03", "PRESENT"],
        ["2026-03-02", "PRESENT"],
      ],
    );
  });

  it("shows only the caller's own records — a second caller gets different numbers, never the first caller's rows", async () => {
    const one = await getMyAttendanceImpl("stu-1", { db: t.sql });
    const two = await getMyAttendanceImpl("stu-2", { db: t.sql });
    const c421 = two.courses.find((c) => c.courseCode === "CSE-421");
    assert.ok(c421);
    assert.equal(c421.totalConducted, 2);
    assert.equal(c421.attended, 1);
    assert.equal(c421.missed, 1);
    assert.equal(c421.percentage, 50);
    // stu-1 has no ABSENT row anywhere; stu-2's ABSENT on 2026-03-02
    // must not leak into stu-1's history.
    assert.ok(one.history.every((h) => h.status === "PRESENT"));
    assert.deepEqual(
      two.history.map((h) => [h.date, h.status]),
      [
        ["2026-03-03", "PRESENT"],
        ["2026-03-02", "ABSENT"],
      ],
    );
  });

  it("reflects a faculty correction immediately (same rows, no second copy)", async () => {
    await t.pg.query(`update fac_attendance_records set status = 'PRESENT' where id = 'r2'`);
    const two = await getMyAttendanceImpl("stu-2", { db: t.sql });
    const c421 = two.courses.find((c) => c.courseCode === "CSE-421");
    assert.equal(c421?.attended, 2);
    assert.equal(c421?.missed, 0);
    assert.equal(c421?.percentage, 100);
  });

  it("lists a course with no sessions held yet at zero conducted and a null percentage", async () => {
    const mine = await getMyAttendanceImpl("stu-1", { db: t.sql });
    const c422 = mine.courses.find((c) => c.courseCode === "CSE-422");
    assert.ok(c422, "the unlinked CSE-422 assignment must still list");
    assert.equal(c422.totalConducted, 0);
    assert.equal(c422.attended, 0);
    assert.equal(c422.missed, 0);
    assert.equal(c422.percentage, null);
  });

  it("refuses a non-active student with 403", async () => {
    await assert.rejects(getMyAttendanceImpl("stu-3", { db: t.sql }), (e: unknown) => {
      assert.equal((e as { status?: number }).status, 403);
      return true;
    });
  });

  it("returns an empty projection for an active student with no enrollment", async () => {
    const mine = await getMyAttendanceImpl("stu-4", { db: t.sql });
    assert.deepEqual(mine.courses, []);
    assert.deepEqual(mine.history, []);
  });
});
