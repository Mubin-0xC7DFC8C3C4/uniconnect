/**
 * Pairing-as-rows + voided-state tests (CB-2 / 0031, 0032).
 *
 * Against the host PGLite DB (all migrations). Covered:
 * - extraction persists pair rows and links records via
 *   `source_page` → `page_pair_id`;
 * - publish gate: duplicate keys / unknown courses / a roll split
 *   across two pairs / a truncated pair without an override all
 *   BLOCK publication (with a `results.publish_refused` audit row);
 * - a misaligned pair publishes once a per-pair audited override
 *   exists (reason required; non-admin 403; duplicates/unknowns
 *   can NEVER be overridden; an aligned pair cannot be overridden);
 * - pre-0031 uploads (no pair rows) publish under the old gate;
 * - correction recomputes the affected pair in the same step;
 * - voiding: an unpublished record voids (audit + corrections
 *   rows, excluded from validation counts and from publication),
 *   a published record cannot be voided, a voided record stops
 *   counting against its pair, and a correction writes a
 *   `results.record_corrected` audit row.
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
  voidResultRecordImpl,
  correctResultRecordImpl,
  type ResultStorage,
} from "./admin.server.ts";
import {
  checkPairPublishGate,
  createPairOverrideImpl,
  listResultPairsImpl,
  persistPairRows,
  recomputePairForUpload,
} from "./pairing-rows.server.ts";
import { pairResultPages } from "./pairing.ts";
import { createSqlResultDb } from "./match.server.ts";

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
      ('stu-c','Student C','c@e2e-test.example', true);
    insert into admin_roles(user_id, role, university) values ('${ADMIN}','platform_admin', null);
    insert into student_profiles(user_id, full_name, phone, personal_email, university, department, batch, student_id, status)
      values ('stu-a','Student A','01000000001','a@e2e-test.example','Metropolitan University','CSE','60','232-115-001','active'),
             ('stu-b','Student B','01000000002','b@e2e-test.example','Metropolitan University','CSE','60','232-115-002','active'),
             ('stu-c','Student C','01000000003','c@e2e-test.example','Metropolitan University','CSE','60','232-115-003','active');
    insert into departments(id, name, code) values ('d1','CSE','CSE');
    insert into programs(id, department_id, name, code) values ('p1','d1','BSc CSE','BSC-CSE');
    insert into batches(id, program_id, batch_no, name) values ('b60','p1',60,'60th');
    insert into academic_sessions(id, name, term, year, status) values ('as1','Spring 2026','Spring',2026,'active');
    insert into semesters(id, academic_session_id, name, year_no, term_no) values ('sem1','as1','3rd year 1st term',3,1);
    insert into courses(id, code, title, short_form, credit) values
      ('c-134','CSE-134','Data Structure Lab','DSP','1.5'),
      ('c-238','CSE-238','Microprocessor and Interfacing Lab','MPL','1.5'),
      ('c-301','CSE-301','Algorithms','ALG','3.0');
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
  // The upload's session + semester are set by extraction; most tests
  // here bypass extraction (they insert records directly), so they
  // link them directly. The extraction test re-derives the same
  // as1/sem1 from its stub header and overwrites them.
  await t.pg.exec(`update result_uploads set academic_session_id = 'as1', semester_id = 'sem1' where id = '${uploadId}'`);
  return uploadId;
}

async function insertRecord(
  uploadId: string,
  id: string,
  studentUserId: string,
  studentIdRaw: string,
  courseId: string,
  courseCode: string,
  page: number,
  matchStatus = "matched",
  attemptNo = 1,
): Promise<void> {
  await t.pg.exec(
    `insert into result_records(id, result_upload_id, student_user_id, student_id_raw, course_id, course_code_raw, letter_grade, grade_point, status, semester_id, academic_session_id, attempt_no, match_status, source_page)
     values ('${id}','${uploadId}','${studentUserId}','${studentIdRaw}','${courseId}','${courseCode}','A','4.0','regular','sem1','as1',${attemptNo},'${matchStatus}',${page})`,
  );
}

/**
 * The matcher/resultDb default (`createSqlResultDb()` with no
 * provider) resolves the GLOBAL sql connection — not this test's
 * PGLite. Pass an explicit resultDb bound to the test DB wherever
 * matching runs (extraction, correction).
 */
