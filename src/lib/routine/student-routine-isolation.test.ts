/**
 * Student routine isolation + version traceability (Phase 2C §2).
 *
 * `getMyRoutineImpl` was verified by reading (server-derived from
 * the caller's own latest active enrollment; no batch/section/student
 * parameter exists to forge). These tests prove it against a
 * throwaway PGlite with the REAL migrations:
 * - two students in DIFFERENT sections of the same batch/session see
 *   only their own section's classes — a call made as student B can
 *   never return student A's timetable, and there is no parameter a
 *   caller could supply to ask for another section;
 * - a student with no enrollment gets `enrolled: false` and no
 *   entries; a non-active student is refused;
 * - version info is the CURRENT version (versionNo + publishedAt),
 *   and after a second publish the student sees only the new
 *   version's entries (old versions stay queryable via their
 *   routine_version_id — see routine-version-link.test.ts).
 *
 * All data is synthetic (*.e2e-test.example). No production data.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import type { DbPort } from "../registration/register.server.ts";
import { getMyRoutineImpl } from "./student.server.ts";
import {
  createRoutineUploadImpl,
  publishRoutineImpl,
  type RoutineStorage,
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

function fakeStorage(): RoutineStorage {
  return {
    put: async () => undefined,
    get: async () => ({ body: new Uint8Array(Buffer.from("%PDF-1.4 fake")), contentType: "application/pdf" }),
  };
}

async function seed() {
  t = await createTestPglite();
  db = { query: async (text, params = []) => t.sql.query(text, params) };
  await t.pg.exec(`
    insert into "user"(id, name, email, "emailVerified") values
      ('${ADMIN}','Admin','admin@e2e-test.example', true),
      ('stu-a','Student A','a@e2e-test.example', true),
      ('stu-b','Student B','b@e2e-test.example', true),
      ('stu-c','Student C','c@e2e-test.example', true),
      ('stu-d','Student D','d@e2e-test.example', true);
    insert into admin_roles(user_id, role, university) values ('${ADMIN}','platform_admin', null);
    insert into student_profiles(user_id, full_name, phone, personal_email, student_id, status)
      values ('stu-a','Student A','01000000001','a@e2e-test.example','232-115-001','active'),
             ('stu-b','Student B','01000000002','b@e2e-test.example','232-115-002','active'),
             ('stu-c','Student C','01000000003','c@e2e-test.example','232-115-003','active'),
             ('stu-d','Student D','01000000004','d@e2e-test.example','232-115-004','pending_review');
    insert into departments(id, name, code) values ('d1','CSE','CSE');
    insert into programs(id, department_id, name, code) values ('p1','d1','BSc CSE','BSC-CSE');
    insert into batches(id, program_id, batch_no, name) values ('b60','p1',60,'60th');
    insert into sections(id, batch_id, name) values ('s60a','b60','A'), ('s60b','b60','B');
    insert into academic_sessions(id, name, term, year, status) values ('as1','Autumn 2026','Autumn',2026,'active');
    insert into courses(id, code, title, short_form, credit) values
      ('c-ai','CSE-401','Artificial Intelligence','AI',3);
    insert into course_offerings(id, course_id, academic_session_id, batch_id, section_id)
      values ('o-ai-a','c-ai','as1','b60','s60a'),
             ('o-ai-b','c-ai','as1','b60','s60b');
    insert into enrollments(id, student_user_id, course_offering_id, batch_id, section_id)
      values ('e-a','stu-a','o-ai-a','b60','s60a'),
             ('e-b','stu-b','o-ai-b','b60','s60b');
  `);
}

async function publishWithEntries(
  entriesSql: string,
): Promise<{ uploadId: string; versionNo: number }> {
  const { uploadId } = await createRoutineUploadImpl(
    ADMIN,
    { filename: "r.pdf", base64: Buffer.from("%PDF-1.4 fake").toString("base64") },
    { db, storage: fakeStorage() },
  );
  // The upload's session is set by extraction (Autumn 2026 -> as1);
  // these tests bypass extraction, so they link it directly.
  await t.pg.exec(`update routine_uploads set academic_session_id = 'as1' where id = '${uploadId}'`);
  await t.pg.exec(entriesSql.replaceAll("UPLOAD", uploadId));
  const published = await publishRoutineImpl(ADMIN, uploadId, { db, tx });
  return { uploadId, versionNo: published.versionNo };
}

describe("getMyRoutineImpl isolation (Phase 2C)", () => {
  beforeEach(seed);

  it("each student sees only their own section's classes — no forged batch/section can change that", async () => {
    await publishWithEntries(`
      insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, course_short_form_raw, match_status)
        values ('re-a','UPLOAD','o-ai-a',0,'09:00','10:30','503','b60','s60a','AI','matched'),
               ('re-b','UPLOAD','o-ai-b',0,'09:00','10:30','504','b60','s60b','AI','matched'),
               ('re-a2','UPLOAD','o-ai-a',1,'09:00','10:30','503','b60','s60a','AI','matched');
    `);
    const mineA = await getMyRoutineImpl("stu-a", { db });
    const mineB = await getMyRoutineImpl("stu-b", { db });
    assert.equal(mineA.enrolled, true);
    assert.equal(mineA.batchNo, 60);
    assert.equal(mineA.section, "A");
    assert.deepEqual(
      mineA.entries.map((e) => e.room),
      ["503", "503"],
      "A sees only section A classes",
    );
    assert.equal(mineB.section, "B");
    assert.deepEqual(
      mineB.entries.map((e) => e.room),
      ["504"],
      "B sees only section B classes — never A's 503 classes",
    );
    // The function takes ONLY the session userId: there is no
    // batch/section/student parameter anywhere in its signature, so
    // a caller cannot ask for another section even in principle.
    assert.equal(getMyRoutineImpl.length, 1, "getMyRoutineImpl(userId) takes no section parameter");
    assert.equal(mineA.versionNo, 1);
    assert.ok(mineA.publishedAt, "version info (published date) is returned");
    assert.equal(mineA.sessionName, "Autumn 2026");
    await t.pg.close();
  });

  it("a student with no enrollment sees an empty routine, and a non-active student is refused", async () => {
    await publishWithEntries(`
      insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, course_short_form_raw, match_status)
        values ('re-a','UPLOAD','o-ai-a',0,'09:00','10:30','503','b60','s60a','AI','matched');
    `);
    const none = await getMyRoutineImpl("stu-c", { db });
    assert.equal(none.enrolled, false);
    assert.deepEqual(none.entries, []);
    assert.equal(none.versionNo, null);
    await assert.rejects(() => getMyRoutineImpl("stu-d", { db }), /not active|403/i);
    await t.pg.close();
  });

  it("after a second publish the student sees only the new version's entries", async () => {
    const v1 = await publishWithEntries(`
      insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, course_short_form_raw, match_status)
        values ('re-v1','UPLOAD','o-ai-a',0,'09:00','10:30','503','b60','s60a','AI','matched');
    `);
    assert.equal(v1.versionNo, 1);
    let mine = await getMyRoutineImpl("stu-a", { db });
    assert.equal(mine.entries[0].room, "503");
    const v2 = await publishWithEntries(`
      insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, course_short_form_raw, match_status)
        values ('re-v2','UPLOAD','o-ai-a',0,'09:00','10:30','509','b60','s60a','AI','matched');
    `);
    assert.equal(v2.versionNo, 2);
    mine = await getMyRoutineImpl("stu-a", { db });
    assert.equal(mine.versionNo, 2);
    assert.deepEqual(
      mine.entries.map((e) => e.room),
      ["509"],
      "the superseded v1 room 503 class must not appear",
    );
    // Old version stays queryable: v1's entry still carries its version link.
    const old = await t.sql.query<{ routine_version_id: string | null }>(
      `select routine_version_id from routine_entries where id = 're-v1'`,
    );
    assert.ok(old[0].routine_version_id, "v1 entry keeps its routine_version_id");
    await t.pg.close();
  });
});
