/**
 * Result matching gaps (Phase 2D).
 *
 * - Same-upload duplicates are flagged `duplicate` (never a hard
 *   unique-index failure at insert time).
 * - LG/GP pairs must agree with the printed scale (A+ 4.00 … F 0);
 *   a mismatched pair is `inconsistent` and blocks publication.
 * - F*(R) vs F*(S) stay distinct through matching.
 * - Senior / irregular / retake rolls are matched by Roll Number
 *   ONLY — never assigned to the PDF header's batch, and never
 *   matched by name.
 * - Blank grades (neither letter nor point) stay `inconsistent` —
 *   they are never converted to 0/F.
 *
 * All data is synthetic (*.e2e-test.example). No production data.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite } from "../test-pglite.ts";
import type { PGlite } from "@electric-sql/pglite";
import { createSqlResultDb, matchResultRecords } from "./match.server.ts";
import type { ExtractedResultRecord } from "./extract.server.ts";

function record(over: Partial<ExtractedResultRecord> = {}): ExtractedResultRecord {
  return {
    studentIdRaw: "232-115-001",
    courseCodeRaw: "CSE-134",
    courseTitleRaw: "Data Structure Lab",
    letterGrade: "A-",
    gradePoint: "3.5",
    status: "regular",
    ocrConfidence: 92,
    ambiguous: false,
    page: 1,
    ...over,
  };
}

describe("result matching gaps (Phase 2D)", () => {
  let pg: PGlite;
  let sql: import("../db.ts").Sql;
  beforeEach(async () => {
    const t = await createTestPglite();
    pg = t.pg;
    sql = t.sql;
    await pg.exec(
      `insert into departments(id,name,code) values('d1','CSE','CSE');
       insert into programs(id,department_id,name,code) values('p1','d1','BSc CSE','BSC-CSE');
       insert into batches(id,program_id,batch_no,name) values('b60','p1',60,'60th');
       insert into sections(id,batch_id,name) values('s60a','b60','A');
       insert into academic_sessions(id,name,term,year) values('as1','Spring 2026','Spring',2026);
       insert into semesters(id,academic_session_id,name,year_no,term_no) values('sem1','as1','3rd year 1st term',3,1);
       insert into courses(id,code,title,short_form,credit) values
         ('c134','CSE-134','Data Structure Lab','DSP','1.5'),
         ('c238','CSE-238','Microprocessor and Interfacing Lab','MPL','1.5');
       insert into "user"(id,name,email,"emailVerified") values
         ('stu-60','Student Sixty','s60@e2e-test.example',true),
         ('stu-58','Student Senior','s58@e2e-test.example',true),
         ('stu-61','Student Retake','s61@e2e-test.example',true);
       insert into student_profiles(user_id,full_name,phone,personal_email,student_id)
         values ('stu-60','Student Sixty','01000000001','s60@e2e-test.example','232-115-001'),
                ('stu-58','Student Senior','01000000002','s58@e2e-test.example','222-115-068'),
                ('stu-61','Student Retake','01000000003','s61@e2e-test.example','241-115-007')`,
    );
  });

  it("flags the second copy of the same student/course in one upload as duplicate (no DB error)", async () => {
    const db = createSqlResultDb(() => Promise.resolve(sql));
    const { records, summary } = await matchResultRecords(
      [record(), record()],
      db,
      { semesterId: "sem1", academicSessionId: "as1" },
    );
    assert.equal(summary.matched, 1);
    assert.equal(summary.duplicate, 1);
    assert.equal(records[0].matchStatus, "matched");
    assert.equal(records[1].matchStatus, "duplicate");
    assert.ok(records[1].matchNotes?.includes("twice in this upload"));
  });

  it("flags a mismatched LG/GP pair as inconsistent (A with 2.00, B+ with 4.00)", async () => {
    const db = createSqlResultDb(() => Promise.resolve(sql));
    const { records, summary } = await matchResultRecords(
      [
        record({ letterGrade: "A", gradePoint: "2" }),
        record({ courseCodeRaw: "CSE-238", letterGrade: "B+", gradePoint: "4" }),
        record({ studentIdRaw: "222-115-068", letterGrade: "F", gradePoint: "0", status: "retake" }),
      ],
      db,
      { semesterId: "sem1", academicSessionId: "as1" },
    );
    assert.equal(summary.inconsistent, 2);
    assert.equal(summary.matched, 1);
    assert.equal(records[0].matchStatus, "inconsistent");
    assert.ok(records[0].matchNotes?.includes("expects grade point 3.75"));
    assert.equal(records[1].matchStatus, "inconsistent");
    assert.equal(records[2].matchStatus, "matched");
  });

  it("keeps F*(R) and F*(S) distinct through matching", async () => {
    const db = createSqlResultDb(() => Promise.resolve(sql));
    const { records } = await matchResultRecords(
      [
        record({ letterGrade: "F", gradePoint: "0", status: "retake" }),
        record({ courseCodeRaw: "CSE-238", letterGrade: "F", gradePoint: "0", status: "supplementary" }),
      ],
      db,
      { semesterId: "sem1", academicSessionId: "as1" },
    );
    assert.equal(records[0].matchStatus, "matched");
    assert.equal(records[0].status, "retake");
    assert.equal(records[1].matchStatus, "matched");
    assert.equal(records[1].status, "supplementary");
    assert.notEqual(records[0].status, records[1].status);
  });

  it("matches senior and retake rolls by Roll Number only — never to the header batch", async () => {
    const db = createSqlResultDb(() => Promise.resolve(sql));
    // The header says batch 60th, but these rolls belong to older /
    // newer batches. Each resolves to its OWN profile — the matcher
    // has no batch input at all, so it cannot assign them to 60th.
    const { records, summary } = await matchResultRecords(
      [
        record({ studentIdRaw: "222-115-068" }),
        record({ studentIdRaw: "241-115-007", courseCodeRaw: "CSE-238" }),
        record({ studentIdRaw: "299-115-999" }),
      ],
      db,
      { semesterId: "sem1", academicSessionId: "as1" },
    );
    assert.equal(summary.matched, 2);
    assert.equal(summary.unknownStudent, 1);
    assert.equal(records[0].studentUserId, "stu-58");
    assert.equal(records[1].studentUserId, "stu-61");
    assert.equal(records[2].matchStatus, "unknown_student");
    assert.equal(records[2].studentUserId, null);
  });

  it("keeps a blank grade blank (neither letter nor point) — inconsistent, never 0/F", async () => {
    const db = createSqlResultDb(() => Promise.resolve(sql));
    const { records, summary } = await matchResultRecords(
      [record({ letterGrade: null, gradePoint: null })],
      db,
      { semesterId: "sem1", academicSessionId: "as1" },
    );
    assert.equal(summary.inconsistent, 1);
    assert.equal(records[0].letterGrade, null);
    assert.equal(records[0].gradePoint, null);
    assert.equal(records[0].matchStatus, "inconsistent");
  });

  it("matches a dashed PDF student ID against the normalised stored ID (2026-12-11)", async () => {
    // Production scenario: registration stores the ID normalised
    // (232999101) while the result PDF prints it dashed
    // (232-999-101). Both must resolve to the same profile.
    await pg.exec(
      `insert into "user"(id,name,email,"emailVerified") values
         ('stu-norm','Student Normalised','snorm@e2e-test.example',true);
       insert into student_profiles(user_id,full_name,phone,personal_email,student_id)
         values ('stu-norm','Student Normalised','01000000009','snorm@e2e-test.example','232999101')`,
    );
    const db = createSqlResultDb(() => Promise.resolve(sql));
    const { records, summary } = await matchResultRecords(
      [
        record({ studentIdRaw: "232-999-101" }),
        record({ studentIdRaw: "232 999 101", courseCodeRaw: "CSE-238" }),
        // Dashed stored ID (legacy seed) still matches a normalised input.
        record({ studentIdRaw: "232115001", courseCodeRaw: "CSE-238" }),
      ],
      db,
      { semesterId: "sem1", academicSessionId: "as1" },
    );
    assert.equal(summary.matched, 3);
    assert.equal(summary.unknownStudent, 0);
    assert.equal(records[0].matchStatus, "matched");
    assert.equal(records[0].studentUserId, "stu-norm");
    assert.equal(records[1].studentUserId, "stu-norm");
    assert.equal(records[2].studentUserId, "stu-60");
  });
});
