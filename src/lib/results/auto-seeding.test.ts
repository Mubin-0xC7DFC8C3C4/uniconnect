/**
 * Result auto-seeding (owner directives 2026-12-12):
 * - courses auto-create from the result PDF (guarded; reference
 *   sheet official codes/titles only; never overwrite existing);
 * - records match by Student ID against ACTIVE profiles only, with
 *   the status precedence missing_field > wrong_semester >
 *   inconsistent > ambiguous > invalid_course > duplicate >
 *   unknown_student > matched, ids filled whenever exactly one
 *   candidate resolves, non-matched parked at attempt >= 1001;
 * - unregistered students' records stay pending/invisible and
 *   auto-link on activation (publishing immediately when the
 *   upload is already published); ambiguous/inconsistent/duplicate
 *   are never auto-linked; auto-link is idempotent;
 * - partial + delta publish: only matched publish, pending never
 *   blocks, ALREADY_PUBLISHED only when nothing is ready;
 * - generalised "Re-match pending" seeds an existing upload
 *   (877-shaped fixture) without re-upload/re-OCR;
 * - CGPA on the standard 4.00 scale: F in the denominator,
 *   retake/supplementary updates the effective result, finalize
 *   unblocked, unknown-credit courses excluded and counted.
 *
 * All data is synthetic (*.e2e-test.example). No production data,
 * no real marks are published anywhere.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import type { DbPort } from "../registration/register.server.ts";
import {
  findOrCreateCourse,
  findOrCreateCourses,
} from "../academic/course.server.ts";
import {
  createSqlResultDb,
  matchResultRecords,
  type ResultDb,
} from "./match.server.ts";
import type { ExtractedResultRecord } from "./extract.server.ts";
import { linkPendingResultsForStudent } from "./auto-link.server.ts";
import {
  createResultUploadImpl,
  finalizeCgpaImpl,
  getResultUploadImpl,
  publishResultsImpl,
  rematchPendingRecordsImpl,
  runResultExtraction,
  type ResultStorage,
} from "./admin.server.ts";
import { getMyResultsImpl } from "./student.server.ts";

const ADMIN = "admin-1";
let t: TestPglite;
let db: DbPort;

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
      ('${ADMIN}','Admin','admin@e2e-test.example', true),
      ('stu-a','Student A','a@e2e-test.example', true),
      ('stu-b','Student B','b@e2e-test.example', true),
      ('stu-pending','Student Pending','p@e2e-test.example', false);
    insert into admin_roles(user_id, role, university) values ('${ADMIN}','platform_admin', null);
    insert into student_profiles(user_id, full_name, phone, personal_email, university, department, batch, student_id, status)
      values ('stu-a','Student A','01000000001','a@e2e-test.example','Metropolitan University','CSE','60','232-115-001','active'),
             ('stu-b','Student B','01000000002','b@e2e-test.example','Metropolitan University','CSE','60','232-115-002','active'),
             ('stu-pending','Student Pending','01000000003','p@e2e-test.example','Metropolitan University','CSE','60','232-115-003','pending_review');
    insert into departments(id, name, code) values ('d1','CSE','CSE');
    insert into academic_sessions(id, name, term, year, status) values ('as1','Spring 2026','Spring',2026,'active');
    insert into semesters(id, academic_session_id, name, year_no, term_no) values ('sem1','as1','3rd year 1st term',3,1);
  `);
}

function fakeStorage(): ResultStorage {
  return {
    put: async () => undefined,
    get: async () => ({
      body: new Uint8Array(Buffer.from("%PDF-1.4 fake")),
      contentType: "application/pdf",
    }),
  };
}

async function makeUpload(status = "extracted"): Promise<string> {
  const { uploadId } = await createResultUploadImpl(
    ADMIN,
    { filename: "r.pdf", base64: Buffer.from("%PDF-1.4 fake").toString("base64") },
    { db, storage: fakeStorage() },
  );
  await t.pg.exec(
    `update result_uploads set academic_session_id = 'as1', semester_id = 'sem1', status = '${status}' where id = '${uploadId}'`,
  );
  return uploadId;
}

interface RecOpts {
  id: string;
  student?: string | null;
  raw: string;
  course?: string | null;
  code?: string;
  title?: string;
  grade?: string | null;
  point?: string | null;
  status?: string;
  matchStatus?: string;
  attempt?: number;
  published?: boolean;
  voided?: boolean;
}

async function insertRecord(uploadId: string, r: RecOpts): Promise<void> {
  await db.query(
    `insert into result_records(id, result_upload_id, student_user_id, student_id_raw, course_id,
       course_code_raw, course_title_raw, letter_grade, grade_point, status, semester_id,
       academic_session_id, attempt_no, match_status, is_published, published_at, is_voided)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'sem1','as1',$11,$12,$13,$14,$15)`,
    [
      r.id,
      uploadId,
      r.student ?? null,
      r.raw,
      r.course ?? null,
      r.code ?? "CSE-134",
      r.title ?? "Data Structure Lab",
      r.grade === undefined ? "A-" : r.grade,
      r.point === undefined ? "3.5" : r.point,
      r.status ?? "regular",
      r.attempt ?? 1001,
      r.matchStatus ?? "unknown_student",
      r.published ?? false,
      r.published ? new Date().toISOString() : null,
      r.voided ?? false,
    ],
  );
}

async function recordRow(id: string) {
  const rows = await db.query(
    `select student_user_id, course_id, credit, attempt_no, match_status, is_published, published_at
       from result_records where id = $1`,
    [id],
  );
  return rows[0];
}

function extracted(over: Partial<ExtractedResultRecord> = {}): ExtractedResultRecord {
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

describe("course auto-create guards", () => {
  beforeEach(seed);

  it("reference sheet: official title/type seeded, lab credit 1.5, short-form/department null; non-listed code refused", async () => {
    const created = await findOrCreateCourse(
      db,
      { code: "cse-134", title: "Garbled OCR Title" },
      { referenceExamination: true },
    );
    assert.equal(created?.created, true);
    assert.equal(created?.code, "CSE-134");
    assert.equal(created?.title, "Data Structure Lab");
    assert.equal(Number(created?.credit), 1.5, "owner credit rule: lab 1.5");
    const row = await db.query(
      `select type, short_form, department_id from courses where code = 'CSE-134'`,
    );
    assert.equal(row[0].type, "lab");
    assert.equal(row[0].short_form, null);
    assert.equal(row[0].department_id, null);
    // A misread code on the reference sheet stays invalid_course.
    const refused = await findOrCreateCourse(
      db,
      { code: "CSE-999", title: "Invented Course" },
      { referenceExamination: true },
    );
    assert.equal(refused, null);
    await t.pg.close();
  });

  it("non-reference: printed title required, code shape enforced, existing course never overwritten", async () => {
    assert.equal(
      await findOrCreateCourse(db, { code: "CSE-421", title: "  " }),
      null,
      "no title, no creation",
    );
    assert.equal(
      await findOrCreateCourse(db, { code: "CSE421", title: "AI" }),
      null,
      "bad code shape refused",
    );
    assert.equal(
      await findOrCreateCourse(db, { code: "TOOLONG-421", title: "AI" }),
      null,
    );
    const created = await findOrCreateCourse(db, {
      code: " cse-421 ",
      title: "Artificial   Intelligence",
    });
    assert.equal(created?.created, true);
    assert.equal(created?.code, "CSE-421");
    assert.equal(created?.title, "Artificial Intelligence");
    // Admin configures credit/short form/department; a later sheet
    // must never overwrite any of it.
    await t.pg.exec(
      `update courses set credit = 3, short_form = 'AI', department_id = 'd1', title = 'AI (Admin title)' where code = 'CSE-421'`,
    );
    const again = await findOrCreateCourse(db, {
      code: "CSE-421",
      title: "Artificial Intelligence",
    });
    assert.equal(again?.created, false);
    assert.equal(again?.title, "AI (Admin title)");
    assert.equal(Number(again?.credit), 3);
    const row = await db.query(
      `select short_form, department_id from courses where code = 'CSE-421'`,
    );
    assert.equal(row[0].short_form, "AI");
    assert.equal(row[0].department_id, "d1");
    await t.pg.close();
  });

  it("owner credit rule: even partner of an odd same-title course is the lab (batch context)", async () => {
    // The sheet prints both titles without a Lab word, and the even
    // course is seeded first: batch context must still pair them.
    const { created } = await findOrCreateCourses(db, [
      { code: "CSE-422", title: "Artificial Intelligence" },
      { code: "CSE-421", title: "Artificial Intelligence" },
      { code: "CSE-423", title: "Machine Learning" },
    ]);
    assert.equal(created.length, 3);
    const rows = await db.query(
      `select code, credit, type from courses order by code`,
    );
    assert.deepEqual(
      rows.map((r) => [r.code, Number(r.credit), r.type]),
      [
        ["CSE-421", 3, "theory"],
        ["CSE-422", 1.5, "lab"],
        ["CSE-423", 3, "theory"],
      ],
    );
    await t.pg.close();
  });

  it("owner credit rule: partner already in the database pairs a later even course", async () => {
    const theory = await findOrCreateCourse(db, {
      code: "CSE-421",
      title: "Artificial Intelligence",
    });
    assert.equal(Number(theory?.credit), 3);
    // Seeded alone in a later batch: the DB partner lookup pairs it.
    const lab = await findOrCreateCourse(db, {
      code: "CSE-422",
      title: "Artificial Intelligence",
    });
    assert.equal(Number(lab?.credit), 1.5);
    const row = await db.query(
      `select type from courses where code = 'CSE-422'`,
    );
    assert.equal(row[0].type, "lab");
    await t.pg.close();
  });

  it("owner credit rule: an Admin-set credit is never overwritten by re-seeding", async () => {
    const created = await findOrCreateCourse(db, {
      code: "CSE-424",
      title: "Artificial Intelligence Lab",
    });
    assert.equal(Number(created?.credit), 1.5);
    // Admin deliberately sets a different credit; a later sheet
    // naming the same course must leave it exactly as set.
    await t.pg.exec(`update courses set credit = 2.5 where code = 'CSE-424'`);
    const again = await findOrCreateCourse(db, {
      code: "CSE-424",
      title: "Artificial Intelligence Lab",
    });
    assert.equal(again?.created, false);
    assert.equal(Number(again?.credit), 2.5);
    await t.pg.close();
  });
});

describe("matcher precedence + active-only", () => {
  beforeEach(seed);

  it("precedence matrix: highest problem wins, ids filled whenever exactly one candidate", async () => {
    const fake: ResultDb = {
      findStudentsByStudentId: async (id) => {
        if (id.includes("001")) return [{ userId: "stu-a" }];
        if (id.includes("777")) return [{ userId: "stu-a" }, { userId: "stu-b" }];
        return [];
      },
      findCourseByCode: async (code) =>
        code.toUpperCase() === "CSE-134" ? { id: "c-134", credit: "1.5" } : null,
      existingAttempt: async () => false,
    };
    const opts = { semesterId: "sem1", academicSessionId: "as1" };
    const cases: [ExtractedResultRecord, string][] = [
      // missing_field > inconsistent
      [extracted({ courseCodeRaw: "", letterGrade: "A", gradePoint: "2" }), "missing_field"],
      // inconsistent > unknown_student (bad pair never auto-links later)
      [extracted({ studentIdRaw: "232-115-999", letterGrade: "A", gradePoint: "2" }), "inconsistent"],
      // inconsistent > ambiguous
      [extracted({ ambiguous: true, letterGrade: null, gradePoint: null }), "inconsistent"],
      // ambiguous > invalid_course
      [extracted({ ambiguous: true, courseCodeRaw: "XXX-999" }), "ambiguous"],
      // ambiguous (two profiles) > invalid_course
      [extracted({ studentIdRaw: "232-115-777", courseCodeRaw: "XXX-999" }), "ambiguous"],
      // invalid_course > unknown_student
      [extracted({ studentIdRaw: "232-115-999", courseCodeRaw: "XXX-999" }), "invalid_course"],
      // unknown_student alone
      [extracted({ studentIdRaw: "232-115-999" }), "unknown_student"],
      // clean
      [extracted(), "matched"],
    ];
    for (const [rec, expected] of cases) {
      const { records } = await matchResultRecords([rec], fake, opts);
      assert.equal(records[0].matchStatus, expected, JSON.stringify(rec));
    }
    // wrong_semester > inconsistent
    const wrong = await matchResultRecords(
      [extracted({ letterGrade: "A", gradePoint: "2" })],
      fake,
      { ...opts, expectedSemesterName: "3rd year 1st term", targetSemesterName: "2nd year 1st term" },
    );
    assert.equal(wrong.records[0].matchStatus, "wrong_semester");
    // Id filling: unknown student still carries the course;
    // invalid course still carries the student; two profiles fill neither student.
    const unknown = await matchResultRecords([extracted({ studentIdRaw: "232-115-999" })], fake, opts);
    assert.equal(unknown.records[0].studentUserId, null);
    assert.equal(unknown.records[0].courseId, "c-134");
    const invalid = await matchResultRecords([extracted({ courseCodeRaw: "XXX-999" })], fake, opts);
    assert.equal(invalid.records[0].studentUserId, "stu-a");
    assert.equal(invalid.records[0].courseId, null);
    const twoProfiles = await matchResultRecords([extracted({ studentIdRaw: "232-115-777" })], fake, opts);
    assert.equal(twoProfiles.records[0].studentUserId, null);
    assert.equal(twoProfiles.records[0].courseId, "c-134");
    await t.pg.close();
  });

  it("only ACTIVE profiles match: pending student stays unknown_student", async () => {
    await t.pg.exec(
      `insert into courses(id, code, title, credit) values ('c-134','CSE-134','Data Structure Lab',1.5)`,
    );
    const resultDb = createSqlResultDb(async () => t.sql);
    const { records, summary } = await matchResultRecords(
      [
        extracted(),
        extracted({ studentIdRaw: "232-115-003" }),
        extracted({ studentIdRaw: "232-115-999" }),
      ],
      resultDb,
      { semesterId: "sem1", academicSessionId: "as1" },
    );
    assert.equal(summary.matched, 1);
    assert.equal(summary.unknownStudent, 2);
    assert.equal(records[1].matchStatus, "unknown_student");
    assert.equal(records[1].courseId, "c-134");
    await t.pg.close();
  });
});

describe("extraction auto-seeding", () => {
  beforeEach(seed);

  it("seeds page courses before matching, parks pending >= 1001, audits creations", async () => {
    const uploadId = await makeUpload("uploaded");
    await runResultExtraction(uploadId, {
      db,
      storage: fakeStorage(),
      resultDb: createSqlResultDb(async () => t.sql),
      extractResult: async () => ({
        header: {
          examination: "Spring Term Final Examination - 2026",
          programme: "BSc CSE",
          yearTerm: "3rd year 1st term",
          batch: "60th",
          academicYear: "Spring 2024",
          printedOn: null,
          pageCount: 1,
        },
        courses: [
          { code: "CSE-134", title: "Data Structure Lab" },
          { code: "CSE-999", title: "Misread Course" },
        ],
        records: [
          extracted(),
          extracted({ studentIdRaw: "232-115-999" }),
          extracted({ courseCodeRaw: "CSE-999", courseTitleRaw: "Misread Course" }),
        ],
        pagesProcessed: [1],
        warnings: [],
      }),
    });
    const preview = await getResultUploadImpl(ADMIN, uploadId, { db });
    assert.equal(preview.validation.matched, 1);
    assert.equal(preview.validation.unknownStudent, 1);
    assert.equal(preview.validation.invalidCourse, 1);
    const unknown = preview.records.find((r) => r.matchStatus === "unknown_student");
    assert.ok(unknown && unknown.attemptNo >= 1001, "pending parked >= 1001");
    const invalid = preview.records.find((r) => r.matchStatus === "invalid_course");
    assert.ok(invalid && invalid.attemptNo >= 1001);
    assert.equal(invalid?.studentUserId, "stu-a", "student id filled on invalid_course");
    const courses = await db.query(`select code, title from courses order by code`);
    assert.deepEqual(
      courses.map((c) => [c.code, c.title]),
      [["CSE-134", "Data Structure Lab"]],
      "only the official reference course was created",
    );
    const audit = await db.query(
      `select metadata from audit_logs where action = 'results.courses_auto_created' and target_id = $1`,
      [uploadId],
    );
    assert.equal(audit.length, 1);
    assert.deepEqual(
      (audit[0].metadata as { codes: string[] }).codes,
      ["CSE-134"],
    );
    assert.deepEqual(preview.upload.summary.coursesAutoCreated, ["CSE-134"]);
    await t.pg.close();
  });
});

describe("auto-link on activation", () => {
  beforeEach(seed);

  it("links pending records pre-publish (ready) and post-publish (published); ambiguous/inconsistent/duplicate untouched; idempotent", async () => {
    await t.pg.exec(
      `insert into courses(id, code, title, credit) values ('c-134','CSE-134','Data Structure Lab',1.5),
         ('c-238','CSE-238','Microprocessor and Interfacing Lab',1.5)`,
    );
    const extractedUpload = await makeUpload("extracted");
    const publishedUpload = await makeUpload("published");
    // stu-pending (232-115-003) has pending records on both uploads,
    // plus records that must never auto-link.
    await insertRecord(extractedUpload, { id: "r-pre", raw: "232-115-003", course: "c-134", attempt: 1001 });
    await insertRecord(publishedUpload, {
      id: "r-post", raw: "232115003", course: null, code: "CSE-238",
      title: "Microprocessor and Interfacing Lab", grade: "B", point: "3", attempt: 1002,
    });
    await insertRecord(publishedUpload, {
      id: "r-amb", raw: "232-115-003", course: "c-134", matchStatus: "ambiguous", attempt: 1003,
    });
    await insertRecord(publishedUpload, {
      id: "r-inc", raw: "232-115-003", course: "c-238", code: "CSE-238",
      grade: "A", point: "2", matchStatus: "inconsistent", attempt: 1004,
    });
    await insertRecord(publishedUpload, {
      id: "r-dup", raw: "232-115-003", course: "c-134", matchStatus: "duplicate", attempt: 1005,
    });
    // Not active yet: no linking.
    const before = await tx((txDb) => linkPendingResultsForStudent(txDb, "stu-pending"));
    assert.equal(before.considered, 0);
    // Activation flips the profile, then auto-link runs (same tx in
    // production; mirrored here).
    await t.pg.exec(`update student_profiles set status = 'active' where user_id = 'stu-pending'`);
    const summary = await tx((txDb) => linkPendingResultsForStudent(txDb, "stu-pending"));
    assert.equal(summary.considered, 2);
    assert.equal(summary.linked, 2);
    assert.equal(summary.published, 1);
    const pre = await recordRow("r-pre");
    assert.equal(pre.match_status, "matched");
    assert.equal(pre.student_user_id, "stu-pending");
    assert.equal(Number(pre.attempt_no), 1);
    assert.equal(pre.is_published, false, "extracted upload: ready, not published");
    const post = await recordRow("r-post");
    assert.equal(post.match_status, "matched");
    assert.equal(post.course_id, "c-238", "course resolved from raw code");
    assert.equal(post.is_published, true, "published upload: published immediately");
    assert.ok(post.published_at);
    for (const id of ["r-amb", "r-inc", "r-dup"]) {
      const row = await recordRow(id);
      assert.equal(row.student_user_id, null, `${id} untouched`);
      assert.equal(row.is_published, false);
    }
    // Idempotent: second call considers nothing.
    const again = await tx((txDb) => linkPendingResultsForStudent(txDb, "stu-pending"));
    assert.equal(again.considered, 0);
    // Audit carries counts only.
    const audit = await db.query(
      `select metadata from audit_logs where action = 'results.auto_linked'`,
    );
    assert.equal(audit.length, 1);
    assert.equal((audit[0].metadata as { linked: number }).linked, 2);
    await t.pg.close();
  });

  it("bad grade pair becomes inconsistent (never links); identity collision parks duplicate", async () => {
    await t.pg.exec(
      `insert into courses(id, code, title, credit) values ('c-134','CSE-134','Data Structure Lab',1.5)`,
    );
    const up = await makeUpload("published");
    await insertRecord(up, {
      id: "r-bad", raw: "232-115-001", course: "c-134", grade: "A", point: "2", attempt: 1001,
    });
    // stu-a already has a published attempt 1 for CSE-134; a second
    // pending copy must park as duplicate, never replace it.
    await insertRecord(up, {
      id: "r-live", student: "stu-a", raw: "232-115-001", course: "c-134",
      matchStatus: "matched", attempt: 1, published: true,
    });
    await insertRecord(up, {
      id: "r-collide", raw: "232-115-001", course: "c-134", grade: "B", point: "3", attempt: 1002,
    });
    const summary = await tx((txDb) => linkPendingResultsForStudent(txDb, "stu-a"));
    assert.equal(summary.considered, 2);
    assert.equal(summary.linked, 0);
    assert.equal(summary.inconsistent, 1);
    assert.equal(summary.duplicates, 1);
    const bad = await recordRow("r-bad");
    assert.equal(bad.match_status, "inconsistent");
    assert.equal(bad.is_published, false);
    assert.ok(Number(bad.attempt_no) >= 1001);
    const collide = await recordRow("r-collide");
    assert.equal(collide.match_status, "duplicate");
    assert.equal(Number(collide.attempt_no), 2);
    assert.equal(collide.is_published, false);
    await t.pg.close();
  });
});

describe("partial + delta publish", () => {
  beforeEach(seed);

  it("publishes only matched, pending stays invisible, delta releases newly matched", async () => {
    await t.pg.exec(
      `insert into courses(id, code, title, credit) values ('c-134','CSE-134','Data Structure Lab',1.5)`,
    );
    const up = await makeUpload("extracted");
    await insertRecord(up, {
      id: "r-ok", student: "stu-a", raw: "232-115-001", course: "c-134",
      matchStatus: "matched", attempt: 1,
    });
    await insertRecord(up, { id: "r-unknown", raw: "232-115-003", course: "c-134", attempt: 1001 });
    await insertRecord(up, {
      id: "r-amb", student: "stu-b", raw: "232-115-002", course: "c-134",
      matchStatus: "ambiguous", attempt: 1002,
    });
    const first = await publishResultsImpl(ADMIN, up, { db, tx });
    assert.equal(first.published, 1);
    assert.equal(first.accounting.published, 1);
    assert.equal(first.accounting.pendingUnknownStudent, 1);
    assert.equal(first.accounting.pendingAmbiguous, 1);
    assert.equal((await recordRow("r-unknown")).is_published, false);
    assert.equal((await recordRow("r-amb")).is_published, false);
    // Student activates -> auto-link publishes immediately (upload
    // already published), so no delta is needed for them; the
    // ambiguous record still blocks nothing and stays pending.
    await t.pg.exec(`update student_profiles set status = 'active' where user_id = 'stu-pending'`);
    await tx((txDb) => linkPendingResultsForStudent(txDb, "stu-pending"));
    assert.equal((await recordRow("r-unknown")).is_published, true);
    await assert.rejects(publishResultsImpl(ADMIN, up, { db, tx }), /ALREADY_PUBLISHED/);
    await t.pg.close();
  });
});

describe("generalised re-match pending (877-shaped)", () => {
  beforeEach(seed);

  it("seeds courses, links active students, fills inconsistent ids, leaves ambiguous alone", async () => {
    // 877-shaped proportions, scaled down: mostly unknown_student
    // with no course rows at all (pre-auto-seeding extraction),
    // some invalid_course, some inconsistent, one ambiguous.
    const up = await makeUpload("extracted");
    await db.query(
      `update result_uploads set extraction_summary = $1::jsonb where id = $2`,
      [
        JSON.stringify({
          header: {
            examination: "Spring Term Final Examination - 2026",
            yearTerm: "3rd year 1st term",
          },
        }),
        up,
      ],
    );
    let n = 0;
    const park = () => 1001 + n++;
    // 40 unknown students across two reference courses (course_id null).
    for (let i = 0; i < 40; i++) {
      await insertRecord(up, {
        id: `u-${i}`,
        raw: `232-115-${100 + i}`,
        course: null,
        code: i % 2 === 0 ? "CSE-134" : "CSE-238",
        title: i % 2 === 0 ? "Data Structure Lab" : "Microprocessor and Interfacing Lab",
        attempt: park(),
      });
    }
    // Two of the unknown IDs belong to active students.
    await insertRecord(up, { id: "u-active-a", raw: "232-115-001", course: null, attempt: park() });
    await insertRecord(up, {
      id: "u-active-b", raw: "232-115-002", course: null, code: "CSE-238",
      title: "Microprocessor and Interfacing Lab", grade: "B", point: "3", attempt: park(),
    });
    // Invalid course on the reference sheet (misread code) + a
    // well-formed reference code whose course was never created.
    await insertRecord(up, {
      id: "inv-bad", student: "stu-a", raw: "232-115-001", course: null,
      code: "CSE-999", title: "Misread", matchStatus: "invalid_course", attempt: park(),
    });
    await insertRecord(up, {
      id: "inv-seed", student: "stu-b", raw: "232-115-002", course: null,
      code: "MAT-235", title: "Numerical Methods", matchStatus: "invalid_course", attempt: park(),
    });
    // Inconsistent: ids get filled, status unchanged.
    await insertRecord(up, {
      id: "inc-1", raw: "232-115-001", course: null, grade: "A", point: "2",
      matchStatus: "inconsistent", attempt: park(),
    });
    // Ambiguous: never touched.
    await insertRecord(up, {
      id: "amb-1", raw: "232-115-001", course: null,
      matchStatus: "ambiguous", attempt: park(),
    });
    // Voided pending: preserved, never touched.
    await insertRecord(up, {
      id: "void-1", raw: "232-115-001", course: null, voided: true, attempt: park(),
    });

    const summary = await rematchPendingRecordsImpl(ADMIN, { uploadId: up }, { db, tx });
    assert.equal(summary.matched, 3, "two active unknowns + seeded invalid course");
    assert.equal(summary.unknownStudent, 40);
    assert.equal(summary.invalidCourse, 1, "CSE-999 stays invalid on the reference sheet");
    assert.equal(summary.inconsistent, 1);
    assert.ok(summary.idsFilled >= 1);
    assert.deepEqual(
      [...summary.coursesCreated].sort(),
      ["CSE-134", "CSE-238", "MAT-235"],
    );
    const inc = await recordRow("inc-1");
    assert.equal(inc.match_status, "inconsistent");
    assert.equal(inc.student_user_id, "stu-a");
    assert.ok(inc.course_id, "course id filled on inconsistent");
    const amb = await recordRow("amb-1");
    assert.equal(amb.match_status, "ambiguous");
    assert.equal(amb.student_user_id, null);
    assert.equal(amb.course_id, null);
    const preview = await getResultUploadImpl(ADMIN, up, { db });
    assert.equal(preview.accounting.ready, 3);
    assert.equal(preview.accounting.publishable, true);
    // Partial publish releases the 3 matched; 40 unknown stay pending.
    const published = await publishResultsImpl(ADMIN, up, { db, tx });
    assert.equal(published.published, 3);
    assert.equal(published.accounting.pendingUnknownStudent, 40);
    await t.pg.close();
  });
});

describe("CGPA standard scale", () => {
  beforeEach(seed);

  it("finalize unblocked, F in denominator, retake updates effective, unknown credit excluded+counted", async () => {
    await t.pg.exec(
      `insert into courses(id, code, title, credit) values
         ('c-134','CSE-134','Data Structure Lab',1.5),
         ('c-238','CSE-238','Microprocessor and Interfacing Lab',1.5),
         ('c-nocredit','MAT-235','Numerical Methods',null)`,
    );
    const up = await makeUpload("published");
    // Regular F then Retake B for CSE-134 (effective = B);
    // F for CSE-238 (denominator, 0 points); unknown-credit A+.
    await insertRecord(up, {
      id: "g-1", student: "stu-a", raw: "232-115-001", course: "c-134",
      grade: "F", point: "0", matchStatus: "matched", attempt: 1, published: true,
    });
    await insertRecord(up, {
      id: "g-2", student: "stu-a", raw: "232-115-001", course: "c-134",
      grade: "B", point: "3", status: "retake", matchStatus: "matched", attempt: 1, published: true,
    });
    await insertRecord(up, {
      id: "g-3", student: "stu-a", raw: "232-115-001", course: "c-238", code: "CSE-238",
      title: "Microprocessor and Interfacing Lab", grade: "F", point: "0",
      matchStatus: "matched", attempt: 1, published: true,
    });
    await insertRecord(up, {
      id: "g-4", student: "stu-a", raw: "232-115-001", course: "c-nocredit", code: "MAT-235",
      title: "Numerical Methods", grade: "A+", point: "4",
      matchStatus: "matched", attempt: 1, published: true,
    });
    const fin = await finalizeCgpaImpl(
      ADMIN,
      { academicSessionId: "as1", semesterId: "sem1" },
      { db },
    );
    assert.equal(fin.finalized, 1);
    assert.equal(fin.skippedNoCredit, 1);
    const rows = await db.query(
      `select gpa, credits_attempted, credits_completed from cgpa_records where student_user_id = 'stu-a'`,
    );
    // Effective: B (3.00x1.5) + F (0x1.5) over 3 attempted = 1.50.
    assert.equal(Number(rows[0].gpa), 1.5);
    assert.equal(Number(rows[0].credits_attempted), 3);
    assert.equal(Number(rows[0].credits_completed), 1.5);
    const mine = await getMyResultsImpl("stu-a", { db });
    assert.equal(mine.overallCgpa, 1.5);
    assert.match(mine.cgpaNote ?? "", /Calculated on standard 4\.00 scale/);
    assert.match(mine.cgpaNote ?? "", /1 course excluded — credit not set yet/);
    // History preserved: all four attempts still visible.
    assert.equal(mine.semesters[0].records.length, 4);
    await t.pg.close();
  });
});
