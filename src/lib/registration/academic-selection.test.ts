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
  isAcademicConfigured,
  parseAcademicSelection,
  parsePendingAcademicSelection,
  parsePendingAcademicSelectionInput,
  parseStoredAcademicSelection,
  pendingAcademicSelectionJson,
  readOrResolveAcademicSelection,
  resolvePendingAcademicSelection,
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
    assert.deepEqual(options, {
      departments: [],
      programs: [],
      batches: [],
      sections: [],
      configured: false,
    });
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
    assert.equal(options.configured, true, "a complete chain is configured");
  });

  it("a partial seed is NOT configured (no dead dropdown)", async () => {
    const { pg } = await createTestPglite();
    const db: DbPort = {
      query: async (text, params = []) => (await pg.query(text, params)).rows as Record<string, unknown>[],
    };
    // Departments only.
    await pg.exec(`insert into departments(id,name,code) values('d1','CSE','CSE')`);
    assert.equal((await getAcademicOptions(db)).configured, false);
    // + programme + batch, still no section.
    await pg.exec(
      `insert into programs(id,department_id,name,code) values('p1','d1','BSc CSE','BSC-CSE');
       insert into batches(id,program_id,batch_no,name) values('b60','p1',60,'60th')`,
    );
    assert.equal((await getAcademicOptions(db)).configured, false);
    // Completing the chain flips it — the note disappears.
    await pg.exec(`insert into sections(id,batch_id,name) values('s60a','b60','A')`);
    assert.equal((await getAcademicOptions(db)).configured, true);
  });

  it("isAcademicConfigured requires the whole chain to link up", () => {
    const base = {
      departments: [{ id: "d1", name: "CSE", code: "CSE" }],
      programs: [{ id: "p1", departmentId: "d1", name: "BSc", code: "BSC" }],
      batches: [{ id: "b60", programId: "p1", batchNo: 60, name: "60th" }],
      sections: [{ id: "s60a", batchId: "b60", name: "A" }],
    };
    assert.equal(isAcademicConfigured(base), true);
    assert.equal(
      isAcademicConfigured({ ...base, sections: [{ id: "sx", batchId: "b-nope", name: "A" }] }),
      false,
      "a section of an unknown batch completes nothing",
    );
    assert.equal(
      isAcademicConfigured({
        ...base,
        programs: [{ id: "p1", departmentId: "d-nope", name: "BSc", code: "BSC" }],
      }),
      false,
      "a programme of an unknown department completes nothing",
    );
    assert.equal(isAcademicConfigured({ ...base, sections: [] }), false);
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
    // Admitted (Part 2, 0044): the pending free-text selection — no
    // ids, `pending: true`, display values only.
    await insert(
      "vr-pending",
      '{"departmentName":"CSE","batchNo":60,"sectionName":"A","pending":true}',
    );
    // Rejected: a half-resolved shape (ids + pending) is neither a
    // resolved selection nor a pending one.
    await assert.rejects(
      () =>
        insert(
          "vr-half",
          '{"departmentId":"d1","batchId":"b60","sectionId":"s60a","departmentName":"CSE","batchNo":60,"sectionName":"A","pending":true}',
        ),
      /check constraint/i,
      "ids plus pending:true must be refused",
    );
    // Rejected: a pending shape with a mistyped batchNo.
    await assert.rejects(
      () =>
        insert(
          "vr-pending-typed",
          '{"departmentName":"CSE","batchNo":"60","sectionName":"A","pending":true}',
        ),
      /check constraint/i,
      "a pending shape with a string batchNo must be refused",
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
      ["vr-empty", "vr-full", "vr-pending"],
    );
    await pg.close();
  });
});

// ── Part 2: pending free-text selection (owner directive 2026-12-11) ────────

