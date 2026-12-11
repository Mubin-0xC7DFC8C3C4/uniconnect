/**
 * Phase 2a student academic selection tests (A5, A6).
 *
 * - Option lists come only from the configured academic rows, and are
 *   empty when nothing is configured (empty state, no invented rows).
 * - Server validation: forged ids, section∉batch, batch∉department
 *   are all 400 and create no account; a partial selection is a 400.
 * - A valid selection is stored on the APPLICATION record
 *   (`verification_requests.academic_selection`, 0027) — and NO
 *   `student_profiles.batch_id` / `section_id` columns exist (0023
 *   stays dropped per A5).
 * - Re-registration stores the new selection on the new request.
 *
 * Real throwaway PGlite (all migrations applied); synthetic data only.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite } from "../test-pglite.ts";
import type { PGlite } from "@electric-sql/pglite";
import {
  getAcademicOptions,
  parseAcademicSelection,
  validateAcademicSelection,
} from "./academic-options.server.ts";
import {
  hashReregistrationToken,
  registerStudent,
  type DbPort,
} from "./register.server.ts";

async function seedAcademic(pg: PGlite): Promise<void> {
  await pg.exec(
    `insert into departments(id,name,code) values('d1','Computer Science and Engineering','CSE'),('d2','Electrical and Electronic Engineering','EEE');
     insert into programs(id,department_id,name,code) values('p1','d1','BSc CSE','BSC-CSE'),('p2','d2','BSc EEE','BSC-EEE');
     insert into batches(id,program_id,batch_no,name) values('b60','p1',60,'60th'),('b61','p2',61,'61st');
     insert into sections(id,batch_id,name) values('s60a','b60','A'),('s60b','b60','B'),('s61a','b61','A')`,
  );
}

const baseInput = {
  fullName: "Ayesha Rahman",
  studentId: "232-115-310",
  phone: "+8801712345678",
  personalEmail: "ayesha@e2e-test.example",
  password: "CorrectHorse9!",
  confirmPassword: "CorrectHorse9!",
};

describe("getAcademicOptions", () => {
  it("returns empty lists when nothing is configured (empty state)", async () => {
    const { pg } = await createTestPglite();
    const db: DbPort = {
      query: async (text, params = []) => (await pg.query(text, params)).rows as Record<string, unknown>[],
    };
    const options = await getAcademicOptions(db);
    assert.deepEqual(options, { departments: [], programs: [], batches: [], sections: [] });
  });

  it("returns the configured rows, ordered for the dropdowns", async () => {
    const { pg } = await createTestPglite();
    await seedAcademic(pg);
    const db: DbPort = {
      query: async (text, params = []) => (await pg.query(text, params)).rows as Record<string, unknown>[],
    };
    const options = await getAcademicOptions(db);
    assert.equal(options.departments.length, 2);
    assert.equal(options.programs.length, 2);
    assert.equal(options.batches.length, 2);
    assert.equal(options.sections.length, 3);
    assert.equal(options.batches.find((b) => b.id === "b60")?.batchNo, 60);
  });
});

describe("validateAcademicSelection", () => {
  let pg: PGlite;
  let db: DbPort;
  beforeEach(async () => {
    ({ pg } = await createTestPglite());
    await seedAcademic(pg);
    db = {
      query: async (text, params = []) => (await pg.query(text, params)).rows as Record<string, unknown>[],
    };
  });

  it("resolves a consistent selection with display names", async () => {
    const resolved = await validateAcademicSelection(db, {
      departmentId: "d1",
      batchId: "b60",
      sectionId: "s60a",
    });
    assert.equal(resolved.departmentName, "Computer Science and Engineering");
    assert.equal(resolved.batchNo, 60);
    assert.equal(resolved.sectionName, "A");
    assert.equal(resolved.programId, "p1");
  });

  it("rejects a forged department id", async () => {
    await assert.rejects(
      () => validateAcademicSelection(db, { departmentId: "d-nope", batchId: "b60", sectionId: "s60a" }),
      /department does not exist/,
    );
  });

  it("rejects a forged batch id", async () => {
    await assert.rejects(
      () => validateAcademicSelection(db, { departmentId: "d1", batchId: "b-nope", sectionId: "s60a" }),
      /batch does not exist/,
    );
  });

  it("rejects a forged section id", async () => {
    await assert.rejects(
      () => validateAcademicSelection(db, { departmentId: "d1", batchId: "b60", sectionId: "s-nope" }),
      /section does not exist/,
    );
  });

  it("rejects a section from another batch", async () => {
    await assert.rejects(
      () => validateAcademicSelection(db, { departmentId: "d1", batchId: "b60", sectionId: "s61a" }),
      /section does not belong to the selected batch/,
    );
  });

  it("rejects a batch from another department", async () => {
    await assert.rejects(
      () => validateAcademicSelection(db, { departmentId: "d1", batchId: "b61", sectionId: "s61a" }),
      /batch does not belong to the selected department/,
    );
  });

  it("rejects a partial selection (no silent completion)", async () => {
    assert.throws(
      () => parseAcademicSelection({ departmentId: "d1", batchId: "b60", sectionId: null }),
      /together/,
    );
    assert.equal(parseAcademicSelection({}), null);
  });
});

describe("registerStudent stores the selection on the application record", () => {
  let pg: PGlite;
  beforeEach(async () => {
    ({ pg } = await createTestPglite());
    await seedAcademic(pg);
  });

  /** Run registerStudent's transaction against this file's PGlite. */
  function run<T>(fn: (db: DbPort) => Promise<T>): Promise<T> {
    return pg.transaction(async (tx) => {
      const db: DbPort = {
        query: async (text, params = []) =>
          (await tx.query(text, params)).rows as Record<string, unknown>[],
      };
      return fn(db);
    }) as Promise<T>;
  }

  it("stores a valid selection on verification_requests + display text on the profile", async () => {
    const result = await registerStudent(
      { ...baseInput, departmentId: "d1", batchId: "b60", sectionId: "s60a" },
      { db: run },
    );
    assert.equal(result.status, "pending_review");
    const req = await pg.query<{ academic_selection: Record<string, unknown> }>(
      `select academic_selection from verification_requests where id = $1`,
      [result.verificationRequestId],
    );
    assert.equal(req.rows[0].academic_selection.departmentId, "d1");
    assert.equal(req.rows[0].academic_selection.batchId, "b60");
    assert.equal(req.rows[0].academic_selection.sectionId, "s60a");
    assert.equal(req.rows[0].academic_selection.departmentName, "Computer Science and Engineering");
    assert.equal(req.rows[0].academic_selection.batchNo, 60);
    assert.equal(req.rows[0].academic_selection.sectionName, "A");
    const prof = await pg.query<{ department: string | null; batch: string | null }>(
      `select department, batch from student_profiles where user_id = $1`,
      [result.userId],
    );
    assert.equal(prof.rows[0].department, "Computer Science and Engineering");
    assert.equal(prof.rows[0].batch, "60");
  });

  it("refuses a forged selection with 400 and creates no account", async () => {
    await assert.rejects(
      () =>
        registerStudent(
          { ...baseInput, departmentId: "d1", batchId: "b60", sectionId: "s61a" },
          { db: run },
        ),
      (err: unknown) =>
        err instanceof Error &&
        (err as { code?: string }).code === "INVALID_ACADEMIC_SELECTION" &&
        (err as { status?: number }).status === 400,
    );
    const users = await pg.query<{ n: number }>(`select count(*)::int as n from "user"`);
    assert.equal(users.rows[0].n, 0);
  });

  it("registers without a selection when none was submitted (academic_selection '{}')", async () => {
    const result = await registerStudent(baseInput, { db: run });
    assert.equal(result.status, "pending_review");
    const req = await pg.query<{ academic_selection: Record<string, unknown> }>(
      `select academic_selection from verification_requests where id = $1`,
      [result.verificationRequestId],
    );
    assert.deepEqual(req.rows[0].academic_selection, {});
  });

  it("adds NO student_profiles.batch_id / section_id columns (A5: 0023 stays dropped)", async () => {
    const cols = await pg.query<{ column_name: string }>(
      `select column_name from information_schema.columns
        where table_name = 'student_profiles'
          and column_name in ('batch_id', 'section_id')`,
    );
    assert.equal(cols.rows.length, 0);
  });

  it("stores the new selection on re-registration (rejected applicant, OTP-gated)", async () => {
    // Seed a rejected application + a live re-registration token.
    await pg.exec(
      `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       values ('u-rej', 'Ayesha Rahman', 'ayesha@e2e-test.example', false, now(), now());
       insert into student_profiles (user_id, full_name, phone, personal_email, student_id, status)
         values ('u-rej', 'Ayesha Rahman', '+8801712345678', 'ayesha@e2e-test.example', '232115310', 'rejected');
       insert into verification_requests (id, user_id, status) values ('r-old', 'u-rej', 'rejected')`,
    );
    await pg.query(
      `insert into reregistration_tokens (token_hash, user_id, identifier, expires_at)
       values ($1, 'u-rej', 'ayesha@e2e-test.example', now() + interval '30 minutes')`,
      [hashReregistrationToken("test-token-123")],
    );
    const result = await registerStudent(
      {
        ...baseInput,
        departmentId: "d1",
        batchId: "b60",
        sectionId: "s60b",
        reregistrationToken: "test-token-123",
      },
      { db: run },
    );
    assert.equal(result.reRegistered, true);
    const req = await pg.query<{ academic_selection: Record<string, unknown> }>(
      `select academic_selection from verification_requests where id = $1`,
      [result.verificationRequestId],
    );
    assert.equal(req.rows[0].academic_selection.sectionId, "s60b");
    assert.equal(req.rows[0].academic_selection.sectionName, "B");
  });
});

