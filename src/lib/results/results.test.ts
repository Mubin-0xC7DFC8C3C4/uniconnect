/**
 * Result PDF extraction + matching + CGPA (Phase 2 Stage A).
 *
 * The extraction test runs against the REAL supplied Result PDF
 * (~/workspace/user/files/resultt.pdf), PAGE 1 ONLY — the full 14
 * pages need ~2000 OCR calls and are too slow for the suite — and is
 * skipped gracefully if the file is absent. OCR is tesseract.js (WASM)
 * with vendored language data: no `tesseract` binary is needed, so
 * there is no binary gate. Matching/CGPA run on synthetic data against
 * a fresh PGLite DB. No production data, no real student records.
 *
 * Honest limit: OCR on this dense scanned table is imperfect — Admin
 * preview + correction is the accuracy control, and low-confidence
 * cells are flagged `ambiguous`, never silently accepted.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createTestPglite } from "../test-pglite.ts";
import type { PGlite } from "@electric-sql/pglite";
import {
  extractResultPdf,
  parseGradeCell,
  type ExtractedResultRecord,
} from "./extract.server.ts";
import { terminateOcrWorker } from "./ocr.server.ts";
import { createSqlResultDb, matchResultRecords } from "./match.server.ts";
import { computeCgpa, parsePolicies, type GradingPolicy } from "./cgpa.server.ts";

const RESULT_PDF = "/home/hatch/workspace/user/files/resultt.pdf";

function record(over: Partial<ExtractedResultRecord> = {}): ExtractedResultRecord {
  return {
    studentIdRaw: "222-115-068",
    courseCodeRaw: "CSE-238",
    courseTitleRaw: "Microprocessor and Interfacing Lab",
    letterGrade: "A-",
    gradePoint: "3.5",
    status: "regular",
    ocrConfidence: 92,
    ambiguous: false,
    page: 1,
    ...over,
  };
}

const TEST_POLICY: GradingPolicy = {
  scale: [
    { grade: "A+", point: 4 },
    { grade: "A", point: 3.75 },
    { grade: "A-", point: 3.5 },
    { grade: "B+", point: 3.25 },
    { grade: "B", point: 3 },
    { grade: "B-", point: 2.75 },
    { grade: "C+", point: 2.5 },
    { grade: "C", point: 2.25 },
    { grade: "D", point: 2 },
    { grade: "F", point: 0 },
  ],
  passingGrades: ["A+", "A", "A-", "B+", "B", "B-", "C+", "C", "D"],
  retake: "latest",
  maxPoint: 4,
};

describe("result extraction against the real PDF (page 1 only)", () => {
  it("extracts the header, courses, roll numbers and sample records", { timeout: 300000 }, async (t) => {
    if (!existsSync(RESULT_PDF)) {
      t.skip("real Result PDF not present at " + RESULT_PDF);
      return;
    }
    try {
      const r = await extractResultPdf(RESULT_PDF, { pages: [1] });
    assert.deepEqual(r.pagesProcessed, [1]);
    // Header (verified against a visual read of the page).
    assert.equal(r.header.examination, "Spring Term Final Examination - 2026");
    assert.equal(r.header.programme, "B.Sc. Engineering in Computer Science and Engineering");
    assert.equal(r.header.yearTerm, "3rd year 1st term");
    assert.equal(r.header.batch, "60th");
    assert.equal(r.header.academicYear, "Spring 2024");
    assert.equal(r.header.printedOn, "14/05/2026");
    assert.equal(r.header.pageCount, 14);
    // Course columns on page 1.
    assert.deepEqual(
      r.courses.map((c) => c.code).sort(),
      ["CSE-123", "CSE-134", "CSE-238", "MAT-235", "PHY-111"],
    );
    assert.equal(r.courses.find((c) => c.code === "CSE-134")?.title, "Data Structure Lab");
    // Roll numbers: all 25 students on page 1.
    const rolls = [...new Set(r.records.map((x) => x.studentIdRaw))];
    assert.equal(rolls.length, 25);
    assert.ok(rolls.includes("222-115-068"));
    assert.ok(rolls.includes("231-115-282"));
    assert.ok(rolls.includes("232-115-149"));
    // Sample records (visually verified rows).
    const row068 = r.records.filter((x) => x.studentIdRaw === "222-115-068");
    const f238 = row068.find((x) => x.courseCodeRaw === "CSE-238");
    assert.ok(f238, "222-115-068 CSE-238 record present");
    assert.equal(f238.letterGrade, "F");
    assert.equal(f238.status, "supplementary");
    assert.equal(f238.gradePoint, "0");
    const row282 = r.records.filter((x) => x.studentIdRaw === "231-115-282");
    const a238 = row282.find((x) => x.courseCodeRaw === "CSE-238");
    assert.ok(a238);
    assert.equal(a238.letterGrade, "A-");
    assert.equal(a238.gradePoint, "3.5");
    assert.equal(a238.ambiguous, false);
    const b235 = row282.find((x) => x.courseCodeRaw === "MAT-235");
    assert.ok(b235);
    // "B+" is OCR-repaired from "Bt" — correct value, still flagged
    // ambiguous for Admin review.
    assert.equal(b235.letterGrade, "B+");
    assert.equal(b235.gradePoint, "3.25");
    assert.equal(b235.ambiguous, true);
    const r149 = r.records.find((x) => x.studentIdRaw === "232-115-149" && x.courseCodeRaw === "CSE-134");
    assert.ok(r149);
    assert.equal(r149.letterGrade, "F");
    assert.equal(r149.status, "retake");
    assert.equal(r149.gradePoint, "0");
    // Accuracy picture (measured on this machine): most cells are blank
    // (no grade = no record); every record has a grade point; only one
    // record lacks a letter grade ("Ae" — genuinely unreadable, flagged
    // for Admin). Ambiguous records are flagged, never silently accepted.
    assert.ok(r.records.length >= 50, `only ${r.records.length} records`);
    assert.equal(r.records.filter((x) => x.gradePoint === null).length, 0);
    assert.ok(r.records.filter((x) => x.letterGrade === null).length <= 2);
    const ambiguous = r.records.filter((x) => x.ambiguous).length;
    assert.ok(ambiguous <= 20, `${ambiguous}/${r.records.length} records ambiguous`);
    } finally {
      // Shut the shared OCR worker down so the test process can exit.
      await terminateOcrWorker();
    }
  });
});

describe("parseGradeCell (unit)", () => {
  it("parses regular, retake and supplementary grades and grade points", () => {
    assert.deepEqual(parseGradeCell("A-"), { letterGrade: "A-", status: "regular", gradePoint: null, ambiguous: false });
    assert.deepEqual(parseGradeCell("F*(R)"), { letterGrade: "F", status: "retake", gradePoint: null, ambiguous: false });
    assert.deepEqual(parseGradeCell("F*(S)"), { letterGrade: "F", status: "supplementary", gradePoint: null, ambiguous: false });
    assert.deepEqual(parseGradeCell("3.5"), { letterGrade: null, status: "regular", gradePoint: "3.5", ambiguous: false });
    assert.deepEqual(parseGradeCell("0"), { letterGrade: null, status: "regular", gradePoint: "0", ambiguous: false });
    assert.equal(parseGradeCell("").letterGrade, null);
    // Common OCR confusions are repaired but flagged ambiguous.
    const fixed = parseGradeCell("F*(5)");
    assert.equal(fixed.letterGrade, "F");
    assert.equal(fixed.status, "supplementary");
    assert.equal(fixed.ambiguous, true);
    // "+" read as "t", and mangled retake/supplementary markers.
    assert.deepEqual(parseGradeCell("Bt"), { letterGrade: "B+", status: "regular", gradePoint: null, ambiguous: true });
    assert.deepEqual(parseGradeCell("At+"), { letterGrade: "A+", status: "regular", gradePoint: null, ambiguous: true });
    assert.deepEqual(parseGradeCell("FXR)"), { letterGrade: "F", status: "retake", gradePoint: null, ambiguous: true });
    assert.deepEqual(parseGradeCell("FR)"), { letterGrade: "F", status: "retake", gradePoint: null, ambiguous: true });
    assert.deepEqual(parseGradeCell("FAR)"), { letterGrade: "F", status: "retake", gradePoint: null, ambiguous: true });
    // Unparseable text is ambiguous, never silently a grade.
    assert.equal(parseGradeCell("???").ambiguous, true);
    assert.equal(parseGradeCell("???").letterGrade, null);
  });
});

describe("result matching (synthetic PGLite)", () => {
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
       insert into courses(id,code,title,short_form,credit) values('c1','CSE-238','Microprocessor and Interfacing Lab','MP Lab','1.5');
       insert into "user"(id,name,email,"emailVerified") values('stu-1','Student One','student1@e2e-test.example',true);
       insert into "user"(id,name,email,"emailVerified") values('admin-1','Test Admin','admin@e2e-test.example',true);
       insert into student_profiles(user_id,full_name,phone,personal_email,student_id,status)
         values('stu-1','Student One','01000000001','student1@e2e-test.example','222-115-068','active')`,
    );
  });

  it("matches by unique Student ID only; flags unknown ID, invalid course, duplicate attempt", async () => {
    const db = createSqlResultDb(() => Promise.resolve(sql));
    const { records, summary } = await matchResultRecords(
      [
        record(),
        record({ studentIdRaw: "999-999-999" }),
        record({ courseCodeRaw: "XXX-999", courseTitleRaw: "Nope" }),
        record({ letterGrade: null, gradePoint: null }),
        record({ ambiguous: true, ocrConfidence: 41 }),
      ],
      db,
      { semesterId: "sem1", academicSessionId: "as1", expectedSemesterName: "3rd year 1st term", targetSemesterName: "3rd year 1st term" },
    );
    assert.equal(summary.total, 5);
    assert.equal(summary.matched, 1);
    assert.equal(summary.unknownStudent, 1);
    assert.equal(summary.invalidCourse, 1);
    assert.equal(summary.inconsistent, 1);
    assert.equal(summary.ambiguous, 1);
    assert.equal(records[0].matchStatus, "matched");
    assert.equal(records[0].studentUserId, "stu-1");
    assert.equal(records[0].courseId, "c1");
    assert.equal(records[0].credit, "1.50"); // numeric(4,2) from the DB
    assert.equal(records[0].attemptNo, 1);
    assert.equal(records[1].matchStatus, "unknown_student");
    assert.equal(records[2].matchStatus, "invalid_course");
    assert.equal(records[3].matchStatus, "inconsistent");
    assert.equal(records[4].matchStatus, "ambiguous");
  });

  it("flags a duplicate attempt-1 record for Admin; flags wrong semester instead of importing into it", async () => {
    const db = createSqlResultDb(() => Promise.resolve(sql));
    await pg.exec(
      `insert into result_uploads(id,uploaded_by,original_filename,storage_key,academic_session_id,status)
       values('ru1','admin-1','result.pdf','results/ru1.pdf','as1','published');
       insert into result_records(id,result_upload_id,student_user_id,student_id_raw,course_id,semester_id,academic_session_id,attempt_no,letter_grade,grade_point,credit,status)
       values('rr1','ru1','stu-1','222-115-068','c1','sem1','as1',1,'A-','3.5','1.5','regular')`,
    );
    const { records, summary } = await matchResultRecords(
      [record()],
      db,
      { semesterId: "sem1", academicSessionId: "as1", expectedSemesterName: "3rd year 1st term", targetSemesterName: "3rd year 1st term" },
    );
    assert.equal(summary.duplicate, 1);
    assert.equal(records[0].matchStatus, "duplicate");
    const wrong = await matchResultRecords(
      [record()],
      db,
      { semesterId: "sem1", academicSessionId: "as1", expectedSemesterName: "3rd year 1st term", targetSemesterName: "2nd year 1st term" },
    );
    assert.equal(wrong.summary.wrongSemester, 1);
    assert.equal(wrong.records[0].matchStatus, "wrong_semester");
  });
});

describe("CGPA (synthetic)", () => {
  it("absent policy uses the standard 4.00 scale; malformed configured policy fails closed", () => {
    const empty = parsePolicies([]);
    assert.deepEqual(empty.missing, []);
    assert.equal(empty.usingStandardDefaults, true);
    assert.ok(empty.gradingScale);
    assert.equal(empty.gradingScale.retake, "latest");
    assert.deepEqual(
      empty.gradingScale.scale.map((e) => [e.grade, e.point]),
      [["A+", 4], ["A", 3.75], ["A-", 3.5], ["B+", 3.25], ["B", 3], ["B-", 2.75], ["C+", 2.5], ["C", 2.25], ["D", 2], ["F", 0]],
    );
    const malformed = parsePolicies([{ key: "grading_scale", value: { scale: [] } }]);
    assert.equal(malformed.gradingScale, null);
    assert.ok(malformed.missing.some((m) => m.startsWith("grading_scale")));
    assert.throws(
      () => computeCgpa([{ studentUserId: "u", courseId: "c", credit: 3, letterGrade: "A", gradePoint: 3.75, attemptNo: 1 }], malformed.gradingScale as never),
      /malformed/,
    );
  });

  it("F counts as attempted credit (0 points) but NOT completed credit", () => {
    const r = computeCgpa(
      [
        { studentUserId: "u", courseId: "c1", credit: 3, letterGrade: "A", gradePoint: 3.75, attemptNo: 1 },
        { studentUserId: "u", courseId: "c2", credit: 1.5, letterGrade: "F", gradePoint: 0, attemptNo: 1 },
      ],
      TEST_POLICY,
    );
    assert.equal(r.creditsAttempted, 4.5);
    assert.equal(r.creditsCompleted, 3);
    assert.equal(r.failedCredits, 1.5);
    assert.equal(r.totalPoints, 11.25);
    assert.equal(r.gpa, 2.5);
    assert.equal(r.cgpa, 2.5);
  });

  it("retake selection follows the policy (latest vs best)", () => {
    const rows = [
      { studentUserId: "u", courseId: "c1", credit: 3, letterGrade: "F", gradePoint: 0, attemptNo: 1 },
      { studentUserId: "u", courseId: "c1", credit: 3, letterGrade: "B", gradePoint: 3, attemptNo: 2 },
    ];
    const latest = computeCgpa(rows, TEST_POLICY);
    assert.equal(latest.countedAttempts, 1);
    assert.equal(latest.gpa, 3);
    assert.equal(latest.creditsCompleted, 3);
    const best = computeCgpa(rows, { ...TEST_POLICY, retake: "best" });
    assert.equal(best.gpa, 3);
    const bestLower = computeCgpa(
      [
        { studentUserId: "u", courseId: "c1", credit: 3, letterGrade: "B", gradePoint: 3, attemptNo: 1 },
        { studentUserId: "u", courseId: "c1", credit: 3, letterGrade: "C", gradePoint: 2.25, attemptNo: 2 },
      ],
      { ...TEST_POLICY, retake: "best" },
    );
    assert.equal(bestLower.gpa, 3);
    const latestLower = computeCgpa(
      [
        { studentUserId: "u", courseId: "c1", credit: 3, letterGrade: "B", gradePoint: 3, attemptNo: 1 },
        { studentUserId: "u", courseId: "c1", credit: 3, letterGrade: "C", gradePoint: 2.25, attemptNo: 2 },
      ],
      TEST_POLICY,
    );
    assert.equal(latestLower.gpa, 2.25);
  });
});
