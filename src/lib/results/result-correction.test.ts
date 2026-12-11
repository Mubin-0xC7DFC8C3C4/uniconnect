/**
 * Result republication under D1/D7 (owner decisions 2026-12-11):
 * a new attempt NEVER supersedes an old one — all attempts stay
 * published and are shown separately — and a published result is
 * replaced only through the Super Admin replacement-approval flow
 * (`result_replacements`), which keeps the published result live
 * until approval and then notifies the corrected recipients (Q-004).
 *
 * Also: transactional publish, CGPA re-finalization, corrected-result
 * notifications, and the X-11 suspended-student exclusion (owner
 * decisions 2026-12-10, §3.1–3.3).
 *
 * All data is synthetic (*.e2e-test.example). No production data.
 * Concurrency note: PGLite runs each test serially, so the
 * "concurrent publish" behaviour proven here is the serial
 * equivalent (second publish of the same upload reports
 * ALREADY_PUBLISHED; exactly one publication is current). Real
 * Postgres row-lock interleaving is NOT proven by these tests —
 * the `FOR UPDATE` serialization is Postgres semantics exercised
 * through PGLite only, same limitation as the routine-publish
 * transaction (validator check 16, skipped without scratch
 * Postgres).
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
  publishResultsImpl,
  requestReplacementImpl,
  type ResultStorage,
} from "./admin.server.ts";
import {
  notifyResultsCorrected,
  resolveCorrectedResultRecipients,
  resolveResultRecipients,
  resolveRoutineRecipients,
} from "../notifications.server.ts";
import { getMyResultsImpl } from "./student.server.ts";

const ADMIN = "admin-1";
const ADMIN2 = "admin-2";
const FAC = "fac-1";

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
      ('${ADMIN2}','Admin Two','admin2@e2e-test.example', true),
      ('${FAC}','Linked Faculty','fac@e2e-test.example', true),
      ('stu-a','Student A','a@e2e-test.example', true),
      ('stu-b','Student B','b@e2e-test.example', true);
    insert into admin_roles(user_id, role, university) values
      ('${ADMIN}','platform_admin', null);
    -- NOTE (2026-12-11, migration 0037): the single-admin rule is
    -- DB-enforced — at most one platform_admin row can exist.
    -- ADMIN2 stays as a plain user (a former admin) so the
    -- notification tests can assert non-admins are NOT notified.
    insert into student_profiles(user_id, full_name, phone, personal_email, university, department, batch, student_id, status)
      values ('stu-a','Student A','01000000001','a@e2e-test.example','Metropolitan University','CSE','60','232-115-001','active'),
             ('stu-b','Student B','01000000002','b@e2e-test.example','Metropolitan University','CSE','60','232-115-002','active');
    insert into faculty_profiles(id, user_id, short_form, approval_status)
      values ('fp-1','${FAC}','LNK','APPROVED');
    insert into departments(id, name, code) values ('d1','CSE','CSE');
    insert into programs(id, department_id, name, code) values ('p1','d1','BSc CSE','BSC-CSE');
    insert into batches(id, program_id, batch_no, name) values ('b60','p1',60,'60th');
    insert into sections(id, batch_id, name) values ('s60a','b60','A');
    insert into academic_sessions(id, name, term, year, status) values ('as1','Spring 2026','Spring',2026,'active');
    insert into semesters(id, academic_session_id, name, year_no, term_no) values ('sem1','as1','3rd year 1st term',3,1);
    insert into courses(id, code, title, short_form, credit) values
      ('c-134','CSE-134','Data Structure Lab','DSP',1.5),
      ('c-238','CSE-238','Microprocessor and Interfacing Lab','MPL',1.5);
    insert into course_offerings(id, course_id, academic_session_id, semester_id, batch_id, section_id, faculty_profile_id)
      values ('o-134','c-134','as1','sem1','b60','s60a','fp-1'),
             ('o-238','c-238','as1','sem1','b60','s60a', null);
    insert into enrollments(id, student_user_id, course_offering_id, batch_id, section_id, status)
      values ('e-a','stu-a','o-134','b60','s60a','enrolled'),
             ('e-b','stu-b','o-238','b60','s60a','enrolled');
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
  course: string;
  code: string;
  title: string;
  grade: string;
  point: string;
  /**
   * A correcting record for an already-published pair is a NEW
   * attempt (the real matcher parks a duplicate at max+1 and Admin
   * confirms it as a retake) — the DB unique index on (student,
   * course, semester, session, attempt_no) forbids a second attempt-1
   * row for the same pair. Defaults to 1.
   */
  attempt?: number;
}

