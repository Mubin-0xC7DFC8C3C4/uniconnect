/**
 * Phase 2a enrollment writer tests (A6).
 *
 * `createEnrollment` (one student, one offering) and
 * `createEnrollmentsForBatchSection` (every offering of a batch +
 * section in the ACTIVE session). Idempotent re-runs, no invention
 * when no active session / no offerings exist, and batch + section
 * always copied from the offering — never from the caller.
 *
 * Real throwaway PGlite; synthetic data only. The approval
 * transaction's own enrollment CTE (in `review.server.ts`, not
 * importable under `node:test`) is pinned by source in
 * `review.server.test.ts`.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite } from "../test-pglite.ts";
import type { PGlite } from "@electric-sql/pglite";
import type { DbPort } from "../registration/register.server.ts";
import {
  createEnrollment,
  createEnrollmentsForBatchSection,
} from "./enrollments.server.ts";

async function seed(pg: PGlite): Promise<void> {
  await pg.exec(
    `insert into "user"(id, name, email, "emailVerified") values
      ('stu-1','Student One','one@e2e-test.example', true),
      ('stu-2','Student Two','two@e2e-test.example', true);
     insert into student_profiles(user_id, full_name, phone, personal_email, student_id, status)
       values ('stu-1','Student One','01000000001','one@e2e-test.example','232-115-001','pending_review'),
              ('stu-2','Student Two','01000000002','two@e2e-test.example','232-115-002','pending_review');
     insert into departments(id, name, code) values ('d1','CSE','CSE');
     insert into programs(id, department_id, name, code) values ('p1','d1','BSc CSE','BSC-CSE');
     insert into batches(id, program_id, batch_no, name) values ('b60','p1',60,'60th');
     insert into sections(id, batch_id, name) values ('s60a','b60','A');
     insert into academic_sessions(id, name, term, year, status)
       values ('as1','Autumn 2026','Autumn',2026,'active'),
              ('as2','Spring 2027','Spring',2027,'upcoming');
     insert into courses(id, code, title, short_form) values
       ('c-ai','CSE-421','Artificial Intelligence','AI'),
       ('c-dsp','CSE-134','Data Structures Lab','DSP');
     insert into course_offerings(id, course_id, academic_session_id, batch_id, section_id)
       values ('o-ai','c-ai','as1','b60','s60a'),
              ('o-dsp','c-dsp','as1','b60','s60a'),
              ('o-ai-next','c-ai','as2','b60','s60a')`,
  );
}

describe("createEnrollment", () => {
  let pg: PGlite;
  let db: DbPort;
  beforeEach(async () => {
    ({ pg } = await createTestPglite());
    await seed(pg);
    db = {
      query: async (text, params = []) => (await pg.query(text, params)).rows as Record<string, unknown>[],
    };
  });

  it("enrols one student in one offering, copying batch/section from the offering", async () => {
    const result = await createEnrollment(db, { studentUserId: "stu-1", courseOfferingId: "o-ai" });
    assert.equal(result.alreadyEnrolled, false);
    assert.ok(result.enrollmentId);
    assert.equal(result.batchId, "b60");
    assert.equal(result.sectionId, "s60a");
    const rows = await pg.query<{ n: number }>(`select count(*)::int as n from enrollments`);
    assert.equal(rows.rows[0].n, 1);
  });

  it("is idempotent: a second enrolment in the same offering is a no-op, not an error", async () => {
    await createEnrollment(db, { studentUserId: "stu-1", courseOfferingId: "o-ai" });
    const again = await createEnrollment(db, { studentUserId: "stu-1", courseOfferingId: "o-ai" });
    assert.equal(again.alreadyEnrolled, true);
    const rows = await pg.query<{ n: number }>(`select count(*)::int as n from enrollments`);
    assert.equal(rows.rows[0].n, 1);
  });

  it("refuses an unknown offering and an unknown student", async () => {
    await assert.rejects(
      () => createEnrollment(db, { studentUserId: "stu-1", courseOfferingId: "o-nope" }),
      /offering not found/i,
    );
    await assert.rejects(
      () => createEnrollment(db, { studentUserId: "stu-nope", courseOfferingId: "o-ai" }),
      /student not found/i,
    );
  });
});

describe("createEnrollmentsForBatchSection", () => {
  let pg: PGlite;
  let db: DbPort;
  beforeEach(async () => {
    ({ pg } = await createTestPglite());
    await seed(pg);
    db = {
      query: async (text, params = []) => (await pg.query(text, params)).rows as Record<string, unknown>[],
    };
  });

  it("enrols in every ACTIVE-session offering of the batch+section (not the upcoming session's)", async () => {
    const result = await createEnrollmentsForBatchSection(db, {
      studentUserId: "stu-1",
      batchId: "b60",
      sectionId: "s60a",
    });
    assert.equal(result.noActiveSession, false);
    assert.deepEqual(result.createdOfferingIds.sort(), ["o-ai", "o-dsp"]);
    assert.deepEqual(result.alreadyEnrolledOfferingIds, []);
    const rows = await pg.query<{ course_offering_id: string }>(
      `select course_offering_id from enrollments where student_user_id = 'stu-1' order by course_offering_id`,
    );
    assert.deepEqual(
      rows.rows.map((r) => r.course_offering_id),
      ["o-ai", "o-dsp"],
    );
  });

  it("is idempotent across re-runs", async () => {
    await createEnrollmentsForBatchSection(db, { studentUserId: "stu-1", batchId: "b60", sectionId: "s60a" });
    const again = await createEnrollmentsForBatchSection(db, { studentUserId: "stu-1", batchId: "b60", sectionId: "s60a" });
    assert.deepEqual(again.createdOfferingIds, []);
    assert.deepEqual(again.alreadyEnrolledOfferingIds.sort(), ["o-ai", "o-dsp"]);
  });

  it("invents nothing when no session is active", async () => {
    await pg.exec(`update academic_sessions set status = 'closed' where id = 'as1'`);
    const result = await createEnrollmentsForBatchSection(db, {
      studentUserId: "stu-1",
      batchId: "b60",
      sectionId: "s60a",
    });
    assert.equal(result.noActiveSession, true);
    assert.deepEqual(result.createdOfferingIds, []);
    const rows = await pg.query<{ n: number }>(`select count(*)::int as n from enrollments`);
    assert.equal(rows.rows[0].n, 0);
  });

  it("invents nothing when the batch+section has no offerings in the active session", async () => {
    const result = await createEnrollmentsForBatchSection(db, {
      studentUserId: "stu-1",
      batchId: "b60",
      sectionId: "s-nope",
    });
    assert.equal(result.noActiveSession, false);
    assert.deepEqual(result.createdOfferingIds, []);
    const rows = await pg.query<{ n: number }>(`select count(*)::int as n from enrollments`);
    assert.equal(rows.rows[0].n, 0);
  });
});