describe("0027 academic_selection shape CHECK (L-10 fold)", () => {
  it("admits {} and the full selection object; rejects partial, mistyped, and non-object values", async () => {
    const { pg } = await createTestPglite();
    await pg.exec(
      `insert into "user"(id,name,email,"emailVerified") values('u-sel','Sel','sel@e2e-test.example',true);`,
    );
    const insert = (id: string, json: string) =>
      pg.exec(
        `insert into verification_requests(id,user_id,status,academic_selection) values('${id}','u-sel','rejected','${json}'::jsonb)`,
      );
    // Admitted: no selection collected, and the full object the app writes.
    await insert(
      "vr-empty",
      "{}",
    );
    await insert(
      "vr-full",
      '{"departmentId":"d1","batchId":"b60","sectionId":"s60a","programId":"p1","departmentName":"CSE","batchNo":60,"batchName":"60th","sectionName":"A"}',
    );
    // Rejected: a missing id (the old NULL-CHECK trap: jsonb_typeof of
    // a missing key is NULL, so the ? operators must force FALSE).
    await assert.rejects(
      () => insert("vr-partial", '{"departmentId":"d1","batchId":"b60"}'),
      /check constraint/i,
      "a selection missing sectionId must be refused",
    );
    // Rejected: a mistyped id.
    await assert.rejects(
      () =>
        insert(
          "vr-typed",
          '{"departmentId":"d1","batchId":60,"sectionId":"s60a"}',
        ),
      /check constraint/i,
      "a numeric batchId must be refused",
    );
    // Rejected: not an object at all.
    await assert.rejects(
      () => insert("vr-array", '["d1","b60","s60a"]'),
      /check constraint/i,
      "an array must be refused",
    );
    const rows = await pg.query<{ id: string }>(
      `select id from verification_requests order by id`,
    );
    assert.deepEqual(
      rows.rows.map((r) => r.id),
      ["vr-empty", "vr-full"],
    );
    await pg.close();
  });
});
