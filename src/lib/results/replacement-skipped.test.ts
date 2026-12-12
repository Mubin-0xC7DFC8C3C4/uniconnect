/**
 * D7 same-attempt replacement approval + D4 skipped-record recovery
 * (owner decisions 2026-12-11).
 *
 * D7: a published result is replaced ONLY through the
 * `result_replacements` flow — request (Super Admin), approve or
 * reject (Super Admin). The published result stays live and
 * unchanged until approval; rejection leaves it untouched and is
 * recorded; every step is audited with old/new values; CGPA is
 * re-finalised (marked stale) on approval.
 *
 * D4: records skipped for an unknown course are RETAINED
 * (`match_status='invalid_course'`) and listed with their raw data,
 * skip reason and PDF reference; after the course is created they
 * are re-matched IN PLACE — never discarded, never duplicated.
 *
 * All data is synthetic (*.e2e-test.example). No production data.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import type { DbPort } from "../registration/register.server.ts";
import { setPolicyImpl } from "../admin/control-center.server.ts";
import {
  approveReplacementImpl,
  createResultUploadImpl,
  finalizeCgpaImpl,
  listReplacementRequestsImpl,
  listSkippedResultRecordsImpl,
  publishResultsImpl,
  rejectReplacementImpl,
  rematchResultRecordImpl,
  rematchSkippedRecordsImpl,
  requestReplacementImpl,
  type ResultStorage,
} from "./admin.server.ts";
import { createSqlResultDb } from "./match.server.ts";

const ADMIN = "admin-1";

let t: TestPglite;
let db: DbPort;

/** Deps carrying the test DB's matcher (the correction flow re-runs the matcher). */
function matchDeps() {
  return { db, tx, resultDb: createSqlResultDb(async () => t.sql) };
}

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
    insert into admin_roles(user_id, role, university) values
      ('${ADMIN}','platform_admin', null);
    insert into student_profiles(user_id, full_name, phone, personal_email, university, department, batch, student_id, status)
      values ('stu-a','Student A','01000000001','a@e2e-test.example','Metropolitan University','CSE','60','232-115-001','active'),
             ('stu-b','Student B','01000000002','b@e2e-test.example','Metropolitan University','CSE','60','232-115-002','active');
    insert into departments(id, name, code) values ('d1','CSE','CSE');
    insert into programs(id, department_id, name, code) values ('p1','d1','BSc CSE','BSC-CSE');
    insert into batches(id, program_id, batch_no, name) values ('b60','p1',60,'60th');
    insert into sections(id, batch_id, name) values ('s60a','b60','A');
    insert into academic_sessions(id, name, term, year, status) values ('as1','Spring 2026','Spring',2026,'active');
    insert into semesters(id, academic_session_id, name, year_no, term_no) values ('sem1','as1','3rd year 1st term',3,1);
    insert into courses(id, code, title, short_form, credit) values
      ('c-134','CSE-134','Data Structure Lab','DSP',1.5),
      ('c-238','CSE-238','Microprocessor and Interfacing Lab','MPL',1.5);
  `);
}

function fakeStorage(): ResultStorage {
  return {
    put: async () => undefined,
    get: async () => ({ body: new Uint8Array(Buffer.from("%PDF-1.4 fake")), contentType: "application/pdf" }),
  };
}

interface Rec {
  id: string;
  student: string;
  raw: string;
  course: string | null;
  code: string;
  title: string;
  grade: string;
  point: string;
  status?: string;
  matchStatus?: string;
  attempt?: number;
}

async function makeUpload(records: Rec[]): Promise<string> {
  const { uploadId } = await createResultUploadImpl(
    ADMIN,
    { filename: "r.pdf", base64: Buffer.from("%PDF-1.4 fake").toString("base64") },
    { db, storage: fakeStorage() },
  );
  await t.pg.exec(`update result_uploads set academic_session_id = 'as1', semester_id = 'sem1' where id = '${uploadId}'`);
  for (const r of records) {
    await t.pg.exec(`
      insert into result_records(id, result_upload_id, student_user_id, student_id_raw, course_id, course_code_raw, course_title_raw, credit, letter_grade, grade_point, status, semester_id, academic_session_id, attempt_no, ocr_confidence, match_status, match_notes, source_page)
        values ('${r.id}','${uploadId}','${r.student}','${r.raw}',${r.course ? `'${r.course}'` : "null"},'${r.code}','${r.title}',1.5,'${r.grade}','${r.point}','${r.status ?? "regular"}','sem1','as1',${r.attempt ?? 1},92,'${r.matchStatus ?? "matched"}',${r.matchStatus === "invalid_course" ? `'unknown course code ${r.code}'` : "null"},1);
    `);
  }
  return uploadId;
}

async function setPolicies() {
  await setPolicyImpl(
    ADMIN,
    {
      key: "grading_scale",
      value: {
        scale: [
          { grade: "A+", point: 4 },
          { grade: "A", point: 3.75 },
          { grade: "A-", point: 3.5 },
          { grade: "B+", point: 3.25 },
          { grade: "B", point: 3 },
          { grade: "F", point: 0 },
        ],
        passing_grades: ["A+", "A", "A-", "B+", "B"],
        retake: "latest",
        max_point: 4,
      },
    },
    { db },
  );
  await setPolicyImpl(ADMIN, { key: "pass_mark", value: { minimum_grade: "D" } }, { db });
  await setPolicyImpl(ADMIN, { key: "retake_policy", value: { mode: "latest" } }, { db });
}

describe("D7 replacement approval", () => {
  beforeEach(seed);

  it("request creates a pending request; a second pending request for the same record conflicts", async () => {
    const up = await makeUpload([
      { id: "rr-1", student: "stu-a", raw: "232-115-001", course: "c-134", code: "CSE-134", title: "Data Structure Lab", grade: "A-", point: "3.5" },
    ]);
    await publishResultsImpl(ADMIN, up, { db, tx });
    const { requestId } = await requestReplacementImpl(
      ADMIN,
      { resultRecordId: "rr-1", proposedLetterGrade: "A", proposedGradePoint: 3.75, reason: "Transcript correction" },
      { db, tx },
    );
    assert.ok(requestId);
    await assert.rejects(
      requestReplacementImpl(
        ADMIN,
        { resultRecordId: "rr-1", proposedLetterGrade: "B", proposedGradePoint: 3, reason: "Another try" },
        { db, tx },
      ),
      /CONFLICT/,
    );
    const list = await listReplacementRequestsImpl(ADMIN, { db });
    assert.equal(list.requests.length, 1);
    assert.equal(list.requests[0].status, "pending");
    assert.equal(list.requests[0].proposedLetterGrade, "A");
    assert.equal(list.requests[0].currentLetterGrade, "A-");
    assert.equal(list.requests[0].attemptType, "regular");
    await t.pg.close();
  });

  it("identical proposed values, missing reason and unpublished records are refused", async () => {
    const up = await makeUpload([
      { id: "rr-1", student: "stu-a", raw: "232-115-001", course: "c-134", code: "CSE-134", title: "Data Structure Lab", grade: "A-", point: "3.5" },
      { id: "rr-2", student: "stu-a", raw: "232-115-001", course: "c-238", code: "CSE-238", title: "Microprocessor Lab", grade: "B", point: "3" },
    ]);
    await publishResultsImpl(ADMIN, up, { db, tx });
    await assert.rejects(
      requestReplacementImpl(
        ADMIN,
        { resultRecordId: "rr-1", proposedLetterGrade: "A-", proposedGradePoint: 3.5, reason: "No change" },
        { db, tx },
      ),
      /identical to the published result/,
    );
    await assert.rejects(
      requestReplacementImpl(
        ADMIN,
        { resultRecordId: "rr-1", proposedLetterGrade: "A", proposedGradePoint: 3.75, reason: "  " },
        { db, tx },
      ),
      /REASON_REQUIRED/,
    );
    // rr-2 is published too — use a fresh unpublished record instead.
    const up2 = await makeUpload([
      { id: "rr-3", student: "stu-b", raw: "232-115-002", course: "c-134", code: "CSE-134", title: "Data Structure Lab", grade: "B", point: "3" },
    ]);
    await assert.rejects(
      requestReplacementImpl(
        ADMIN,
        { resultRecordId: "rr-3", proposedLetterGrade: "A", proposedGradePoint: 3.75, reason: "Too early" },
        { db, tx },
      ),
      /only a published record can be replaced/,
    );
    await t.pg.close();
  });

  it("approval updates the published record in place, preserves published_at, voids the source duplicate, and marks CGPA stale", async () => {
    await setPolicies();
    const up = await makeUpload([
      { id: "rr-1", student: "stu-a", raw: "232-115-001", course: "c-134", code: "CSE-134", title: "Data Structure Lab", grade: "A-", point: "3.5" },
      { id: "rr-2", student: "stu-a", raw: "232-115-001", course: "c-238", code: "CSE-238", title: "Microprocessor Lab", grade: "F", point: "0" },
    ]);
    await publishResultsImpl(ADMIN, up, { db, tx });
    await finalizeCgpaImpl(ADMIN, { academicSessionId: "as1", semesterId: "sem1" }, { db });
    const before = await t.sql.query<{ published_at: string }>(
      `select published_at from result_records where id = 'rr-1'`,
    );
    const publishedAtBefore = String(before[0]?.published_at);
    // The parked duplicate that supplied the corrected values. In
    // the real flow the matcher parks a same-identity re-upload at
    // attempt max+1 (here attempt 2) — the 0039 identity key forbids
    // a second attempt-1 row for the same identity.
    const up2 = await makeUpload([
      { id: "rr-dup", student: "stu-a", raw: "232-115-001", course: "c-134", code: "CSE-134", title: "Data Structure Lab", grade: "A", point: "3.75", matchStatus: "duplicate", attempt: 2 },
    ]);
    const { requestId } = await requestReplacementImpl(
      ADMIN,
      { sourceRecordId: "rr-dup", reason: "Re-uploaded with the corrected grade" },
      { db, tx },
    );
    // The published result is unchanged while the request is pending.
    const pending = await t.sql.query<{ letter_grade: string }>(
      `select letter_grade from result_records where id = 'rr-1'`,
    );
    assert.equal(pending[0]?.letter_grade, "A-");
    const approved = await approveReplacementImpl(ADMIN, { requestId, reason: "Verified against the transcript" }, { db, tx });
    assert.equal(approved.recordId, "rr-1");
    const after = await t.sql.query<{ letter_grade: string; grade_point: string; published_at: string; is_published: boolean }>(
      `select letter_grade, grade_point, published_at, is_published from result_records where id = 'rr-1'`,
    );
    assert.equal(after[0]?.letter_grade, "A");
    assert.equal(Number(after[0]?.grade_point), 3.75);
    assert.equal(after[0]?.is_published, true);
    assert.equal(String(after[0]?.published_at), publishedAtBefore, "published_at is preserved by a replacement");
    // The parked duplicate is voided (kept for audit).
    const src = await t.sql.query<{ is_voided: boolean; is_published: boolean }>(
      `select is_voided, is_published from result_records where id = 'rr-dup'`,
    );
    assert.equal(src[0]?.is_voided, true);
    assert.equal(src[0]?.is_published, false);
    // Old values kept in result_corrections + audit.
    const corrections = await t.sql.query<{ field: string; old_value: string; new_value: string }>(
      `select field, old_value, new_value from result_corrections where result_record_id = 'rr-1' order by field`,
    );
    assert.deepEqual(
      corrections.map((c) => [c.field, c.old_value, c.new_value]),
      [
        ["grade_point", "3.5", "3.75"],
        ["letter_grade", "A-", "A"],
      ],
    );
    const audit = await t.sql.query<{ n: number }>(
      `select count(*)::int as n from audit_logs where action = 'results.replacement_approved' and target_id = 'rr-1'`,
    );
    assert.equal(Number(audit[0]?.n), 1);
    // Finalized CGPA is stale until explicitly re-finalized.
    const stale = await t.sql.query<{ is_finalized: boolean }>(
      `select is_finalized from cgpa_records where student_user_id = 'stu-a'`,
    );
    assert.equal(stale[0]?.is_finalized, false);
    // A second approval of the same request is refused.
    await assert.rejects(
      approveReplacementImpl(ADMIN, { requestId, reason: "Again" }, { db, tx }),
      /already approved/,
    );
    await t.pg.close();
  });

  it("rejection leaves the published result untouched, is recorded, and a new request can follow", async () => {
    const up = await makeUpload([
      { id: "rr-1", student: "stu-a", raw: "232-115-001", course: "c-134", code: "CSE-134", title: "Data Structure Lab", grade: "A-", point: "3.5" },
    ]);
    await publishResultsImpl(ADMIN, up, { db, tx });
    const { requestId } = await requestReplacementImpl(
      ADMIN,
      { resultRecordId: "rr-1", proposedLetterGrade: "A", proposedGradePoint: 3.75, reason: "Transcript correction" },
      { db, tx },
    );
    const rejected = await rejectReplacementImpl(ADMIN, { requestId, reason: "The transcript shows A-; no change needed" }, { db, tx });
    assert.equal(rejected.requestId, requestId);
    const rec = await t.sql.query<{ letter_grade: string; grade_point: string; is_published: boolean }>(
      `select letter_grade, grade_point, is_published from result_records where id = 'rr-1'`,
    );
    assert.equal(rec[0]?.letter_grade, "A-");
    assert.equal(Number(rec[0]?.grade_point), 3.5);
    assert.equal(rec[0]?.is_published, true);
    const req = await t.sql.query<{ status: string; decision_reason: string }>(
      `select status, decision_reason from result_replacements where id = $1`,
      [requestId],
    );
    assert.equal(req[0]?.status, "rejected");
    assert.equal(req[0]?.decision_reason, "The transcript shows A-; no change needed");
    const audit = await t.sql.query<{ n: number }>(
      `select count(*)::int as n from audit_logs where action = 'results.replacement_rejected' and target_id = 'rr-1'`,
    );
    assert.equal(Number(audit[0]?.n), 1);
    // A fresh request can follow the rejection.
    const again = await requestReplacementImpl(
      ADMIN,
      { resultRecordId: "rr-1", proposedLetterGrade: "B+", proposedGradePoint: 3.25, reason: "Second look" },
      { db, tx },
    );
    assert.ok(again.requestId);
    await t.pg.close();
  });

  it("a re-upload of the same attempt is duplicate-parked and cannot silently replace the published result (D7)", async () => {
    const up = await makeUpload([
      { id: "rr-1", student: "stu-a", raw: "232-115-001", course: "c-134", code: "CSE-134", title: "Data Structure Lab", grade: "A-", point: "3.5" },
    ]);
    await publishResultsImpl(ADMIN, up, { db, tx });
    // A second upload carrying the SAME attempt: the matcher parks
    // it as a duplicate, so it has zero ready records and publishing
    // is blocked — the published result stays live and
    // unchanged, and the only way to change it is the
    // replacement-approval flow. (The in-transaction D7 guard inside
    // publishResultsImpl is the backstop for the same invariant on
    // correction/race paths that bypass the matcher; the 0039
    // identity key means two same-identity rows can never coexist,
    // so the guard cannot be reached through the public API.)
    const up2 = await makeUpload([
      { id: "rr-2", student: "stu-a", raw: "232-115-001", course: "c-134", code: "CSE-134", title: "Data Structure Lab", grade: "A", point: "3.75", matchStatus: "duplicate", attempt: 2 },
    ]);
    await assert.rejects(
      publishResultsImpl(ADMIN, up2, { db, tx }),
      /PUBLISH_BLOCKED/,
    );
    // The published result is untouched and the second upload is not published.
    const rec = await t.sql.query<{ letter_grade: string }>(
      `select letter_grade from result_records where id = 'rr-1'`,
    );
    assert.equal(rec[0]?.letter_grade, "A-");
    const up2Row = await t.sql.query<{ status: string }>(
      `select status from result_uploads where id = $1`,
      [up2],
    );
    assert.notEqual(up2Row[0]?.status, "published");
    await t.pg.close();
  });
});

describe("D4 skipped records + re-match", () => {
  beforeEach(seed);

  it("lists only invalid_course records with raw data, skip reason and PDF reference", async () => {
    const up = await makeUpload([
      { id: "rr-skip", student: "stu-a", raw: "232-115-001", course: null, code: "CSE-999", title: "Unknown Course", grade: "A", point: "3.75", matchStatus: "invalid_course" },
      { id: "rr-ok", student: "stu-a", raw: "232-115-001", course: "c-134", code: "CSE-134", title: "Data Structure Lab", grade: "B", point: "3" },
    ]);
    const { records } = await listSkippedResultRecordsImpl(ADMIN, { uploadId: up }, { db });
    assert.equal(records.length, 1);
    assert.equal(records[0].id, "rr-skip");
    assert.equal(records[0].courseCodeRaw, "CSE-999");
    assert.equal(records[0].studentIdRaw, "232-115-001");
    assert.equal(records[0].letterGrade, "A");
    assert.ok(records[0].matchNotes?.includes("unknown course code CSE-999"));
    assert.equal(records[0].uploadFilename, "r.pdf");
    assert.equal(records[0].page, 1);
    // Across all uploads the same row is listed; filtering by another upload finds none.
    const all = await listSkippedResultRecordsImpl(ADMIN, {}, { db });
    assert.equal(all.records.length, 1);
    const none = await listSkippedResultRecordsImpl(ADMIN, { uploadId: "no-such-upload" }, { db });
    assert.equal(none.records.length, 0);
    await t.pg.close();
  });

  it("re-match after the course is created updates the row in place — never a duplicate row", async () => {
    const up = await makeUpload([
      { id: "rr-skip", student: "stu-a", raw: "232-115-001", course: null, code: "CSE-999", title: "Unknown Course", grade: "A", point: "3.75", matchStatus: "invalid_course" },
    ]);
    await t.pg.exec(
      `insert into courses(id, code, title, short_form, credit) values ('c-999','CSE-999','Unknown Course','UNK',3)`,
    );
    const res = await rematchResultRecordImpl(ADMIN, { recordId: "rr-skip" }, matchDeps());
    assert.equal(res.recordId, "rr-skip");
    assert.equal(res.matchStatus, "matched");
    const rows = await t.sql.query<{ id: string; course_id: string; match_status: string }>(
      `select id, course_id, match_status from result_records where student_id_raw = '232-115-001' and course_code_raw = 'CSE-999'`,
    );
    assert.equal(rows.length, 1, "re-match must not duplicate the row");
    assert.equal(rows[0].id, "rr-skip");
    assert.equal(rows[0].course_id, "c-999");
    assert.equal(rows[0].match_status, "matched");
    const { records } = await listSkippedResultRecordsImpl(ADMIN, { uploadId: up }, { db });
    assert.equal(records.length, 0, "the record leaves the skipped list");
    await t.pg.close();
  });

  it("bulk re-match recovers what it can and counts the rest as still skipped", async () => {
    const up = await makeUpload([
      { id: "rr-s1", student: "stu-a", raw: "232-115-001", course: null, code: "CSE-999", title: "Unknown Course", grade: "A", point: "3.75", matchStatus: "invalid_course" },
      // CSE-99 is not a valid course-code shape, so guarded
      // auto-create refuses it and it stays skipped. (A well-formed
      // code with a title would now auto-create and match.)
      { id: "rr-s2", student: "stu-b", raw: "232-115-002", course: null, code: "CSE-99", title: "Still Unknown", grade: "B", point: "3", matchStatus: "invalid_course" },
    ]);
    await t.pg.exec(
      `insert into courses(id, code, title, short_form, credit) values ('c-999','CSE-999','Unknown Course','UNK',3)`,
    );
    const res = await rematchSkippedRecordsImpl(ADMIN, { uploadId: up }, matchDeps());
    assert.equal(res.rematched, 2);
    assert.equal(res.matched, 1);
    assert.equal(res.stillSkipped, 1);
    const { records } = await listSkippedResultRecordsImpl(ADMIN, { uploadId: up }, { db });
    assert.equal(records.length, 1);
    assert.equal(records[0].id, "rr-s2");
    await t.pg.close();
  });

  it("a published record cannot be re-matched — the replacement flow is the only path", async () => {
    const up = await makeUpload([
      { id: "rr-1", student: "stu-a", raw: "232-115-001", course: "c-134", code: "CSE-134", title: "Data Structure Lab", grade: "A-", point: "3.5" },
    ]);
    await publishResultsImpl(ADMIN, up, { db, tx });
    await assert.rejects(
      rematchResultRecordImpl(ADMIN, { recordId: "rr-1" }, { db }),
      /replacement-approval flow/,
    );
    await t.pg.close();
  });
});