async function makeUpload(records: Rec[]): Promise<string> {
  const { uploadId } = await createResultUploadImpl(
    ADMIN,
    { filename: "r.pdf", base64: Buffer.from("%PDF-1.4 fake").toString("base64") },
    { db, storage: fakeStorage() },
  );
  // The upload's session + semester are set by extraction;
  // these tests bypass extraction, so they link them directly.
  await t.pg.exec(`update result_uploads set academic_session_id = 'as1', semester_id = 'sem1' where id = '${uploadId}'`);
  for (const r of records) {
    await t.pg.exec(`
      insert into result_records(id, result_upload_id, student_user_id, student_id_raw, course_id, course_code_raw, course_title_raw, credit, letter_grade, grade_point, status, semester_id, academic_session_id, attempt_no, ocr_confidence, match_status)
        values ('${r.id}','${uploadId}','${r.student}','${r.raw}','${r.course}','${r.code}','${r.title}',1.5,'${r.grade}','${r.point}','regular','sem1','as1',${r.attempt ?? 1},92,'matched');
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

async function countNotifications(userId: string, title?: string): Promise<number> {
  const rows = await t.sql.query<{ n: number }>(
    title
      ? `select count(*)::int as n from notifications where user_id = $1 and title = $2`
      : `select count(*)::int as n from notifications where user_id = $1`,
    title ? [userId, title] : [userId],
  );
  return Number(rows[0]?.n ?? 0);
}

async function countOutbox(recipient: string, title?: string): Promise<number> {
  const rows = await t.sql.query<{ n: number }>(
    title
      ? `select count(*)::int as n from email_outbox where recipient = $1 and template_data ->> 'title' = $2`
      : `select count(*)::int as n from email_outbox where recipient = $1`,
    title ? [recipient, title] : [recipient],
  );
  return Number(rows[0]?.n ?? 0);
}

const CORRECTED_TITLE = "A published result was corrected";
const PUBLISHED_TITLE = "Your results are published";

describe("result republication: attempts coexist, never supersede (D1)", () => {
  beforeEach(seed);

  it("a second attempt does NOT demote the first; both stay published and the student view shows both attempts", async () => {
    const a = await makeUpload([
      { id: "rr-a1", student: "stu-a", raw: "232-115-001", course: "c-134", code: "CSE-134", title: "Data Structure Lab", grade: "A-", point: "3.5" },
      { id: "rr-a2", student: "stu-a", raw: "232-115-001", course: "c-238", code: "CSE-238", title: "Microprocessor Lab", grade: "B", point: "3" },
      { id: "rr-a3", student: "stu-b", raw: "232-115-002", course: "c-134", code: "CSE-134", title: "Data Structure Lab", grade: "B", point: "3" },
    ]);
    await publishResultsImpl(ADMIN, a, { db, tx });
    const before = await t.sql.query<{ published_at: string }>(
      `select published_at from result_records where id = 'rr-a1'`,
    );
    const publishedAtBefore = String(before[0]?.published_at);
    assert.ok(publishedAtBefore && publishedAtBefore !== "null", "original record has a published_at");

    const b = await makeUpload([
      { id: "rr-b1", student: "stu-a", raw: "232-115-001", course: "c-134", code: "CSE-134", title: "Data Structure Lab", grade: "A", point: "3.75", attempt: 2 },
    ]);
    const res = await publishResultsImpl(ADMIN, b, { db, tx });
    assert.equal(res.published, 1);

    const rows = await t.sql.query<{ id: string; is_published: boolean; published_at: string | null; letter_grade: string }>(
      `select id, is_published, published_at, letter_grade from result_records where id in ('rr-a1','rr-a2','rr-a3','rr-b1') order by id`,
    );
    const byId = new Map(rows.map((r) => [r.id, r]));
    // D1: the first attempt is NOT demoted — it stays published with
    // its timestamp preserved exactly; the new attempt is published
    // alongside it with its own timestamp.
    assert.equal(byId.get("rr-a1")?.is_published, true);
    assert.equal(String(byId.get("rr-a1")?.published_at), publishedAtBefore);
    assert.equal(byId.get("rr-a1")?.letter_grade, "A-");
    assert.equal(byId.get("rr-b1")?.is_published, true);
    assert.ok(byId.get("rr-b1")?.published_at);
    // Different course, same student: untouched.
    assert.equal(byId.get("rr-a2")?.is_published, true);
    // Different student, same course: untouched.
    assert.equal(byId.get("rr-a3")?.is_published, true);
    // Two publications exist; the newest is the current one (the
    // publication currency is separate from record supersession —
    // records are never demoted).
    const pubs = await t.sql.query<{ result_upload_id: string; is_current: boolean }>(
      `select result_upload_id, is_current from result_publications order by published_at`,
    );
    assert.equal(pubs.length, 2);
    assert.equal(pubs.filter((p) => p.is_current).length, 1);
    assert.equal(pubs.find((p) => p.is_current)?.result_upload_id, b);
    // Student view shows BOTH attempts for that pair, separately.
    const mine = await t.sql.query<{ letter_grade: string; attempt_no: number }>(
      `select letter_grade, attempt_no from result_records where student_user_id = 'stu-a' and course_id = 'c-134' and is_published order by attempt_no`,
    );
    assert.deepEqual(
      mine.map((r) => ({ letter_grade: r.letter_grade, attempt_no: Number(r.attempt_no) })),
      [
        { letter_grade: "A-", attempt_no: 1 },
        { letter_grade: "A", attempt_no: 2 },
      ],
    );
    await t.pg.close();
  });

  it("a second publish of the same upload reports ALREADY_PUBLISHED and changes nothing", async () => {
    const a = await makeUpload([
      { id: "rr-a1", student: "stu-a", raw: "232-115-001", course: "c-134", code: "CSE-134", title: "Data Structure Lab", grade: "A-", point: "3.5" },
    ]);
    await publishResultsImpl(ADMIN, a, { db, tx });
    await assert.rejects(publishResultsImpl(ADMIN, a, { db, tx }), /ALREADY_PUBLISHED/);
    const pubs = await t.sql.query<{ n: number }>(
      `select count(*)::int as n from result_publications where result_upload_id = $1`,
      [a],
    );
    assert.equal(Number(pubs[0]?.n), 1);
    await t.pg.close();
  });

  it("a failed publication rolls back all writes and sends no notification", async () => {
    const a = await makeUpload([
      { id: "rr-a1", student: "stu-a", raw: "232-115-001", course: "c-134", code: "CSE-134", title: "Data Structure Lab", grade: "A-", point: "3.5" },
    ]);
    await publishResultsImpl(ADMIN, a, { db, tx });
    const b = await makeUpload([
      { id: "rr-b1", student: "stu-a", raw: "232-115-001", course: "c-134", code: "CSE-134", title: "Data Structure Lab", grade: "A", point: "3.75", attempt: 2 },
    ]);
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
    // Upload b untouched; no publication row; records unpublished.
    const up = await t.sql.query<{ status: string }>(`select status from result_uploads where id = $1`, [b]);
    // Synthetic uploads never ran extraction, so the pre-publish
    // status is 'uploaded' — the point is that it did NOT advance.
    assert.equal(up[0]?.status, "uploaded");
    const bPubs = await t.sql.query<{ n: number }>(
      `select count(*)::int as n from result_publications where result_upload_id = $1`,
      [b],
    );
    assert.equal(Number(bPubs[0]?.n), 0);
    const bRecs = await t.sql.query<{ is_published: boolean }>(
      `select is_published from result_records where result_upload_id = $1`,
      [b],
    );
    assert.equal(bRecs[0]?.is_published, false);
    // The old publication is still current and its record still published.
    const current = await t.sql.query<{ result_upload_id: string }>(
      `select result_upload_id from result_publications where is_current`,
    );
    assert.equal(current.length, 1);
    assert.equal(current[0]?.result_upload_id, a);
    const oldRec = await t.sql.query<{ is_published: boolean }>(
      `select is_published from result_records where id = 'rr-a1'`,
    );
    assert.equal(oldRec[0]?.is_published, true);
    // No notification or email was sent for the failed publication.
    assert.equal(await countNotifications("stu-a"), 1, "only the first (successful) publish notified");
    assert.equal(await countOutbox("a@e2e-test.example"), 1);
    await t.pg.close();
  });

  it("a corrected publication after CGPA finalization marks the CGPA stale until explicitly re-finalized", async () => {
    await setPolicies();
    const a = await makeUpload([
      { id: "rr-a1", student: "stu-a", raw: "232-115-001", course: "c-134", code: "CSE-134", title: "Data Structure Lab", grade: "A-", point: "3.5" },
      { id: "rr-a2", student: "stu-a", raw: "232-115-001", course: "c-238", code: "CSE-238", title: "Microprocessor Lab", grade: "F", point: "0" },
    ]);
    await publishResultsImpl(ADMIN, a, { db, tx });
    await finalizeCgpaImpl(ADMIN, { academicSessionId: "as1", semesterId: "sem1" }, { db });
    const before = await t.sql.query<{ gpa: string; is_finalized: boolean }>(
      `select gpa, is_finalized from cgpa_records where student_user_id = 'stu-a'`,
    );
    assert.equal(Number(before[0]?.gpa), 1.75);
    assert.equal(before[0]?.is_finalized, true);

    const b = await makeUpload([
      { id: "rr-b1", student: "stu-a", raw: "232-115-001", course: "c-134", code: "CSE-134", title: "Data Structure Lab", grade: "A", point: "3.75", attempt: 2 },
    ]);
    await publishResultsImpl(ADMIN, b, { db, tx });
    // The old finalized CGPA is no longer authoritative: stale flag + audit.
    const stale = await t.sql.query<{ gpa: string; is_finalized: boolean }>(
      `select gpa, is_finalized from cgpa_records where student_user_id = 'stu-a'`,
    );
    assert.equal(stale[0]?.is_finalized, false);
    const audit = await t.sql.query<{ n: number }>(
      `select count(*)::int as n from audit_logs where action = 'cgpa.stale_after_correction'`,
    );
    assert.equal(Number(audit[0]?.n), 1);
    // Re-finalization is an explicit act and now computes on the corrected set.
    const done = await finalizeCgpaImpl(ADMIN, { academicSessionId: "as1", semesterId: "sem1" }, { db });
    assert.equal(done.finalized, 1);
    const after = await t.sql.query<{ gpa: string; is_finalized: boolean }>(
      `select gpa, is_finalized from cgpa_records where student_user_id = 'stu-a'`,
    );
    assert.equal(Number(after[0]?.gpa), 1.88, "gpa is numeric(4,2): 1.875 rounds to 1.88 on storage");
    assert.equal(after[0]?.is_finalized, true);
    await t.pg.close();
  });
});

describe("replacement approval: corrected-result notifications (Q-004, D7)", () => {
  beforeEach(seed);

  it("corrected students, their faculty and admins get the corrected notice on approval; a new student gets the initial notice on publish; nobody is told twice", async () => {
    const a = await makeUpload([
      { id: "rr-a1", student: "stu-a", raw: "232-115-001", course: "c-134", code: "CSE-134", title: "Data Structure Lab", grade: "A-", point: "3.5" },
    ]);
    await publishResultsImpl(ADMIN, a, { db, tx });
    // The published result stays live until the replacement is
    // approved (D7): requesting alone notifies nobody.
    const { requestId } = await requestReplacementImpl(
      ADMIN,
      { resultRecordId: "rr-a1", proposedLetterGrade: "A", proposedGradePoint: 3.75, reason: "Transcript correction" },
      { db, tx },
    );
    assert.equal(await countNotifications("stu-a", CORRECTED_TITLE), 0);
    await approveReplacementImpl(ADMIN, { requestId, reason: "Verified against the transcript" }, { db, tx });

    // Corrected student: corrected notice only (in-app + email) —
    // the one initial notice is from upload A, not the approval.
    assert.equal(await countNotifications("stu-a", CORRECTED_TITLE), 1);
    assert.equal(await countNotifications("stu-a", PUBLISHED_TITLE), 1);
    assert.equal(await countOutbox("a@e2e-test.example", CORRECTED_TITLE), 1);
    // Linked faculty (via stu-a's enrollment in o-134): corrected notice.
    assert.equal(await countNotifications(FAC, CORRECTED_TITLE), 1);
    assert.equal(await countOutbox("fac@e2e-test.example", CORRECTED_TITLE), 1);
    // The single admin: corrected notice (admins never get the initial notice).
    assert.equal(await countNotifications(ADMIN, CORRECTED_TITLE), 1);
    assert.equal(await countNotifications(ADMIN, PUBLISHED_TITLE), 0);
    assert.equal(await countOutbox("admin@e2e-test.example", CORRECTED_TITLE), 1);
    // A former admin (plain user now) gets nothing.
    assert.equal(await countNotifications(ADMIN2, CORRECTED_TITLE), 0);
    assert.equal(await countOutbox("admin2@e2e-test.example", CORRECTED_TITLE), 0);

    // A NEW student on a fresh publish: initial notice only.
    const c = await makeUpload([
      { id: "rr-c1", student: "stu-b", raw: "232-115-002", course: "c-238", code: "CSE-238", title: "Microprocessor Lab", grade: "A", point: "3.75" },
    ]);
    await publishResultsImpl(ADMIN, c, { db, tx });
    assert.equal(await countNotifications("stu-b", PUBLISHED_TITLE), 1);
    assert.equal(await countNotifications("stu-b", CORRECTED_TITLE), 0);
    assert.equal(await countOutbox("b@e2e-test.example", PUBLISHED_TITLE), 1);
    // Publishing a new upload never re-notifies the corrected student.
    assert.equal(await countNotifications("stu-a", CORRECTED_TITLE), 1);
    assert.equal(await countNotifications("stu-a", PUBLISHED_TITLE), 1);
    await t.pg.close();
  });

  it("retrying the corrected dispatcher creates no second notification or email", async () => {
    const a = await makeUpload([
      { id: "rr-a1", student: "stu-a", raw: "232-115-001", course: "c-134", code: "CSE-134", title: "Data Structure Lab", grade: "A-", point: "3.5" },
    ]);
    await publishResultsImpl(ADMIN, a, { db, tx });
    const { requestId } = await requestReplacementImpl(
      ADMIN,
      { resultRecordId: "rr-a1", proposedLetterGrade: "A", proposedGradePoint: 3.75, reason: "Transcript correction" },
      { db, tx },
    );
    await approveReplacementImpl(ADMIN, { requestId, reason: "Verified against the transcript" }, { db, tx });
    // Replay the SAME approval's notification (same per-approval
    // entity): the dedup backstop drops it.
    const again = await notifyResultsCorrected(db, {
      uploadId: a,
      supersededPairs: [{ studentUserId: "stu-a", courseId: "c-134" }],
      sessionId: "as1",
      semesterId: "sem1",
      entityId: `${a}#replacement:${requestId}`,
    });
    assert.equal(again.notified, 0, "in-app dedup backstop drops the replay");
    assert.equal(again.emailed, 0, "outbox if-absent guard drops the replay email");
    assert.equal(await countNotifications("stu-a", CORRECTED_TITLE), 1);
    assert.equal(await countOutbox("a@e2e-test.example", CORRECTED_TITLE), 1);
    await t.pg.close();
  });

  it("a throwing corrected notifier does not roll back the replacement approval", async () => {
    const a = await makeUpload([
      { id: "rr-a1", student: "stu-a", raw: "232-115-001", course: "c-134", code: "CSE-134", title: "Data Structure Lab", grade: "A-", point: "3.5" },
    ]);
    await publishResultsImpl(ADMIN, a, { db, tx });
    const { requestId } = await requestReplacementImpl(
      ADMIN,
      { resultRecordId: "rr-a1", proposedLetterGrade: "A", proposedGradePoint: 3.75, reason: "Transcript correction" },
      { db, tx },
    );
    const approved = await approveReplacementImpl(
      ADMIN,
      { requestId, reason: "Verified against the transcript" },
      {
        db,
        tx,
        notifyCorrected: async () => {
          throw new Error("notification service down");
        },
      },
    );
    assert.equal(approved.requestId, requestId);
    assert.equal(approved.recordId, "rr-a1");
    // The approval committed: the record shows the new grade and the
    // request is approved, even though the notification failed.
    const rec = await t.sql.query<{ is_published: boolean; letter_grade: string }>(
      `select is_published, letter_grade from result_records where id = 'rr-a1'`,
    );
    assert.equal(rec[0]?.is_published, true);
    assert.equal(rec[0]?.letter_grade, "A");
    const req = await t.sql.query<{ status: string }>(
      `select status from result_replacements where id = $1`,
      [requestId],
    );
    assert.equal(req[0]?.status, "approved");
    const failed = await t.sql.query<{ n: number }>(
      `select count(*)::int as n from audit_logs where action = 'notification.failed' and target_id = $1`,
      ["rr-a1"],
    );
    assert.equal(Number(failed[0]?.n), 1);
    await t.pg.close();
  });
});