describe("parsePendingAcademicSelectionInput", () => {
  it("accepts a valid trio, canonicalising department and section case", () => {
    assert.deepEqual(
      parsePendingAcademicSelectionInput({ department: "cse", batch: "60", section: "a" }),
      { departmentName: "CSE", batchNo: 60, sectionName: "A" },
    );
  });

  it("accepts the combined section labels the routine carries", () => {
    for (const section of ["B+I B", "C+G C", "D+E+F+G F", "I+J J", "A/B", "A"]) {
      assert.equal(
        parsePendingAcademicSelectionInput({ department: "CSE", batch: "60", section })?.sectionName,
        section,
        section,
      );
    }
  });

  it("returns null when nothing was submitted (legacy display-only path)", () => {
    assert.equal(parsePendingAcademicSelectionInput({}), null);
    assert.equal(
      parsePendingAcademicSelectionInput({ department: null, batch: null, section: null }),
      null,
    );
  });

  it("refuses a section without its department + batch — never silently completed", () => {
    assert.throws(
      () => parsePendingAcademicSelectionInput({ department: null, batch: null, section: "A" }),
      /together/,
    );
    assert.throws(
      () => parsePendingAcademicSelectionInput({ department: "CSE", batch: null, section: "A" }),
      /together/,
    );
  });

  it("department + batch without a section is legacy display-only, not a selection (no error, no selection)", () => {
    assert.equal(
      parsePendingAcademicSelectionInput({ department: "CSE", batch: "60", section: null }),
      null,
    );
  });

  it("refuses a department outside the university's list", () => {
    assert.throws(
      () => parsePendingAcademicSelectionInput({ department: "Physics", batch: "60", section: "A" }),
      /department from the list/,
    );
  });

  it("refuses a batch that is not 1–3 digits (a year is not a batch number)", () => {
    assert.throws(
      () => parsePendingAcademicSelectionInput({ department: "CSE", batch: "2023", section: "A" }),
      /batch number/,
    );
    assert.throws(
      () => parsePendingAcademicSelectionInput({ department: "CSE", batch: "abc", section: "A" }),
      /batch number/,
    );
  });

  it("refuses a malformed section", () => {
    assert.throws(
      () => parsePendingAcademicSelectionInput({ department: "CSE", batch: "60", section: "AB" }),
      /section/,
    );
    assert.throws(
      () => parsePendingAcademicSelectionInput({ department: "CSE", batch: "60", section: "A1" }),
      /section/,
    );
  });
});

describe("pending shape round-trip + parser separation", () => {
  it("pending JSON round-trips through parsePendingAcademicSelection", () => {
    const json = pendingAcademicSelectionJson({ departmentName: "CSE", batchNo: 60, sectionName: "A" });
    assert.deepEqual(json, { departmentName: "CSE", batchNo: 60, sectionName: "A", pending: true });
    assert.deepEqual(parsePendingAcademicSelection(json), {
      departmentName: "CSE",
      batchNo: 60,
      sectionName: "A",
    });
  });

  it("a resolved shape parses as null for pending, and a pending shape as null for resolved", () => {
    const pending = pendingAcademicSelectionJson({ departmentName: "CSE", batchNo: 60, sectionName: "A" });
    assert.equal(parseStoredAcademicSelection(pending), null);
    const resolved = {
      departmentId: "d1", batchId: "b60", sectionId: "s60a",
      departmentName: "CSE", batchNo: 60, batchName: "60th", sectionName: "A",
    };
    assert.equal(parsePendingAcademicSelection(resolved), null);
    assert.notEqual(parseStoredAcademicSelection(resolved), null);
  });

  it("a half-resolved shape (ids + pending) parses as neither", () => {
    const half = {
      departmentId: "d1", batchId: "b60", sectionId: "s60a",
      departmentName: "CSE", batchNo: 60, sectionName: "A", pending: true,
    };
    assert.equal(parsePendingAcademicSelection(half), null);
  });
});

describe("resolvePendingAcademicSelection", () => {
  let pg: PGlite;
  let db: DbPort;
  beforeEach(async () => {
    ({ pg } = await createTestPglite());
    await seedAcademic(pg);
    db = {
      query: async (text, params = []) => (await pg.query(text, params)).rows as Record<string, unknown>[],
    };
  });

  it("resolves CSE/60/A to the configured ids (code match)", async () => {
    const resolved = await resolvePendingAcademicSelection(db, {
      departmentName: "CSE",
      batchNo: 60,
      sectionName: "A",
    });
    assert.equal(resolved.departmentId, "d1");
    assert.equal(resolved.batchId, "b60");
    assert.equal(resolved.sectionId, "s60a");
    assert.equal(resolved.departmentName, "Computer Science and Engineering");
  });

  it("resolves by department NAME too (full name, case-insensitive)", async () => {
    const resolved = await resolvePendingAcademicSelection(db, {
      departmentName: "computer science and engineering",
      batchNo: 60,
      sectionName: "a",
    });
    assert.equal(resolved.departmentId, "d1");
    assert.equal(resolved.sectionId, "s60a");
  });

  it("names the unmatched department", async () => {
    await assert.rejects(
      () => resolvePendingAcademicSelection(db, { departmentName: "Physics", batchNo: 60, sectionName: "A" }),
      /No department "Physics"/,
    );
  });

  it("names the unmatched batch", async () => {
    await assert.rejects(
      () => resolvePendingAcademicSelection(db, { departmentName: "CSE", batchNo: 99, sectionName: "A" }),
      /No batch 99 is set up for CSE/,
    );
  });

  it("names the unmatched section", async () => {
    await assert.rejects(
      () => resolvePendingAcademicSelection(db, { departmentName: "CSE", batchNo: 60, sectionName: "Z" }),
      /No section "Z" is set up for batch 60/,
    );
  });
});

