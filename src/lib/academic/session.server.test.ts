/**
 * Find-or-create for the PDF-derived academic session (owner ruling
 * 2026-12-11). Real schema via createTestPglite (all migrations,
 * including the one-active partial unique index, migration 0030).
 * All data is synthetic. No production data.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite } from "../test-pglite.ts";
import type { PGlite } from "@electric-sql/pglite";
import type { DbPort } from "../registration/register.server.ts";
import {
  findOrCreateAcademicSession,
  findOrCreateSemester,
  maybeActivateSession,
  sessionHasBothMilestones,
} from "./session.server.ts";

describe("findOrCreateAcademicSession", () => {
  let pg: PGlite;
  let db: DbPort;
  beforeEach(async () => {
    const t = await createTestPglite();
    pg = t.pg;
    db = { query: async (text, params = []) => t.sql.query(text, params) };
  });

  it("creates the first session as draft (D5: activation needs both publications)", async () => {
    const found = await findOrCreateAcademicSession(db, {
      term: "Autumn",
      year: 2026,
      name: "Autumn 2026",
    });
    assert.equal(found.created, true);
    assert.equal(found.status, "draft");
    assert.equal(found.name, "Autumn 2026");
    const rows = await pg.query<{ term: string; year: number; name: string; status: string }>(
      `select term, year, name, status from academic_sessions`,
    );
    assert.equal(rows.rows.length, 1);
    assert.equal(rows.rows[0].term, "Autumn");
    assert.equal(rows.rows[0].year, 2026);
  });

  it("reuses the existing row on a second upload of the same session", async () => {
    const first = await findOrCreateAcademicSession(db, {
      term: "Autumn",
      year: 2026,
      name: "Autumn 2026",
    });
    const second = await findOrCreateAcademicSession(db, {
      term: "Autumn",
      year: 2026,
      name: "Autumn 2026",
    });
    assert.equal(second.created, false);
    assert.equal(second.id, first.id);
    assert.equal(second.status, "draft");
    const rows = await pg.query<{ n: number }>(`select count(*)::int as n from academic_sessions`);
    assert.equal(rows.rows[0].n, 1);
  });

  it("creates a later session as draft too (creation never activates)", async () => {
    const first = await findOrCreateAcademicSession(db, {
      term: "Autumn",
      year: 2026,
      name: "Autumn 2026",
    });
    assert.equal(first.status, "draft");
    const second = await findOrCreateAcademicSession(db, {
      term: "Spring",
      year: 2027,
      name: "Spring 2027",
    });
    assert.equal(second.created, true);
    assert.equal(second.status, "draft");
    // No session is active: activation needs both publications (D5).
    const active = await pg.query<{ term: string; year: number }>(
      `select term, year from academic_sessions where status = 'active'`,
    );
    assert.equal(active.rows.length, 0);
  });

  it("keeps an existing session's status (an upcoming row stays upcoming)", async () => {
    await pg.exec(
      `insert into academic_sessions(id,name,term,year,status) values('as-up','Spring 2026','Spring',2026,'upcoming')`,
    );
    const found = await findOrCreateAcademicSession(db, {
      term: "Spring",
      year: 2026,
      name: "Spring 2026",
    });
    assert.equal(found.created, false);
    assert.equal(found.id, "as-up");
    assert.equal(found.status, "upcoming");
  });
});

describe("findOrCreateSemester", () => {
  let pg: PGlite;
  let db: DbPort;
  beforeEach(async () => {
    const t = await createTestPglite();
    pg = t.pg;
    db = { query: async (text, params = []) => t.sql.query(text, params) };
    await pg.exec(
      `insert into academic_sessions(id,name,term,year,status) values('as1','Autumn 2026','Autumn',2026,'active')`,
    );
  });

  it("creates the semester under the session, then reuses it", async () => {
    const first = await findOrCreateSemester(db, "as1", {
      name: "3rd year 1st term",
      yearNo: 3,
      termNo: 1,
    });
    assert.equal(first.created, true);
    assert.equal(first.name, "3rd year 1st term");
    const second = await findOrCreateSemester(db, "as1", {
      name: "3rd year 1st term",
      yearNo: 3,
      termNo: 1,
    });
    assert.equal(second.created, false);
    assert.equal(second.id, first.id);
    const rows = await pg.query<{ academic_session_id: string; name: string; year_no: number; term_no: number }>(
      `select academic_session_id, name, year_no, term_no from semesters`,
    );
    assert.equal(rows.rows.length, 1);
    assert.equal(rows.rows[0].academic_session_id, "as1");
    assert.equal(rows.rows[0].year_no, 3);
    assert.equal(rows.rows[0].term_no, 1);
  });

  it("creates a different semester name as a separate row", async () => {
    await findOrCreateSemester(db, "as1", { name: "3rd year 1st term", yearNo: 3, termNo: 1 });
    const other = await findOrCreateSemester(db, "as1", {
      name: "1st year 2nd term",
      yearNo: 1,
      termNo: 2,
    });
    assert.equal(other.created, true);
    const rows = await pg.query<{ n: number }>(`select count(*)::int as n from semesters`);
    assert.equal(rows.rows[0].n, 2);
  });
});

describe("maybeActivateSession (D5)", () => {
  let pg: PGlite;
  let db: DbPort;
  beforeEach(async () => {
    const t = await createTestPglite();
    pg = t.pg;
    db = { query: async (text, params = []) => t.sql.query(text, params) };
    await pg.exec(
      `insert into "user"(id,name,email,"emailVerified") values('u-1','A','a@e2e-test.example',true);
       insert into academic_sessions(id,name,term,year,status) values('as1','Autumn 2026','Autumn',2026,'draft');
       insert into routine_uploads(id,uploaded_by,original_filename,storage_key) values('ru-1','u-1','r.pdf','k1');
       insert into result_uploads(id,uploaded_by,original_filename,storage_key) values('res-1','u-1','r.pdf','k2');
       insert into semesters(id,academic_session_id,name) values('sem-1','as1','3rd year 1st term')`,
    );
  });

  async function seedRoutine(sessionId = "as1") {
    await pg.exec(
      `insert into routine_versions(id,academic_session_id,routine_upload_id,version_no,is_current)
         values('rv-${sessionId}','${sessionId}','ru-1',1,true)`,
    );
  }

  async function seedResult(sessionId = "as1") {
    await pg.exec(
      `insert into result_publications(id,academic_session_id,semester_id,result_upload_id,is_current)
         values('rp-${sessionId}','${sessionId}','sem-1','res-1',true)`,
    );
  }

  async function sessionStatus(id: string) {
    const rows = await pg.query<{ status: string }>(
      `select status from academic_sessions where id = $1`,
      [id],
    );
    return String(rows.rows[0]?.status);
  }

  it("a draft session with no publications stays draft", async () => {
    const res = await maybeActivateSession(db, "as1");
    assert.deepEqual(res, { activated: false, status: "draft" });
    assert.equal(await sessionStatus("as1"), "draft");
    assert.equal(await sessionHasBothMilestones(db, "as1"), false);
  });

  it("a draft session with only a Routine published stays draft", async () => {
    await seedRoutine();
    const res = await maybeActivateSession(db, "as1");
    assert.deepEqual(res, { activated: false, status: "draft" });
    assert.equal(await sessionHasBothMilestones(db, "as1"), false);
  });

  it("a draft session with only a Result published stays draft", async () => {
    await seedResult();
    const res = await maybeActivateSession(db, "as1");
    assert.deepEqual(res, { activated: false, status: "draft" });
    assert.equal(await sessionHasBothMilestones(db, "as1"), false);
  });

  it("a draft session with BOTH milestones becomes active", async () => {
    await seedRoutine();
    await seedResult();
    assert.equal(await sessionHasBothMilestones(db, "as1"), true);
    const res = await maybeActivateSession(db, "as1");
    assert.deepEqual(res, { activated: true, status: "active" });
    assert.equal(await sessionStatus("as1"), "active");
  });

  it("an already-active session is left alone", async () => {
    await pg.exec(`update academic_sessions set status = 'active' where id = 'as1'`);
    await seedRoutine();
    await seedResult();
    const res = await maybeActivateSession(db, "as1");
    assert.deepEqual(res, { activated: false, status: "active" });
  });

  it("a closed session is never activated", async () => {
    await pg.exec(`update academic_sessions set status = 'closed' where id = 'as1'`);
    await seedRoutine();
    await seedResult();
    const res = await maybeActivateSession(db, "as1");
    assert.deepEqual(res, { activated: false, status: "closed" });
  });

  it("a qualified session stays upcoming while another session is active (never deactivates it)", async () => {
    await pg.exec(
      `insert into academic_sessions(id,name,term,year,status) values('as2','Spring 2026','Spring',2026,'active')`,
    );
    await seedRoutine();
    await seedResult();
    const res = await maybeActivateSession(db, "as1");
    assert.deepEqual(res, { activated: false, status: "upcoming" });
    assert.equal(await sessionStatus("as1"), "upcoming");
    // The other session is still the only active one.
    assert.equal(await sessionStatus("as2"), "active");
    const active = await pg.query<{ n: number }>(
      `select count(*)::int as n from academic_sessions where status = 'active'`,
    );
    assert.equal(active.rows[0].n, 1);
  });
});