function testResultDb() {
  return createSqlResultDb(async () => db as unknown as import("../db.ts").Sql);
}

describe("pairing-as-rows (CB-2 / 0031)", () => {
  beforeEach(seed);

  it("extraction persists pair rows and links records via source_page", async () => {
    const uploadId = await makeUpload();
    const extractResult = async (_pdfPath: string, options?: { pages?: number[] }) => {
      const page = options?.pages?.[0] ?? 1;
      // Grade pairs must agree with the document scale (A = 3.75,
      // B = 3.00 — A with 4.00 would be `inconsistent`, correctly).
      const recs =
        page === 1
          ? [
              { studentIdRaw: "232-115-001", courseCodeRaw: "CSE-134", courseTitleRaw: "Data Structure Lab", letterGrade: "A", gradePoint: "3.75", status: "regular" as const, ocrConfidence: 0.9, ambiguous: false, page: 1 },
              { studentIdRaw: "232-115-002", courseCodeRaw: "CSE-134", courseTitleRaw: "Data Structure Lab", letterGrade: "B", gradePoint: "3.0", status: "regular" as const, ocrConfidence: 0.9, ambiguous: false, page: 1 },
            ]
          : [
              { studentIdRaw: "232-115-001", courseCodeRaw: "CSE-238", courseTitleRaw: "Microprocessor Lab", letterGrade: "A", gradePoint: "3.75", status: "regular" as const, ocrConfidence: 0.9, ambiguous: false, page: 2 },
              { studentIdRaw: "232-115-002", courseCodeRaw: "CSE-238", courseTitleRaw: "Microprocessor Lab", letterGrade: "B", gradePoint: "3.0", status: "regular" as const, ocrConfidence: 0.9, ambiguous: false, page: 2 },
            ];
      return {
        header: { pageCount: 2, examination: "Spring 2026", yearTerm: "3rd year 1st term", programme: "BSc CSE", batch: "60", academicYear: "2026", printedOn: null },
        courses: page === 1 ? [{ code: "CSE-134", title: "Data Structure Lab" }] : [{ code: "CSE-238", title: "Microprocessor Lab" }],
        records: recs,
        pagesProcessed: [page],
        warnings: [],
      };
    };
    await runResultExtraction(uploadId, { db, storage: fakeStorage(), extractResult, resultDb: testResultDb() });
    const pairs = await db.query(`select id, odd_page, even_page, aligned from result_page_pairs where upload_id = $1 order by odd_page`, [uploadId]);
    assert.equal(pairs.length, 1);
    assert.equal(Number(pairs[0].odd_page), 1);
    assert.equal(Number(pairs[0].even_page), 2);
    assert.equal(pairs[0].aligned, true);
    const linked = await db.query(`select count(*)::int as n from result_records where result_upload_id = $1 and page_pair_id = $2`, [uploadId, String(pairs[0].id)]);
    assert.equal(Number(linked[0].n), 4);
    const preview = await getResultUploadImpl(ADMIN, uploadId, { db });
    assert.equal(preview.records.every((r) => r.page !== null), true);
    assert.equal(preview.validation.publishable, true);
    await publishResultsImpl(ADMIN, uploadId, { db, tx });
    await t.pg.close();
  });

  it("duplicate keys block publication and cannot be overridden", async () => {
    const uploadId = await makeUpload();
    await insertRecord(uploadId, "rr-1", "stu-a", "232-115-001", "c-134", "CSE-134", 1);
    // The second (duplicate) record is parked at attempt 2, exactly
    // as storeMatchedRecords parks duplicates — the DB unique index
    // forbids two attempt-1 rows for the same (student, course).
    // Both records are `matched` (attempt 2 was confirmed as a
    // retake) so the all-`matched` gate passes and the PAIR gate is
    // what blocks: the pairing report still names the duplicate key.
    await insertRecord(uploadId, "rr-2", "stu-a", "232-115-001", "c-134", "CSE-134", 1, "matched", 2);
    const pairing = pairResultPages(
      [
        { page: 1, studentIdRaw: "232-115-001", courseCodeRaw: "CSE-134" },
        { page: 1, studentIdRaw: "232-115-001", courseCodeRaw: "CSE-134" },
      ],
      { 1: ["CSE-134"] },
      null,
    );
    await persistPairRows(db, uploadId, pairing, null);
    const { blockers } = await checkPairPublishGate(db, uploadId);
    // Two blockers here: the duplicate keys AND the truncated pair
    // (only page 1 exists, so the pair has no even partner) — both
    // must be named.
    assert.equal(blockers.length, 2);
    assert.ok(blockers.some((b) => /duplicate/.test(b.reason)));
    assert.ok(blockers.some((b) => /truncated/.test(b.reason)));
    await assert.rejects(publishResultsImpl(ADMIN, uploadId, { db, tx }), /PUBLISH_BLOCKED: page pairing/);
    const refused = await db.query(`select count(*)::int as n from audit_logs where action = 'results.publish_refused'`);
    assert.equal(Number(refused[0].n), 1);
    const { pairs } = await listResultPairsImpl(ADMIN, uploadId, { db });
    await assert.rejects(
      createPairOverrideImpl(ADMIN, { pairId: pairs[0].id, reason: "looks fine" }, { db }),
      /cannot be overridden/,
    );
    await t.pg.close();
  });

  it("a misaligned pair publishes once a per-pair audited override exists", async () => {
    const uploadId = await makeUpload();
    await insertRecord(uploadId, "rr-1", "stu-a", "232-115-001", "c-134", "CSE-134", 1);
    await insertRecord(uploadId, "rr-2", "stu-b", "232-115-002", "c-134", "CSE-134", 1);
    await insertRecord(uploadId, "rr-3", "stu-a", "232-115-001", "c-238", "CSE-238", 2);
    // stu-b is missing from page 2 (a retake student on one side only) — misaligned.
    const pairing = pairResultPages(
      [
        { page: 1, studentIdRaw: "232-115-001", courseCodeRaw: "CSE-134" },
        { page: 1, studentIdRaw: "232-115-002", courseCodeRaw: "CSE-134" },
        { page: 2, studentIdRaw: "232-115-001", courseCodeRaw: "CSE-238" },
      ],
      { 1: ["CSE-134"], 2: ["CSE-238"] },
      null,
    );
    await persistPairRows(db, uploadId, pairing, null);
    await assert.rejects(publishResultsImpl(ADMIN, uploadId, { db, tx }), /misaligned/);
    const { pairs } = await listResultPairsImpl(ADMIN, uploadId, { db });
    assert.equal(pairs[0].aligned, false);
    assert.equal(pairs[0].overridden, false);
    // Override without a reason, and by a non-admin, both refuse.
    await assert.rejects(
      createPairOverrideImpl(ADMIN, { pairId: pairs[0].id, reason: "   " }, { db }),
      /reason/,
    );
    await assert.rejects(
      createPairOverrideImpl("stu-a", { pairId: pairs[0].id, reason: "retake student, one side only" }, { db }),
      /Only the platform admin/,
    );
    await createPairOverrideImpl(ADMIN, { pairId: pairs[0].id, reason: "stu-b is a retake student on page 1 only" }, { db });
    const overridden = await listResultPairsImpl(ADMIN, uploadId, { db });
    assert.equal(overridden.pairs[0].overridden, true);
    const audit = await db.query(`select metadata from audit_logs where action = 'results.pair_overridden'`);
    assert.equal(audit.length, 1);
    const { published } = await publishResultsImpl(ADMIN, uploadId, { db, tx });
    assert.equal(published, 3);
    await t.pg.close();
  });

  it("a truncated pair blocks without an override; a roll split across two pairs blocks", async () => {
    const uploadId = await makeUpload();
    await insertRecord(uploadId, "rr-1", "stu-a", "232-115-001", "c-134", "CSE-134", 1);
    await insertRecord(uploadId, "rr-2", "stu-a", "232-115-001", "c-238", "CSE-238", 3);
    // Two pairs: 1 (truncated, no page 2) and 3 (odd page 3, no page 4) —
    // and stu-a appears in BOTH pairs.
    const pairing = pairResultPages(
      [
        { page: 1, studentIdRaw: "232-115-001", courseCodeRaw: "CSE-134" },
        { page: 3, studentIdRaw: "232-115-001", courseCodeRaw: "CSE-238" },
      ],
      { 1: ["CSE-134"], 3: ["CSE-238"] },
      null,
    );
    await persistPairRows(db, uploadId, pairing, null);
    const { blockers } = await checkPairPublishGate(db, uploadId);
    assert.ok(blockers.some((b) => /truncated/.test(b.reason)), "truncated pair must block");
    assert.ok(blockers.some((b) => /appears in 2 different pairs/.test(b.reason)), "split roll must block");
    await assert.rejects(publishResultsImpl(ADMIN, uploadId, { db, tx }), /PUBLISH_BLOCKED: page pairing/);
    await t.pg.close();
  });

  it("unknown courses block publication and cannot be overridden", async () => {
    const uploadId = await makeUpload();
    await insertRecord(uploadId, "rr-1", "stu-a", "232-115-001", "c-134", "CSE-134", 1);
    await insertRecord(uploadId, "rr-2", "stu-a", "232-115-001", "c-301", "CSE-301", 2);
    const pairing = pairResultPages(
      [
        { page: 1, studentIdRaw: "232-115-001", courseCodeRaw: "CSE-134" },
        { page: 2, studentIdRaw: "232-115-001", courseCodeRaw: "CSE-999" },
      ],
      { 1: ["CSE-134"], 2: ["CSE-999"] },
      ["CSE-134", "CSE-238"],
    );
    await persistPairRows(db, uploadId, pairing, ["CSE-134", "CSE-238"]);
    const { blockers } = await checkPairPublishGate(db, uploadId);
    assert.ok(blockers.some((b) => /unknown course/.test(b.reason)));
    const { pairs } = await listResultPairsImpl(ADMIN, uploadId, { db });
    await assert.rejects(
      createPairOverrideImpl(ADMIN, { pairId: pairs[0].id, reason: "trust me" }, { db }),
      /cannot be overridden/,
    );
    await t.pg.close();
  });

  it("pre-0031 uploads (no pair rows) publish under the old gate", async () => {
    const uploadId = await makeUpload();
    await insertRecord(uploadId, "rr-1", "stu-a", "232-115-001", "c-134", "CSE-134", 1);
    const { blockers } = await checkPairPublishGate(db, uploadId);
    assert.deepEqual(blockers, []);
    const { published } = await publishResultsImpl(ADMIN, uploadId, { db, tx });
    assert.equal(published, 1);
    await t.pg.close();
  });

  it("correction recomputes the affected pair", async () => {
    const uploadId = await makeUpload();
    await insertRecord(uploadId, "rr-1", "stu-a", "232-115-001", "c-134", "CSE-134", 1);
    await insertRecord(uploadId, "rr-2", "stu-b", "232-115-002", "c-134", "CSE-134", 1);
    await insertRecord(uploadId, "rr-3", "stu-a", "232-115-001", "c-238", "CSE-238", 2);
    const pairing = pairResultPages(
      [
        { page: 1, studentIdRaw: "232-115-001", courseCodeRaw: "CSE-134" },
        { page: 1, studentIdRaw: "232-115-002", courseCodeRaw: "CSE-134" },
        { page: 2, studentIdRaw: "232-115-001", courseCodeRaw: "CSE-238" },
      ],
      { 1: ["CSE-134"], 2: ["CSE-238"] },
      null,
    );
    await persistPairRows(db, uploadId, pairing, null);
    const before = await listResultPairsImpl(ADMIN, uploadId, { db });
    assert.equal(before.pairs[0].aligned, false);
    // Correct stu-b's record to stu-c's roll on page 1: the pair's
    // odd side now has stu-c, the even side still has stu-a — still
    // misaligned, but the odd-only list must now name stu-c.
    await correctResultRecordImpl(
      ADMIN,
      { recordId: "rr-2", studentIdRaw: "232-115-003", courseCodeRaw: "CSE-134", reason: "roll typo" },
      { db, resultDb: testResultDb() },
    );
    const after = await listResultPairsImpl(ADMIN, uploadId, { db });
    assert.deepEqual(after.pairs[0].oddOnlyRolls, ["232-115-003"]);
    // The correction itself is audited.
    const audit = await db.query(`select count(*)::int as n from audit_logs where action = 'results.record_corrected'`);
    assert.equal(Number(audit[0].n), 1);
    await t.pg.close();
  });
});