describe("readOrResolveAcademicSelection", () => {
  let pg: PGlite;
  let db: DbPort;
  beforeEach(async () => {
    ({ pg } = await createTestPglite());
    await seedAcademic(pg);
    await pg.exec(
      `insert into "user"(id,name,email,"emailVerified") values
        ('u-pend','Pending One','pend@e2e-test.example',true),
        ('u-res','Resolved One','res@e2e-test.example',true),
        ('u-none','No Sel','none@e2e-test.example',true);
       insert into verification_requests(id,user_id,status,submitted_at,academic_selection) values
        ('r-pend','u-pend','approved',now(),'{"departmentName":"CSE","batchNo":60,"sectionName":"A","pending":true}'::jsonb),
        ('r-res','u-res','approved',now(),'{"departmentId":"d1","batchId":"b60","sectionId":"s60a","departmentName":"CSE","batchNo":60,"batchName":"60th","sectionName":"A"}'::jsonb),
        ('r-none','u-none','approved',now(),'{}'::jsonb)`,
    );
    db = {
      query: async (text, params = []) => (await pg.query(text, params)).rows as Record<string, unknown>[],
    };
  });

  it("resolves a pending selection and persists the resolved shape on the application", async () => {
    const resolved = await readOrResolveAcademicSelection(db, "u-pend");
    assert.equal(resolved?.departmentId, "d1");
    assert.equal(resolved?.batchId, "b60");
    assert.equal(resolved?.sectionId, "s60a");
    const row = await pg.query<{ academic_selection: Record<string, unknown> }>(
      `select academic_selection from verification_requests where id = 'r-pend'`,
    );
    assert.equal(row.rows[0].academic_selection.departmentId, "d1");
    assert.equal(row.rows[0].academic_selection.pending, undefined);
    // A second read is a plain resolved selection (no re-resolution).
    assert.equal((await readOrResolveAcademicSelection(db, "u-pend"))?.sectionId, "s60a");
  });

  it("returns a resolved selection as-is", async () => {
    assert.equal((await readOrResolveAcademicSelection(db, "u-res"))?.sectionId, "s60a");
  });

  it("returns null when nothing is on file", async () => {
    assert.equal(await readOrResolveAcademicSelection(db, "u-none"), null);
  });

  it("throws, naming the unmatched part, when the pending values match no rows", async () => {
    await pg.exec(
      `insert into "user"(id,name,email,"emailVerified") values('u-bad','Bad Batch','bad@e2e-test.example',true);
       insert into verification_requests(id,user_id,status,submitted_at,academic_selection) values
        ('r-bad','u-bad','approved',now(),'{"departmentName":"CSE","batchNo":99,"sectionName":"A","pending":true}'::jsonb)`,
    );
    await assert.rejects(
      () => readOrResolveAcademicSelection(db, "u-bad"),
      /No batch 99 is set up for CSE/,
    );
    // The pending shape is untouched after a failed resolution.
    const row = await pg.query<{ academic_selection: Record<string, unknown> }>(
      `select academic_selection from verification_requests where id = 'r-bad'`,
    );
    assert.equal(row.rows[0].academic_selection.pending, true);
  });
});

describe("registerStudent stores the pending trio (Part 2)", () => {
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

  it("stores the pending shape + display text when nothing was picked from lists", async () => {
    const result = await registerStudent(
      { ...baseInput, department: "CSE", batch: "60", section: "A" },
      { db: run },
    );
    assert.equal(result.status, "pending_review");
    const req = await pg.query<{ academic_selection: Record<string, unknown> }>(
      `select academic_selection from verification_requests where id = $1`,
      [result.verificationRequestId],
    );
    assert.deepEqual(req.rows[0].academic_selection, {
      departmentName: "CSE",
      batchNo: 60,
      sectionName: "A",
      pending: true,
    });
    const prof = await pg.query<{ department: string | null; batch: string | null }>(
      `select department, batch from student_profiles where user_id = $1`,
      [result.userId],
    );
    assert.equal(prof.rows[0].department, "CSE");
    assert.equal(prof.rows[0].batch, "60");
  });

  it("refuses a section without its department + batch with 400 and creates no account", async () => {
    await assert.rejects(
      () =>
        registerStudent(
          { ...baseInput, section: "A" },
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

  it("refuses a malformed trio (batch year, unknown department) with 400", async () => {
    await assert.rejects(
      () => registerStudent({ ...baseInput, department: "CSE", batch: "2023", section: "A" }, { db: run }),
      /batch number/,
    );
    await assert.rejects(
      () => registerStudent({ ...baseInput, department: "Physics", batch: "60", section: "A" }, { db: run }),
      /department from the list/,
    );
  });

  it("an id-selection wins over free text when both are submitted", async () => {
    const result = await registerStudent(
      {
        ...baseInput,
        departmentId: "d1",
        batchId: "b60",
        sectionId: "s60a",
        department: "EEE",
        batch: "61",
        section: "A",
      },
      { db: run },
    );
    const req = await pg.query<{ academic_selection: Record<string, unknown> }>(
      `select academic_selection from verification_requests where id = $1`,
      [result.verificationRequestId],
    );
    assert.equal(req.rows[0].academic_selection.departmentId, "d1");
    assert.equal(req.rows[0].academic_selection.pending, undefined);
  });
});
