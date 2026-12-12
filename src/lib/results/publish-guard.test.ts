/**
 * Publication guards (Phase 2D).
 *
 * - A failed parse must not damage previously published results: a
 *   throwing extractor leaves the earlier publication current and
 *   its records published.
 * - The preview's publication summary counts distinct students,
 *   duplicate identities and invalid grades from the stored rows.
 *
 * All data is synthetic (*.e2e-test.example). No production data.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import type { DbPort } from "../registration/register.server.ts";
import {
  createResultUploadImpl,
  getResultUploadImpl,
  publishResultsImpl,
  runResultExtraction,
  type ResultStorage,
} from "./admin.server.ts";

const ADMIN = "admin-1";

let t: TestPglite;
let db: DbPort;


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
      ('c-134','CSE-134','Data Structure Lab','DSP','1.5'),
      ('c-238','CSE-238','Microprocessor and Interfacing Lab','MPL','1.5');
  `);
}

function fakeStorage(): ResultStorage {
  return {
    put: async () => undefined,
    get: async () => ({ body: new Uint8Array(Buffer.from("%PDF-1.4 fake")), contentType: "application/pdf" }),
  };
}

async function makeUpload(): Promise<string> {
  const { uploadId } = await createResultUploadImpl(
    ADMIN,
    { filename: "r.pdf", base64: Buffer.from("%PDF-1.4 fake").toString("base64") },
    { db, storage: fakeStorage() },
  );
  // The upload's session + semester are set by extraction;
  // these tests bypass extraction, so they link them directly.
  await t.pg.exec(`update result_uploads set academic_session_id = 'as1', semester_id = 'sem1' where id = '${uploadId}'`);
  return uploadId;
}

describe("publication guards (Phase 2D)", () => {
  beforeEach(seed);

  it("a failed parse leaves the previous publication current and its records published", async () => {
    const good = await makeUpload();
    await t.pg.exec(
      `insert into result_records(id, result_upload_id, student_user_id, student_id_raw, course_id, course_code_raw, letter_grade, grade_point, status, semester_id, academic_session_id, attempt_no, match_status)
         values ('rr-good','${good}','stu-a','232-115-001','c-134','CSE-134','A-','3.5','regular','sem1','as1',1,'matched')`,
    );
    await publishResultsImpl(ADMIN, good, { db, tx });

    const bad = await makeUpload();
    await assert.rejects(
      runResultExtraction(bad, {
        db,
        storage: fakeStorage(),
        extractResult: async () => {
          throw new Error("OCR engine failed");
        },
      }),
      /OCR engine failed/,
    );
    const badUpload = await t.sql.query<{ status: string }>(
      `select status from result_uploads where id = $1`,
      [bad],
    );
    assert.equal(badUpload[0].status, "failed");
    // The previous publication is untouched.
    const current = await t.sql.query<{ result_upload_id: string }>(
      `select result_upload_id from result_publications where academic_session_id = 'as1' and semester_id = 'sem1' and is_current`,
    );
    assert.equal(current.length, 1);
    assert.equal(current[0].result_upload_id, good);
    const published = await t.sql.query<{ n: number }>(
      `select count(*)::int as n from result_records where result_upload_id = $1 and is_published`,
      [good],
    );
    assert.equal(published[0].n, 1);
    // The failed upload stored nothing.
    const badRecords = await t.sql.query<{ n: number }>(
      `select count(*)::int as n from result_records where result_upload_id = $1`,
      [bad],
    );
    assert.equal(badRecords[0].n, 0);
    await t.pg.close();
  });

  it("the preview's publication summary counts students, duplicates and invalid grades", async () => {
    const uploadId = await makeUpload();
    await t.pg.exec(
      `insert into result_records(id, result_upload_id, student_user_id, student_id_raw, course_id, course_code_raw, letter_grade, grade_point, status, semester_id, academic_session_id, attempt_no, match_status)
         values ('rr-1','${uploadId}','stu-a','232-115-001','c-134','CSE-134','A-','3.5','regular','sem1','as1',1,'matched'),
                ('rr-2','${uploadId}','stu-a','232-115-001','c-238','CSE-238','B','3','regular','sem1','as1',1,'matched'),
                ('rr-3','${uploadId}','stu-a','232-115-001','c-134','CSE-134','B','3','regular','sem1','as1',2,'duplicate'),
                ('rr-4','${uploadId}',null,'232-115-999','c-134','CSE-134','A','2','regular','sem1','as1',1001,'inconsistent')`,
    );
    const preview = await getResultUploadImpl(ADMIN, uploadId, { db });
    assert.equal(preview.publication.totalRecords, 4);
    assert.equal(preview.publication.distinctStudents, 2);
    assert.equal(preview.publication.studentsAllMatched, 0, "student A has a duplicate row, so not fully matched");
    assert.equal(preview.publication.studentsWithIssues, 2);
    assert.equal(preview.publication.duplicateIdentities, 1, "CSE-134 for student A appears twice");
    assert.equal(preview.publication.invalidGrades, 1);
    // Partial publish: 2 matched records are ready; the duplicate
    // and inconsistent records stay pending and do not block.
    assert.equal(preview.validation.publishable, true);
    assert.equal(preview.accounting.ready, 2);
    assert.equal(preview.accounting.pendingDuplicate, 1);
    assert.equal(preview.accounting.pendingInconsistent, 1);
    assert.equal(preview.pairing, null, "uploads extracted before Phase 2D have no pairing report");
    assert.equal(preview.publication.missingCourseCells, null);
    await t.pg.close();
  });
});
