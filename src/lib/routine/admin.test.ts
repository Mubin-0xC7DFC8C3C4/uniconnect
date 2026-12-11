/**
 * Routine Admin + student routine tests (Phase 2 Stage B).
 *
 * The extraction test runs against the REAL supplied Routine PDF and is
 * skipped gracefully if the file is absent. All other tests use
 * synthetic data on a fresh PGLite DB. The real application c25b3803
 * is never referenced.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import type { DbPort } from "../registration/register.server.ts";
import { LocalStorageAdapter } from "../storage.server.ts";
import { createSqlRoutineDb } from "./match.server.ts";
import {
  correctRoutineEntryImpl,
  createRoutineUploadImpl,
  getRoutineUploadImpl,
  publishRoutineImpl,
  resolveRoutineConflictImpl,
  runRoutineExtraction,
  startRoutineExtractionImpl,
  type RoutineStorage,
} from "./admin.server.ts";
import { getMyRoutineImpl } from "./student.server.ts";

const ROUTINE_PDF = "/home/hatch/workspace/user/files/CSE_DAY__Routine_-_Autumn_2026.pdf";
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
      ('stu-b','Student B','b@e2e-test.example', true),
      ('fac-src','Faculty Src','src@e2e-test.example', true),
      ('fac-bah','Faculty Bah','bah@e2e-test.example', true);
    insert into faculty_profiles(id, user_id, short_form, approval_status)
      values ('fp-src','fac-src','SRC','APPROVED'), ('fp-bah','fac-bah','BAH','APPROVED');
    insert into admin_roles(user_id, role, university) values ('${ADMIN}','platform_admin', null);
    insert into student_profiles(user_id, full_name, phone, personal_email, university, department, batch, student_id, status)
      values ('stu-a','Student A','01000000001','a@e2e-test.example','Metropolitan University','CSE','60','232-115-001','active'),
             ('stu-b','Student B','01000000002','b@e2e-test.example','Metropolitan University','CSE','60','232-115-002','active');
    insert into departments(id, name, code) values ('d1','CSE','CSE');
    insert into programs(id, department_id, name, code) values ('p1','d1','BSc CSE','BSC-CSE');
    insert into batches(id, program_id, batch_no, name) values ('b60','p1',60,'60th'), ('b58','p1',58,'58th');
    insert into sections(id, batch_id, name) values ('s60a','b60','A'), ('s60b','b60','B'), ('s58c','b58','C');
    insert into academic_sessions(id, name, term, year, status) values ('as1','Autumn 2026','Autumn',2026,'active');
    insert into courses(id, code, title, short_form, credit) values
      ('c-ai','CSE-401','Artificial Intelligence','AI',3),
      ('c-dsp','CSE-134','Data Structure Lab','DSP',1.5);
    insert into course_offerings(id, course_id, academic_session_id, batch_id, section_id)
      values ('o-ai-a','c-ai','as1','b60','s60a'), ('o-ai-b','c-ai','as1','b60','s60b'),
             ('o-dsp','c-dsp','as1','b58','s58c');
    insert into enrollments(id, student_user_id, course_offering_id, batch_id, section_id, status)
      values ('e-a','stu-a','o-ai-a','b60','s60a','enrolled');
  `);
}

function fakeStorage(pdf: Buffer): RoutineStorage {
  return {
    put: async () => undefined,
    get: async () => ({ body: new Uint8Array(pdf), contentType: "application/pdf" }),
  };
}

describe("routine admin against the real PDF", () => {
  beforeEach(seed);

  it("extracts 600 entries, surfaces the 8 genuine conflicts, and blocks publishing", { timeout: 120000 }, async (tt) => {
    if (!existsSync(ROUTINE_PDF)) {
      tt.skip("real Routine PDF not present");
      return;
    }
    const pdf = readFileSync(ROUTINE_PDF);
    const { uploadId } = await createRoutineUploadImpl(
      ADMIN,
      { filename: "routine.pdf", base64: pdf.toString("base64") },
      { db, storage: fakeStorage(pdf) },
    );
    const started = await startRoutineExtractionImpl(ADMIN, uploadId, {
      db,
      storage: fakeStorage(pdf),
      routineDb: createSqlRoutineDb(async () => t.sql),
    });
    assert.equal(started.status, "processing");
    // The background job runs on the same process: poll until it lands.
    let preview = await getRoutineUploadImpl(ADMIN, uploadId, { db });
    for (let i = 0; i < 30 && preview.upload.status === "processing"; i += 1) {
      await new Promise((r) => setTimeout(r, 500));
      preview = await getRoutineUploadImpl(ADMIN, uploadId, { db });
    }
    assert.equal(preview.upload.status, "extracted");
    // The session is derived from inside the PDF (owner ruling
    // 2026-12-11): the Autumn 2026 routine links the seeded as1.
    assert.equal(preview.upload.academicSessionId, "as1");
    // The derived session name is stored on the summary — the page
    // shows it, so the admin can tell which session this upload
    // belongs to.
    assert.equal(preview.upload.summary.sessionName, "Autumn 2026");
    assert.equal(preview.entries.length, 600);
    // The preview header counts are counted live from the stored
    // rows, not read from the stored summary. Extraction has just
    // run against this same seeded DB, so the live counts must
    // agree with the freshly written stored summary — and they are
    // not the pre-fix shape: in this seeded DB some references do
    // resolve (32 courses, 44 faculty, 32 batch/sections), so the
    // unknown counts are below 600.
    assert.equal(preview.matchSummary.total, preview.upload.summary.total);
    assert.equal(preview.matchSummary.matched, preview.upload.summary.matched);
    assert.equal(preview.matchSummary.unknownCourse, preview.upload.summary.unknownCourse);
    assert.equal(preview.matchSummary.unknownFaculty, preview.upload.summary.unknownFaculty);
    assert.equal(preview.matchSummary.missingBatchSection, preview.upload.summary.missingBatchSection);
    assert.equal(preview.matchSummary.total, 600);
    assert.equal(preview.matchSummary.matched, 0);
    // The 8 genuine conflicts in the SOURCE routine surface here (7
    // room + 1 faculty). The total error count is higher in this test
    // because the test DB does not contain the routine's courses /
    // faculty / batches, so most entries are additionally flagged
    // unknown — each of those is a real blocking error too, and
    // publication must stay blocked until Admin seeds the academic
    // data and corrects them.
    assert.equal(preview.validation.issues.filter((x) => x.type === "overlap_room").length, 7);
    assert.equal(preview.validation.issues.filter((x) => x.type === "overlap_faculty").length, 1);
    // The error-type breakdown the page shows adds up to the error
    // total, with the conflicts as their own category.
    assert.equal(
      preview.errorTypes.reduce((n, t) => n + t.count, 0),
      preview.validation.errors,
    );
    assert.equal(
      preview.errorTypes.find((t) => t.type === "overlap_room")?.count,
      7,
    );
    assert.equal(
      preview.errorTypes.find((t) => t.type === "overlap_faculty")?.count,
      1,
    );
    assert.equal(preview.validation.publishable, false);
    await assert.rejects(publishRoutineImpl(ADMIN, uploadId, { db, tx }), /PUBLISH_BLOCKED/);
    await t.pg.close();
  });

  it("uploads + extracts the real PDF through the REAL storage adapter (no fake)", { timeout: 120000 }, async (tt) => {
    if (!existsSync(ROUTINE_PDF)) {
      tt.skip("real Routine PDF not present");
      return;
    }
    // Regression: the storage adapters used to validate every upload as an
    // ID image and rejected `application/pdf`, so routine upload failed
    // end to end even though the fake-storage tests passed.
    const root = await mkdtemp(join(tmpdir(), "uniconnect-routine-storage-"));
    try {
      const storage = new LocalStorageAdapter(root);
      const pdf = readFileSync(ROUTINE_PDF);
      const { uploadId } = await createRoutineUploadImpl(
        ADMIN,
        { filename: "routine.pdf", base64: pdf.toString("base64") },
        { db, storage },
      );
      assert.equal(await storage.exists(`routine-uploads/${uploadId}/routine.pdf`), true);
      const started = await startRoutineExtractionImpl(ADMIN, uploadId, {
        db,
        storage,
        routineDb: createSqlRoutineDb(async () => t.sql),
      });
      assert.equal(started.status, "processing");
      let preview = await getRoutineUploadImpl(ADMIN, uploadId, { db });
      for (let i = 0; i < 30 && preview.upload.status === "processing"; i += 1) {
        await new Promise((r) => setTimeout(r, 500));
        preview = await getRoutineUploadImpl(ADMIN, uploadId, { db });
      }
      assert.equal(preview.upload.status, "extracted");
      // The session is derived from inside the PDF (owner ruling
      // 2026-12-11): the Autumn 2026 routine links the seeded as1.
      assert.equal(preview.upload.academicSessionId, "as1");
      assert.equal(preview.entries.length, 600);
    } finally {
      await rm(root, { recursive: true, force: true });
      await t.pg.close();
    }
  });
});

describe("routine correction, conflict resolution and publishing", () => {
  beforeEach(seed);

  it("correcting an entry re-matches it; resolving a conflict unblocks validation", async () => {
    const { uploadId } = await createRoutineUploadImpl(
      ADMIN,
      { filename: "r.pdf", base64: Buffer.from("%PDF-1.4 fake").toString("base64") },
      { db, storage: fakeStorage(Buffer.from("%PDF-1.4 fake")) },
    );
    // The upload's session is set by extraction (Autumn 2026 -> as1);
    // these tests bypass extraction, so they link it directly.
    await t.pg.exec(`update routine_uploads set academic_session_id = 'as1' where id = '${uploadId}'`);
    // Two entries double-booked in room 503 on Sunday slot 1, plus one unknown course.
    await t.pg.exec(`
      insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, course_short_form_raw, faculty_short_form_raw, match_status)
        values ('re-1','${uploadId}','o-ai-a',0,'09:00','10:30','503','b60','s60a','AI','BAH','matched'),
               ('re-2','${uploadId}','o-ai-b',0,'09:00','10:30','503','b60','s60b','AI','SRC','matched'),
               ('re-3','${uploadId}',null,0,'10:30','12:00','405','b58','s58c','DSP','SRC','unknown_course');
    `);
    // Fix the unknown course by correcting it to a known short form with a seeded offering.
    const corrected = await correctRoutineEntryImpl(
      ADMIN,
      { entryId: "re-3", courseShortForm: "DSP", reason: "test correction" },
      { db, routineDb: createSqlRoutineDb(async () => t.sql) },
    );
    assert.equal(corrected.matchStatus, "matched");
    // Resolve the room conflict by moving the second class to another room.
    await resolveRoutineConflictImpl(
      ADMIN,
      { entryId: "re-2", action: "change_room", newRoom: "504", reason: "room clash" },
      { db },
    );
    const preview = await getRoutineUploadImpl(ADMIN, uploadId, { db });
    assert.equal(preview.validation.errors, 0);
    assert.equal(preview.validation.publishable, true);
    // Publish needs an offering for every entry: re-1/re-2 have offerings
    // (o-ai-a / o-ai-b), re-3 now matched to o-dsp.
    const published = await publishRoutineImpl(ADMIN, uploadId, { db, tx });
    assert.equal(published.versionNo, 1);
    assert.equal(published.entries, 3);
    const again = await getRoutineUploadImpl(ADMIN, uploadId, { db });
    assert.equal(again.upload.status, "published");
    assert.equal(again.versions[0].isCurrent, true);
    await t.pg.close();
  });

  it("preview header counts are counted live — a stale stored summary is ignored", async () => {
    // Live 2026-12-11: the production Autumn 2026 upload's stored
    // summary still said "0 unknown faculty · 0 missing
    // batch/section" (written at extraction time, before the
    // counting fix) while every entry's note named an unknown
    // faculty and a missing batch/section. The header must not
    // trust the stored summary.
    const { uploadId } = await createRoutineUploadImpl(
      ADMIN,
      { filename: "r.pdf", base64: Buffer.from("%PDF-1.4 fake").toString("base64") },
      { db, storage: fakeStorage(Buffer.from("%PDF-1.4 fake")) },
    );
    // A pre-fix stored summary: primary-status counts only (each
    // entry counted once, by its first failure).
    await t.pg.exec(`update routine_uploads set academic_session_id = 'as1',
      extraction_summary = '{"total":3,"matched":1,"unknownCourse":1,"unknownFaculty":1,"missingBatchSection":0,"sessionName":"Autumn 2026"}'::jsonb
      where id = '${uploadId}'`);
    await t.pg.exec(`
      insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, faculty_profile_id, course_short_form_raw, faculty_short_form_raw, match_status)
        values ('lh-1','${uploadId}',null,0,'09:00','10:30','503',null,null,null,'NOPE','ZZZ','unknown_course'),
               ('lh-2','${uploadId}',null,0,'10:30','12:00','503','b60','s60a',null,'AI','ZZZ','unknown_faculty'),
               ('lh-3','${uploadId}','o-ai-a',1,'09:00','10:30','504','b60','s60a','fp-bah','AI','BAH','matched');
    `);
    const preview = await getRoutineUploadImpl(ADMIN, uploadId, { db });
    // Live counts: lh-1 carries all three failures, lh-2 an unknown
    // faculty, lh-3 none.
    assert.deepEqual(preview.matchSummary, {
      total: 3,
      matched: 1,
      unknownCourse: 1,
      unknownFaculty: 2,
      missingBatchSection: 1,
      ambiguous: 0,
    });
    // The stored summary is untouched — and no longer the source.
    assert.equal(preview.upload.summary.unknownFaculty, 1);
    assert.equal(preview.upload.summary.missingBatchSection, 0);
    await t.pg.close();
  });

  it("refuses to resolve a conflict on a published upload — a published routine is immutable", async () => {
    const { uploadId } = await createRoutineUploadImpl(
      ADMIN,
      { filename: "r.pdf", base64: Buffer.from("%PDF-1.4 fake").toString("base64") },
      { db, storage: fakeStorage(Buffer.from("%PDF-1.4 fake")) },
    );
    // The upload's session is set by extraction (Autumn 2026 -> as1);
    // these tests bypass extraction, so they link it directly.
    await t.pg.exec(`update routine_uploads set academic_session_id = 'as1' where id = '${uploadId}'`);
    await t.pg.exec(`
      insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, course_short_form_raw, faculty_short_form_raw, match_status)
        values ('re-1','${uploadId}','o-ai-a',0,'09:00','10:30','503','b60','s60a','AI','BAH','matched');
    `);
    await publishRoutineImpl(ADMIN, uploadId, { db, tx });
    // correctRoutineEntryImpl already refused published uploads; the
    // conflict resolver did NOT — it silently mutated the live routine
    // students were reading, with no new version. Both must refuse.
    await assert.rejects(
      resolveRoutineConflictImpl(
        ADMIN,
        { entryId: "re-1", action: "change_room", newRoom: "504", reason: "after publish" },
        { db },
      ),
      /INVALID_STATUS/,
    );
    const rows = await t.sql.query<{ room: string }>(
      `select room from routine_entries where id = 're-1'`,
    );
    assert.equal(rows[0].room, "503");
    await t.pg.close();
  });

  it("a failed version insert must not strand the session with no current version", async () => {
    const mkUpload = async (suffix: string): Promise<string> => {
      const { uploadId } = await createRoutineUploadImpl(
        ADMIN,
        { filename: "r.pdf", base64: Buffer.from("%PDF-1.4 fake").toString("base64") },
        { db, storage: fakeStorage(Buffer.from("%PDF-1.4 fake")) },
      );
      // The upload's session is set by extraction (Autumn 2026 -> as1);
      // these tests bypass extraction, so they link it directly.
      await t.pg.exec(`update routine_uploads set academic_session_id = 'as1' where id = '${uploadId}'`);
      await t.pg.exec(`
        insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, course_short_form_raw, faculty_short_form_raw, match_status)
          values ('re-${suffix}','${uploadId}','o-ai-a',0,'09:00','10:30','503','b60','s60a','AI','BAH','matched');
      `);
      return uploadId;
    };
    const a = await mkUpload("a");
    const b = await mkUpload("b");
    await publishRoutineImpl(ADMIN, a, { db, tx });
    // Fault injection: the second publish's version insert fails, as
    // it would when a concurrent publish wins the same version_no
    // (unique (session, version_no)). The old clear-then-insert
    // sequence had already cleared v1 by then, stranding the session
    // with NO current version; the new insert-first sequence changes
    // nothing on failure, so v1 stays current. With the transactional
    // publish the fault is injected through the tx runner instead, and
    // the whole publish rolls back — nothing at all persists.
    const failingTx = async <T>(fn: (txDb: DbPort) => Promise<T>): Promise<T> =>
      t.pg.transaction(async (txc) => {
        const txDb: DbPort = {
          query: async (text, params = []) => {
            if (text.includes("insert into routine_versions")) {
              throw new Error('duplicate key value violates unique constraint "routine_versions_academic_session_id_version_no_key"');
            }
            return (await txc.query(text, params)).rows as Record<string, unknown>[];
          },
        };
        return fn(txDb);
      });
    await assert.rejects(publishRoutineImpl(ADMIN, b, { db, tx: failingTx }), /duplicate key/);
    const current = await t.sql.query<{ version_no: number; routine_upload_id: string }>(
      `select version_no, routine_upload_id from routine_versions where academic_session_id = 'as1' and is_current`,
    );
    assert.equal(current.length, 1);
    assert.equal(current[0].version_no, 1);
    assert.equal(current[0].routine_upload_id, a);
    // Transactional rollback: the failed publish left nothing behind
    // — upload b is still `uploaded` (its pre-publish status: this
    // test never ran extraction), no version row references it, and
    // its entries are still unlinked.
    const bUpload = await t.sql.query<{ status: string }>(
      `select status from routine_uploads where id = $1`,
      [b],
    );
    assert.equal(bUpload[0].status, "uploaded");
    const bVersions = await t.sql.query<{ n: number }>(
      `select count(*)::int as n from routine_versions where routine_upload_id = $1`,
      [b],
    );
    assert.equal(bVersions[0].n, 0);
    const bLinked = await t.sql.query<{ n: number }>(
      `select count(*)::int as n from routine_entries where routine_upload_id = $1 and routine_version_id is not null`,
      [b],
    );
    assert.equal(bLinked[0].n, 0);
    await t.pg.close();
  });

  it("rejects a non-PDF upload and refuses a non-admin", async () => {
    await assert.rejects(
      createRoutineUploadImpl(
        ADMIN,
        { filename: "r.txt", base64: Buffer.from("hello").toString("base64") },
        { db, storage: fakeStorage(Buffer.from("hello")) },
      ),
      /INVALID_FILE/,
    );
    await assert.rejects(
      createRoutineUploadImpl(
        "stu-a",
        { filename: "r.pdf", base64: Buffer.from("%PDF-1.4").toString("base64") },
        { db, storage: fakeStorage(Buffer.from("%PDF-1.4")) },
      ),
      /Forbidden/,
    );
    await t.pg.close();
  });
});

describe("student routine access", () => {
  beforeEach(seed);

  it("serves only the student's own batch/section routine; another student gets nothing", async () => {
    const { uploadId } = await createRoutineUploadImpl(
      ADMIN,
      { filename: "r.pdf", base64: Buffer.from("%PDF-1.4 fake").toString("base64") },
      { db, storage: fakeStorage(Buffer.from("%PDF-1.4 fake")) },
    );
    // The upload's session is set by extraction (Autumn 2026 -> as1);
    // these tests bypass extraction, so they link it directly.
    await t.pg.exec(`update routine_uploads set academic_session_id = 'as1' where id = '${uploadId}'`);
    await t.pg.exec(`
      insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, course_short_form_raw, faculty_short_form_raw, match_status)
        values ('re-a','${uploadId}','o-ai-a',0,'09:00','10:30','503','b60','s60a','AI','BAH','matched'),
               ('re-b','${uploadId}','o-ai-b',0,'09:00','10:30','504','b60','s60b','AI','BAH','matched');
      insert into routine_versions(id, academic_session_id, routine_upload_id, version_no, is_current)
        values ('rv-1','as1','${uploadId}',1,true);
      update routine_uploads set status = 'published' where id = '${uploadId}';
    `);
    const mine = await getMyRoutineImpl("stu-a", { db });
    assert.equal(mine.enrolled, true);
    assert.equal(mine.entries.length, 1);
    assert.equal(mine.entries[0].room, "503");
    assert.equal(mine.versionNo, 1);
    // Student B has no enrollment: no routine at all — never A's.
    const other = await getMyRoutineImpl("stu-b", { db });
    assert.equal(other.entries.length, 0);
    assert.equal(other.enrolled, false);
    await t.pg.close();
  });
});