describe("X-11: suspended students receive no result or routine notifications", () => {
  beforeEach(seed);

  it("suspended students are excluded from both resolvers; active students, faculty and admins still receive theirs", async () => {
    await t.pg.exec(`update student_profiles set status = 'suspended' where user_id = 'stu-a'`);
    // Result path: upload covers the suspended student and an active one.
    const up = await makeUpload([
      { id: "rr-a1", student: "stu-a", raw: "232-115-001", course: "c-134", code: "CSE-134", title: "Data Structure Lab", grade: "A-", point: "3.5" },
      { id: "rr-b1", student: "stu-b", raw: "232-115-002", course: "c-238", code: "CSE-238", title: "Microprocessor Lab", grade: "B", point: "3" },
    ]);
    // D3: the recipient resolvers only ever see PUBLISHED records, so
    // they are checked after publish (publish itself notifies through
    // the same resolvers).
    await publishResultsImpl(ADMIN, up, { db, tx });
    const resultRecipients = await resolveResultRecipients(db, up);
    const resultIds = resultRecipients.map((r) => r.userId);
    assert.ok(!resultIds.includes("stu-a"), "suspended student must not be a result recipient");
    assert.ok(resultIds.includes("stu-b"), "active student still receives results");
    // Faculty linked via the ACTIVE student's enrollment is still notified;
    // (faculty here is linked via stu-a's offering only in the seed, so
    // assert the resolver-level property directly below instead.)
    assert.equal(await countNotifications("stu-a"), 0, "suspended student gets no in-app notification");
    assert.equal(await countOutbox("a@e2e-test.example"), 0, "suspended student gets no email");
    assert.equal(await countNotifications("stu-b", PUBLISHED_TITLE), 1);
    // Corrected path: suspend stu-b too, then correct stu-a's pair — the
    // corrected resolver must exclude the suspended student as well.
    await t.pg.exec(`update student_profiles set status = 'suspended' where user_id = 'stu-b'`);
    const corrected = await resolveCorrectedResultRecipients(db, up, ["stu-a", "stu-b"]);
    const correctedIds = corrected.map((r) => r.userId);
    assert.ok(!correctedIds.includes("stu-a") && !correctedIds.includes("stu-b"));
    assert.ok(correctedIds.includes(ADMIN), "the admin still receives corrected notifications");
    assert.ok(correctedIds.includes(FAC), "faculty linked via an enrollment still receive corrected notifications");

    // Routine path: both students enrolled by batch/section; the
    // suspended one must be excluded, the active one and the assigned
    // faculty included.
    await t.pg.exec(`update student_profiles set status = 'active' where user_id = 'stu-b'`);
    await t.pg.exec(`
      insert into routine_uploads(id, uploaded_by, original_filename, storage_key, academic_session_id, status)
        values ('ru-1','${ADMIN}','r.pdf','k','as1','extracted');
      insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, faculty_profile_id, match_status)
        values ('re-1','ru-1','o-134',0,'09:00','10:30','503','b60','s60a','fp-1','matched');
    `);
    const routineRecipients = await resolveRoutineRecipients(db, "ru-1");
    const routineIds = routineRecipients.map((r) => r.userId);
    assert.ok(!routineIds.includes("stu-a"), "suspended student must not be a routine recipient");
    assert.ok(routineIds.includes("stu-b"), "active student still receives routines");
    assert.ok(routineIds.includes(FAC), "assigned faculty still receives routines");
    await t.pg.close();
  });
});