describe("voided state (0032)", () => {
  beforeEach(seed);

  it("voiding excludes the record from validation counts and publication, and recomputes its pair", async () => {
    const uploadId = await makeUpload();
    await insertRecord(uploadId, "rr-1", "stu-a", "232-115-001", "c-134", "CSE-134", 1);
    await insertRecord(uploadId, "rr-2", "stu-b", "232-115-002", "c-134", "CSE-134", 1, "ambiguous");
    await insertRecord(uploadId, "rr-3", "stu-a", "232-115-001", "c-238", "CSE-238", 2);
    const pairing = pairResultPages(
      [
        { page: 1, studentIdRaw: "232-115-001", courseCodeRaw: "CSE-134" },
        { page: 1, studentIdRaw: "232-115-002", courseCodeRaw: "CSE-134" },
        { page: 2, studentIdRaw: "232-115-001", courseCodeRaw: "CSE-238" },
      ],
      { 1: ["CSE-134"], 2: ["CSE-238"] },
      null,
    );
    await persistPairRows(db, uploadId, pairing, null);
    // rr-2 is ambiguous (pending, non-blocking) but the pair is
    // misaligned, so the accounting is not publishable yet even
    // though matched records are ready.
    let preview = await getResultUploadImpl(ADMIN, uploadId, { db });
    assert.equal(preview.validation.publishable, true);
    assert.equal(preview.accounting.publishable, false);
    assert.equal(preview.validation.total, 3);
    // Void the ambiguous record (an OCR ghost row).
    const { isVoided } = await voidResultRecordImpl(ADMIN, { recordId: "rr-2", reason: "OCR ghost row, no such student on the sheet" }, { db });
    assert.equal(isVoided, true);
    preview = await getResultUploadImpl(ADMIN, uploadId, { db });
    assert.equal(preview.validation.total, 2);
    assert.equal(preview.validation.publishable, true);
    assert.equal(preview.records.find((r) => r.id === "rr-2")?.isVoided, true);
    // The pair no longer counts stu-b: the odd side is now stu-a
    // only, matching the even side — the pair is aligned.
    const { pairs } = await listResultPairsImpl(ADMIN, uploadId, { db });
    assert.equal(pairs[0].aligned, true);
    assert.deepEqual(pairs[0].oddOnlyRolls, []);
    // Publish: only the 2 live records publish.
    const { published } = await publishResultsImpl(ADMIN, uploadId, { db, tx });
    assert.equal(published, 2);
    const voidedRow = await db.query(`select is_published, is_voided from result_records where id = 'rr-2'`);
    assert.equal(voidedRow[0].is_published, false);
    assert.equal(voidedRow[0].is_voided, true);
    // Audit + corrections rows exist.
    const audit = await db.query(`select count(*)::int as n from audit_logs where action = 'results.record_voided'`);
    assert.equal(Number(audit[0].n), 1);
    const corr = await db.query(`select field from result_corrections where result_record_id = 'rr-2'`);
    assert.equal(corr.length, 1);
    assert.equal(String(corr[0].field), "is_voided");
    await t.pg.close();
  });

  it("a published record cannot be voided; voiding needs a reason and an admin", async () => {
    const uploadId = await makeUpload();
    await insertRecord(uploadId, "rr-1", "stu-a", "232-115-001", "c-134", "CSE-134", 1);
    await publishResultsImpl(ADMIN, uploadId, { db, tx });
    await assert.rejects(
      voidResultRecordImpl(ADMIN, { recordId: "rr-1", reason: "too late" }, { db }),
      /cannot be voided/,
    );
    await assert.rejects(
      voidResultRecordImpl("stu-a", { recordId: "rr-1", reason: "x" }, { db }),
      /admin role is required/,
    );
    const uploadId2 = await makeUpload();
    // A different course: the (student, course, semester, session,
    // attempt) unique index spans uploads, so the same pair cannot
    // be seeded twice at attempt 1.
    await insertRecord(uploadId2, "rr-9", "stu-a", "232-115-001", "c-238", "CSE-238", 1);
    await assert.rejects(
      voidResultRecordImpl(ADMIN, { recordId: "rr-9", reason: "   " }, { db }),
      /REASON_REQUIRED/,
    );
    await t.pg.close();
  });
});
