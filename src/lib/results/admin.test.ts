/**
 * Result Admin + student results tests (Phase 2 Stage B).
 *
 * The extraction test runs against the REAL supplied Result PDF, PAGE 1
 * ONLY, and is skipped gracefully if the file is absent. Extraction now
 * runs in-process via tesseract.js (WASM) — no native `tesseract`
 * binary is needed — and the shared OCR worker is terminated in the
 * `after` hook below so the test process can exit (see
 * `src/lib/results/ocr.server.ts`).
 * All other tests use synthetic data on a fresh PGLite DB. The real
 * application c25b3803 is never referenced.
 */
import { describe, it, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import { terminateOcrWorker } from "./ocr.server.ts";
import type { DbPort } from "../registration/register.server.ts";
import { createSqlResultDb } from "./match.server.ts";
import {
  correctResultRecordImpl,
  createResultUploadImpl,
  finalizeCgpaImpl,
  getResultUploadImpl,
  publishResultsImpl,
  runResultExtraction,
  voidResultRecordImpl,
  type ResultStorage,
} from "./admin.server.ts";
import { getMyResultsImpl } from "./student.server.ts";

const RESULT_PDF = "/home/hatch/workspace/user/files/resultt.pdf";
const ADMIN = "admin-1";

let t: TestPglite;
let db: DbPort;

// The tesseract.js OCR worker (shared per process, see ocr.server.ts)
// keeps the event loop alive; terminate it once all tests in this file
// are done so the test process can exit.
after(async () => {
  await terminateOcrWorker();
});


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
      ('${ADMIN}','Admin','admin@e2e-test.example', true),
      ('stu-a','Student A','a@e2e-test.example', true),
      ('stu-b','Student B','b@e2e-test.example', true);
    insert into admin_roles(user_id, role, university) values ('${ADMIN}','platform_admin', null);
    insert into student_profiles(user_id, full_name, phone, personal_email, university, department, batch, student_id, status)
      values ('stu-a','Student A','01000000001','a@e2e-test.example','Metropolitan University','CSE','60','232-115-001','active'),
             ('stu-b','Student B','01000000002','b@e2e-test.example','Metropolitan University','CSE','60','232-115-002','active');
    insert into departments(id, name, code) values ('d1','CSE','CSE');
    insert into programs(id, department_id, name, code) values ('p1','d1','BSc CSE','BSC-CSE');
    insert into batches(id, program_id, batch_no, name) values ('b60','p1',60,'60th');
    insert into academic_sessions(id, name, term, year, status) values ('as1','Spring 2026','Spring',2026,'active');
    insert into semesters(id, academic_session_id, name, year_no, term_no) values ('sem1','as1','3rd year 1st term',3,1);
    insert into courses(id, code, title, short_form, credit) values
      ('c-134','CSE-134','Data Structure Lab','DSP',1.5),
      ('c-238','CSE-238','Microprocessor and Interfacing Lab','MPL',1.5);
  `);
}

function fakeStorage(pdf: Buffer): ResultStorage {
  return {
    put: async () => undefined,
    get: async () => ({ body: new Uint8Array(pdf), contentType: "application/pdf" }),
  };
}

describe("result admin against the real PDF (page 1 only)", () => {
  beforeEach(seed);

  it("extracts page 1, seeds courses, flags pending records, and blocks publishing with zero ready", { timeout: 300000 }, async (tt) => {
    if (!existsSync(RESULT_PDF)) {
      tt.skip("real Result PDF not present");
      return;
    }
    const pdf = readFileSync(RESULT_PDF);
    const { uploadId } = await createResultUploadImpl(
      ADMIN,
      { filename: "result.pdf", base64: pdf.toString("base64") },
      { db, storage: fakeStorage(pdf) },
    );
    // Page 1 only: run the real extractor directly for a bounded test.
    const { extractResultPdf } = await import("./extract.server.ts");
    const { matchResultRecords } = await import("./match.server.ts");
    const first = await extractResultPdf(RESULT_PDF, { pages: [1] });
    // Extraction-level numbers are asserted as BOUNDS, not exact
    // counts: the OCR engine changed from the native `tesseract` binary
    // to in-process tesseract.js (WASM), which reads the same page
    // slightly differently (18 ambiguous on this machine vs 17 with the
    // native binary). What matters for this test is that records are
    // found, ambiguous ones are flagged (never silently accepted), and
    // the one unreadable grade is flagged — matching the extractor
    // owner's own bounds in `results.test.ts`.
    assert.ok(first.records.length >= 50, `only ${first.records.length} records`);
    const ambiguousCount = first.records.filter((r) => r.ambiguous).length;
    assert.ok(ambiguousCount >= 1 && ambiguousCount <= 20, `${ambiguousCount}/${first.records.length} records ambiguous`);
    const noGradeCount = first.records.filter((r) => r.letterGrade === null).length;
    assert.ok(noGradeCount <= 2, `${noGradeCount} records lack a letter grade`);
    // Store page 1 through the job path (fake extractor returns page 1
    // and reports a single-page document, so the job completes fast).
    await runResultExtraction(uploadId, {
      db,
      storage: fakeStorage(pdf),
      resultDb: createSqlResultDb(async () => t.sql),
      extractResult: async () => ({ ...first, header: { ...first.header, pageCount: 1 } }),
    });
    const preview = await getResultUploadImpl(ADMIN, uploadId, { db });
    // The session + semester are derived from inside the PDF (owner
    // ruling 2026-12-11): the real Spring 2026 result sheet links
    // the seeded as1 / sem1.
    assert.equal(preview.upload.academicSessionId, "as1");
    assert.equal(preview.upload.semesterId, "sem1");
    assert.equal(preview.records.length, first.records.length);
    // None of the page-1 roll numbers exist as active student
    // profiles in this empty test DB, so nothing matches: graded
    // records stay pending (unknown_student, or ambiguous when OCR
    // confidence was low — ambiguous outranks unknown_student) and
    // records with no valid grade pair stay inconsistent. Courses
    // printed on the page auto-created with official titles.
    assert.equal(preview.validation.matched, 0);
    assert.ok(preview.validation.unknownStudent > 0);
    assert.ok(preview.validation.inconsistent >= noGradeCount);
    assert.equal(
      preview.validation.unknownStudent +
        preview.validation.ambiguous +
        preview.validation.inconsistent,
      first.records.length,
    );
    assert.equal(preview.validation.publishable, false);
    const seeded = await t.sql.query<{ code: string; title: string; credit: string | null }>(
      `select code, title, credit from courses order by code`,
    );
    assert.ok(seeded.length >= 5, `expected page-1 courses seeded, got ${seeded.length}`);
    assert.ok(seeded.every((c) => c.title.length > 0));
    // Zero ready records: publish is blocked, nothing goes live.
    await assert.rejects(publishResultsImpl(ADMIN, uploadId, { db, tx }), /PUBLISH_BLOCKED/);
    // CGPA finalisation is no longer policy-blocked (standard
    // 4.00 scale); with nothing published it finalises nobody.
    const fin = await finalizeCgpaImpl(
      ADMIN,
      { academicSessionId: "as1", semesterId: "sem1" },
      { db },
    );
    assert.equal(fin.finalized, 0);
    await t.pg.close();
  });
});

describe("result correction, publish, retake and CGPA", () => {
  beforeEach(seed);

  async function syntheticUpload(): Promise<string> {
    const { uploadId } = await createResultUploadImpl(
      ADMIN,
      { filename: "r.pdf", base64: Buffer.from("%PDF-1.4 fake").toString("base64") },
      { db, storage: fakeStorage(Buffer.from("%PDF-1.4 fake")) },
    );
    // The upload's session + semester are set by extraction;
    // these tests bypass extraction, so they link them directly.
    await t.pg.exec(`update result_uploads set academic_session_id = 'as1', semester_id = 'sem1' where id = '${uploadId}'`);
    await t.pg.exec(`
      insert into result_records(id, result_upload_id, student_user_id, student_id_raw, course_id, course_code_raw, course_title_raw, credit, letter_grade, grade_point, status, semester_id, academic_session_id, attempt_no, ocr_confidence, match_status)
        values ('rr-1','${uploadId}','stu-a','232-115-001','c-134','CSE-134','Data Structure Lab',1.5,'A-','3.5','regular','sem1','as1',1,92,'matched'),
               ('rr-2','${uploadId}','stu-a','232-115-001','c-238','CSE-238','Microprocessor and Interfacing Lab',1.5,'F','0','regular','sem1','as1',1,95,'matched'),
               ('rr-3','${uploadId}',null,'232-115-999','c-134','CSE-134','Data Structure Lab',1.5,'B','3','regular','sem1','as1',1,40,'unknown_student');
    `);
    return uploadId;
  }

  it("partial publish releases matched records, unknown stays pending; delta publish after correction; retakes are new attempts", async () => {
    const uploadId = await syntheticUpload();
    const partial = await publishResultsImpl(ADMIN, uploadId, { db, tx });
    assert.equal(partial.published, 2);
    assert.equal(partial.accounting.published, 2);
    assert.equal(partial.accounting.pendingUnknownStudent, 1);
    const pendingRow = await t.sql.query<{ is_published: boolean }>(
      `select is_published from result_records where id = 'rr-3'`,
    );
    assert.equal(pendingRow[0].is_published, false, "unknown student stays unpublished/invisible");
    // Correct the unknown student ID to the real student's ID.
    const corrected = await correctResultRecordImpl(
      ADMIN,
      { recordId: "rr-3", studentIdRaw: "232-115-001", reason: "roll number misread" },
      { db, resultDb: createSqlResultDb(async () => t.sql) },
    );
    // rr-3 duplicates rr-1 (same student/course/semester/attempt 1).
    assert.equal(corrected.matchStatus, "duplicate");
    // Confirm it as a retake: a NEW attempt_no, never an overwrite.
    const retake = await correctResultRecordImpl(
      ADMIN,
      { recordId: "rr-3", confirmRetake: true, reason: "retake confirmed" },
      { db, resultDb: createSqlResultDb(async () => t.sql) },
    );
    assert.equal(retake.matchStatus, "matched");
    assert.equal(retake.attemptNo, 2);
    // Delta publish on the already-published upload releases the
    // newly matched retake only.
    const published = await publishResultsImpl(ADMIN, uploadId, { db, tx });
    assert.equal(published.published, 1);
    assert.equal(published.accounting.published, 3);
    const preview = await getResultUploadImpl(ADMIN, uploadId, { db });
    assert.ok(preview.records.every((r) => r.isPublished));
    assert.equal(preview.publications.length, 2);
    assert.equal(preview.publications[0].isCurrent, true);
    // Nothing newly matched: a further publish is ALREADY_PUBLISHED.
    await assert.rejects(publishResultsImpl(ADMIN, uploadId, { db, tx }), /ALREADY_PUBLISHED/);
    // Attempt 1 is still there: the retake never overwrote it.
    const attempts = await t.sql.query<{ attempt_no: number }>(
      `select attempt_no from result_records where student_user_id = 'stu-a' and course_id = 'c-134' order by attempt_no`,
    );
    assert.deepEqual(attempts.map((r) => r.attempt_no), [1, 2]);
    await t.pg.close();
  });

  it("a failed publication insert must not strand the session+semester with no current publication", async () => {
    const mkUpload = async (suffix: string, student: string, course: string, code: string, title: string): Promise<string> => {
      const { uploadId } = await createResultUploadImpl(
        ADMIN,
        { filename: "r.pdf", base64: Buffer.from("%PDF-1.4 fake").toString("base64") },
        { db, storage: fakeStorage(Buffer.from("%PDF-1.4 fake")) },
      );
      // The upload's session + semester are set by extraction;
      // these tests bypass extraction, so they link them directly.
      await t.pg.exec(`update result_uploads set academic_session_id = 'as1', semester_id = 'sem1' where id = '${uploadId}'`);
      await t.pg.exec(`
        insert into result_records(id, result_upload_id, student_user_id, student_id_raw, course_id, course_code_raw, course_title_raw, credit, letter_grade, grade_point, status, semester_id, academic_session_id, attempt_no, ocr_confidence, match_status)
          values ('rr-${suffix}','${uploadId}','${student}','232-115-00${suffix === "a" ? "1" : "2"}','${course}','${code}','${title}',1.5,'A-','3.5','regular','sem1','as1',1,92,'matched');
      `);
      return uploadId;
    };
    const a = await mkUpload("a", "stu-a", "c-134", "CSE-134", "Data Structure Lab");
    const b = await mkUpload("b", "stu-b", "c-238", "CSE-238", "Microprocessor and Interfacing Lab");
    await publishResultsImpl(ADMIN, a, { db, tx });
    // Fault injection: the second publish's publication insert fails,
    // as it would when a concurrent publish wins the race. The old
    // clear-then-insert sequence had already cleared the first
    // publication by then, stranding the session+semester with NO
    // current publication; the new insert-first sequence changes
    // nothing on failure.
    // Fault injection THROUGH the transaction runner (the publish
    // writes run inside tx now, so a wrapper around the outer db can
    // no longer see them): the second publish's publication insert
    // fails, as it would when a concurrent publish wins the race.
    // The whole write set must roll back — upload b stays
    // 'extracted', no publication row exists for b, b's records stay
    // unpublished, and the first publication stays current.
    const failingTx = async <T>(fn: (txDb: DbPort) => Promise<T>): Promise<T> => {
      return t.pg.transaction(async (txc) => {
        const txDb: DbPort = {
          query: async (text, params = []) => {
            if (text.includes("insert into result_publications")) {
              throw new Error("duplicate key value violates unique constraint");
            }
            return (await txc.query(text, params)).rows as Record<string, unknown>[];
          },
        };
        return fn(txDb);
      });
    };
    await assert.rejects(publishResultsImpl(ADMIN, b, { db, tx: failingTx }), /duplicate key/);
    const current = await t.sql.query<{ result_upload_id: string }>(
      `select result_upload_id from result_publications where academic_session_id = 'as1' and semester_id = 'sem1' and is_current`,
    );
    assert.equal(current.length, 1);
    assert.equal(current[0].result_upload_id, a);
    const rolledBack = await t.sql.query<{ status: string }>(
      `select status from result_uploads where id = $1`,
      [b],
    );
    assert.equal(rolledBack[0]?.status, "uploaded", "failed publish must not advance the upload status");
    const bPubs = await t.sql.query<{ n: number }>(
      `select count(*)::int as n from result_publications where result_upload_id = $1`,
      [b],
    );
    assert.equal(Number(bPubs[0]?.n), 0, "failed publish must leave no publication row");
    const bRecs = await t.sql.query<{ is_published: boolean }>(
      `select is_published from result_records where result_upload_id = $1`,
      [b],
    );
    assert.equal(bRecs[0]?.is_published, false, "failed publish must leave records unpublished");
    await t.pg.close();
  });

  it("CGPA finalises on the standard 4.00 scale with no configured policy; F excluded from completed credit", async () => {
    const uploadId = await syntheticUpload();
    await t.pg.exec(`delete from result_records where id = 'rr-3'`);
    await publishResultsImpl(ADMIN, uploadId, { db, tx });
    const done = await finalizeCgpaImpl(ADMIN, { academicSessionId: "as1", semesterId: "sem1" }, { db });
    assert.equal(done.finalized, 1);
    const rows = await t.sql.query<{ gpa: string; cgpa: string; credits_completed: string; credits_attempted: string }>(
      `select gpa, cgpa, credits_completed, credits_attempted from cgpa_records where student_user_id = 'stu-a'`,
    );
    assert.equal(rows.length, 1);
    // A- (3.5 x 1.5) + F (0 x 1.5) over 3 attempted credits = 1.75.
    assert.equal(Number(rows[0].gpa), 1.75);
    // Only the A- course counts as completed credit.
    assert.equal(Number(rows[0].credits_completed), 1.5);
    assert.equal(Number(rows[0].credits_attempted), 3);
    await t.pg.close();
  });
});

describe("student results access", () => {
  beforeEach(seed);

  it("serves only the student's own published records; another student gets none", async () => {
    const { uploadId } = await createResultUploadImpl(
      ADMIN,
      { filename: "r.pdf", base64: Buffer.from("%PDF-1.4 fake").toString("base64") },
      { db, storage: fakeStorage(Buffer.from("%PDF-1.4 fake")) },
    );
    // The upload's session + semester are set by extraction;
    // these tests bypass extraction, so they link them directly.
    await t.pg.exec(`update result_uploads set academic_session_id = 'as1', semester_id = 'sem1' where id = '${uploadId}'`);
    await t.pg.exec(`
      insert into result_records(id, result_upload_id, student_user_id, student_id_raw, course_id, course_code_raw, course_title_raw, credit, letter_grade, grade_point, status, semester_id, academic_session_id, attempt_no, match_status, is_published)
        values ('rr-1','${uploadId}','stu-a','232-115-001','c-134','CSE-134','Data Structure Lab',1.5,'A-','3.5','regular','sem1','as1',1,'matched',true),
               ('rr-2','${uploadId}','stu-a','232-115-001','c-238','CSE-238','Microprocessor and Interfacing Lab',1.5,'B','3','regular','sem1','as1',1,'matched',false);
      insert into result_publications(id, academic_session_id, semester_id, result_upload_id, is_current)
        values ('rp-1','as1','sem1','${uploadId}',true);
      update result_uploads set status = 'published' where id = '${uploadId}';
    `);
    const mine = await getMyResultsImpl("stu-a", { db });
    assert.equal(mine.semesters.length, 1);
    // Only the PUBLISHED record is visible; the unpublished one is not.
    assert.equal(mine.semesters[0].records.length, 1);
    assert.equal(mine.semesters[0].records[0].courseCode, "CSE-134");
    assert.equal(mine.semesters[0].records[0].letterGrade, "A-");
    // CGPA calculated on the standard 4.00 scale from the one
    // published record (A- = 3.50), labelled as calculated.
    assert.equal(mine.overallCgpa, 3.5);
    assert.equal(mine.cgpaBlockedReason, null);
    assert.equal(mine.cgpaNote, "Calculated on standard 4.00 scale");
    const other = await getMyResultsImpl("stu-b", { db });
    assert.equal(other.semesters.length, 0);
    assert.equal(other.overallCgpa, null);
    await t.pg.close();
  });
});

describe("publish completeness (Part 3)", () => {
  beforeEach(seed);

  /** Two matched records plus one unknown-student record (mirrors the earlier suite's helper). */
  async function syntheticUpload(): Promise<string> {
    const { uploadId } = await createResultUploadImpl(
      ADMIN,
      { filename: "r.pdf", base64: Buffer.from("%PDF-1.4 fake").toString("base64") },
      { db, storage: fakeStorage(Buffer.from("%PDF-1.4 fake")) },
    );
    await t.pg.exec(`update result_uploads set academic_session_id = 'as1', semester_id = 'sem1' where id = '${uploadId}'`);
    await t.pg.exec(`
      insert into result_records(id, result_upload_id, student_user_id, student_id_raw, course_id, course_code_raw, course_title_raw, credit, letter_grade, grade_point, status, semester_id, academic_session_id, attempt_no, ocr_confidence, match_status)
        values ('rr-1','${uploadId}','stu-a','232-115-001','c-134','CSE-134','Data Structure Lab',1.5,'A-','3.5','regular','sem1','as1',1,92,'matched'),
               ('rr-2','${uploadId}','stu-a','232-115-001','c-238','CSE-238','Microprocessor and Interfacing Lab',1.5,'F','0','regular','sem1','as1',1,95,'matched'),
               ('rr-3','${uploadId}',null,'232-115-999','c-134','CSE-134','Data Structure Lab',1.5,'B','3','regular','sem1','as1',1,40,'unknown_student');
    `);
    return uploadId;
  }

  async function mkMatchedUpload(): Promise<string> {
    const { uploadId } = await createResultUploadImpl(
      ADMIN,
      { filename: "r.pdf", base64: Buffer.from("%PDF-1.4 fake").toString("base64") },
      { db, storage: fakeStorage(Buffer.from("%PDF-1.4 fake")) },
    );
    await t.pg.exec(`update result_uploads set academic_session_id = 'as1', semester_id = 'sem1' where id = '${uploadId}'`);
    await t.pg.exec(`
      insert into result_records(id, result_upload_id, student_user_id, student_id_raw, course_id, course_code_raw, course_title_raw, credit, letter_grade, grade_point, status, semester_id, academic_session_id, attempt_no, ocr_confidence, match_status)
        values ('rp-1','${uploadId}','stu-a','232-115-001','c-134','CSE-134','Data Structure Lab',1.5,'A-','3.5','regular','sem1','as1',1,92,'matched'),
               ('rp-2','${uploadId}','stu-a','232-115-001','c-238','CSE-238','Microprocessor and Interfacing Lab',1.5,'F','0','regular','sem1','as1',1,95,'matched');
    `);
    return uploadId;
  }

  it("a voided record is counted, never published, and stops keeping its student 'with issues'", async () => {
    const uploadId = await syntheticUpload();
    await voidResultRecordImpl(ADMIN, { recordId: "rr-3", reason: "row belongs to another sheet" }, { db });
    const preview = await getResultUploadImpl(ADMIN, uploadId, { db });
    // Before the fix no count anywhere named the voided record: the
    // buckets summed to the live total while the header total
    // included it.
    assert.equal(preview.validation.voided, 1);
    assert.equal(preview.validation.total, 2);
    assert.equal(preview.publication.voided, 1);
    assert.equal(preview.publication.totalRecords, 3);
    assert.equal(preview.publication.distinctStudents, 1);
    assert.equal(preview.publication.studentsWithIssues, 0);
    assert.equal(preview.accounting.total, 3);
    assert.equal(preview.accounting.voided, 1);
    assert.equal(preview.accounting.ready, 2);
    assert.equal(preview.accounting.publishable, true);
    const published = await publishResultsImpl(ADMIN, uploadId, { db, tx });
    assert.equal(published.published, 2);
    assert.equal(published.accounting.published, 2);
    assert.equal(published.accounting.voided, 1);
    assert.equal(published.accounting.total, 3);
    const rows = await t.sql.query<{ is_published: boolean }>(
      `select is_published from result_records where id = 'rr-3'`,
    );
    assert.equal(rows[0].is_published, false);
    const mine = await getMyResultsImpl("stu-a", { db });
    assert.equal(mine.semesters.length, 1);
    assert.equal(mine.semesters[0].records.length, 2);
    await t.pg.close();
  });

  it("a blocked publish (zero ready) is audited with the full accounting — and nothing is published", async () => {
    const uploadId = await syntheticUpload();
    // Remove the matched records: only the pending unknown-student
    // record remains, so there is nothing ready to publish.
    await t.pg.exec(`delete from result_records where id in ('rr-1','rr-2')`);
    await assert.rejects(publishResultsImpl(ADMIN, uploadId, { db, tx }), (err: unknown) => {
      assert.match(String((err as Error).message), /PUBLISH_BLOCKED/);
      assert.match(String((err as Error).message), /1 record in total/);
      assert.match(String((err as Error).message), /No matched records are ready/);
      return true;
    });
    const audit = await t.sql.query<{ metadata: { accounting: { total: number; pendingUnknownStudent: number } } }>(
      `select metadata from audit_logs where action = 'results.publish_blocked' and target_id = $1`,
      [uploadId],
    );
    assert.equal(audit.length, 1);
    assert.equal(audit[0].metadata.accounting.total, 1);
    assert.equal(audit[0].metadata.accounting.pendingUnknownStudent, 1);
    const pubs = await t.sql.query(`select count(*)::int as n from result_publications where result_upload_id = $1`, [uploadId]);
    assert.equal(Number(pubs[0]?.n), 0);
    await t.pg.close();
  });

  it("publishing while reading is in progress or has failed is refused — a partial sheet never publishes", async () => {
    const uploadId = await mkMatchedUpload();
    await t.pg.exec(`update result_uploads set status = 'processing' where id = '${uploadId}'`);
    await assert.rejects(publishResultsImpl(ADMIN, uploadId, { db, tx }), /still in progress/);
    await t.pg.exec(`update result_uploads set status = 'failed' where id = '${uploadId}'`);
    await assert.rejects(publishResultsImpl(ADMIN, uploadId, { db, tx }), /Reading this file failed/);
    const pubs = await t.sql.query(`select count(*)::int as n from result_publications where result_upload_id = $1`, [uploadId]);
    assert.equal(Number(pubs[0]?.n), 0);
    await t.pg.exec(`update result_uploads set status = 'extracted' where id = '${uploadId}'`);
    const published = await publishResultsImpl(ADMIN, uploadId, { db, tx });
    assert.equal(published.published, 2);
    await t.pg.close();
  });

  it("a duplicate stays pending (non-blocking) in the accounting until the Admin confirms or replaces it", async () => {
    const uploadId = await syntheticUpload();
    // Correct rr-3 onto rr-1's identity: it becomes a parked duplicate.
    const corrected = await correctResultRecordImpl(
      ADMIN,
      { recordId: "rr-3", studentIdRaw: "232-115-001", reason: "roll number misread" },
      { db, resultDb: createSqlResultDb(async () => t.sql) },
    );
    assert.equal(corrected.matchStatus, "duplicate");
    const preview = await getResultUploadImpl(ADMIN, uploadId, { db });
    assert.equal(preview.accounting.pendingDuplicate, 1);
    assert.equal(preview.accounting.publishable, true);
    assert.equal(preview.publication.duplicateIdentities, 1);
    const published = await publishResultsImpl(ADMIN, uploadId, { db, tx });
    assert.equal(published.published, 2);
    const dupRow = await t.sql.query<{ is_published: boolean }>(
      `select is_published from result_records where id = 'rr-3'`,
    );
    assert.equal(dupRow[0].is_published, false, "duplicate stays pending/unpublished");
    await t.pg.close();
  });
});