describe("D3: pending/unlinked/mismatched results never leak to a student", () => {
  beforeEach(seed);

  it("a student whose only record in an upload was voided is not notified and sees nothing", async () => {
    const up = await makeUpload([
      { id: "rr-a1", student: "stu-a", raw: "232-115-001", course: "c-134", code: "CSE-134", title: "Data Structure Lab", grade: "A-", point: "3.5" },
      { id: "rr-b1", student: "stu-b", raw: "232-115-002", course: "c-238", code: "CSE-238", title: "Microprocessor Lab", grade: "B", point: "3" },
    ]);
    // stu-b's record is voided before publish (correction path) — it
    // is never published, so stu-b must receive no hint it exists.
    await t.pg.exec(`update result_records set is_voided = true where id = 'rr-b1'`);
    await publishResultsImpl(ADMIN, up, { db, tx });
    const recipients = await resolveResultRecipients(db, up);
    const ids = recipients.map((r) => r.userId);
    assert.ok(ids.includes("stu-a"), "the published student is a recipient");
    assert.ok(!ids.includes("stu-b"), "the voided-only student must not be a recipient");
    assert.equal(await countNotifications("stu-a", PUBLISHED_TITLE), 1);
    assert.equal(await countNotifications("stu-b"), 0, "no in-app hint for the voided record");
    assert.equal(await countOutbox("b@e2e-test.example"), 0, "no email hint for the voided record");
    // The student read path shows nothing either.
    const mine = await getMyResultsImpl("stu-b", { db });
    assert.equal(mine.semesters.length, 0, "no pending/unlinked/voided record appears in the student view");
    await t.pg.close();
  });
});
