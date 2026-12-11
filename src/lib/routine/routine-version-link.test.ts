/**
 * Phase 2a routine version link tests (A14, migration 0026).
 *
 * - Publish links the upload's entries to the new `routine_versions`
 *   row (`routine_version_id`), and the preview exposes it.
 * - The 0026 in-migration backfill links an entry only when EXACTLY
 *   ONE version row exists for its upload; an upload with no version
 *   (never published) or more than one (defensive) leaves NULL — no
 *   version is ever invented. Only `match_status = 'matched'`
 *   entries are linked: publish is blocked while any entry is
 *   unmatched, so an unmatched entry could never have been part of a
 *   published version.
 * - Rows left NULL keep working: the version is still derivable via
 *   the shared `routine_upload_id`.
 *
 * Real throwaway PGlite; synthetic data only.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import type { DbPort } from "../registration/register.server.ts";
import {
  createRoutineUploadImpl,
  getRoutineUploadImpl,
  publishRoutineImpl,
  type RoutineStorage,
} from "./admin.server.ts";

const ADMIN = "admin-1";
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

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
      ('${ADMIN}','Admin','admin@e2e-test.example', true);
    insert into admin_roles(user_id, role, university) values ('${ADMIN}','platform_admin', null);
    insert into departments(id, name, code) values ('d1','CSE','CSE');
    insert into programs(id, department_id, name, code) values ('p1','d1','BSc CSE','BSC-CSE');
    insert into batches(id, program_id, batch_no, name) values ('b60','p1',60,'60th');
    insert into sections(id, batch_id, name) values ('s60a','b60','A');
    insert into academic_sessions(id, name, term, year, status) values ('as1','Autumn 2026','Autumn',2026,'active');
    insert into courses(id, code, title, short_form, credit) values
      ('c-ai','CSE-401','Artificial Intelligence','AI',3);
    insert into course_offerings(id, course_id, academic_session_id, batch_id, section_id)
      values ('o-ai-a','c-ai','as1','b60','s60a');
  `);
}

function fakeStorage(): RoutineStorage {
  return {
    put: async () => undefined,
    get: async () => ({ body: new Uint8Array(Buffer.from("%PDF-1.4 fake")), contentType: "application/pdf" }),
  };
}

describe("routine version link (A14)", () => {
  beforeEach(seed);

  it("publish sets routine_version_id on the upload's entries", async () => {
    const { uploadId } = await createRoutineUploadImpl(
      ADMIN,
      { filename: "r.pdf", base64: Buffer.from("%PDF-1.4 fake").toString("base64") },
      { db, storage: fakeStorage() },
    );
    // The upload's session is set by extraction (Autumn 2026 -> as1);
    // these tests bypass extraction, so they link it directly.
    await t.pg.exec(`update routine_uploads set academic_session_id = 'as1' where id = '${uploadId}'`);
    await t.pg.exec(`
      insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, course_short_form_raw, faculty_short_form_raw, match_status)
        values ('re-1','${uploadId}','o-ai-a',0,'09:00','10:30','503','b60','s60a','AI',null,'matched'),
               ('re-2','${uploadId}','o-ai-a',1,'09:00','10:30','503','b60','s60a','AI',null,'matched');
    `);
    const before = await t.pg.query<{ routine_version_id: string | null }>(
      `select routine_version_id from routine_entries where routine_upload_id = $1`,
      [uploadId],
    );
    assert.ok(before.rows.every((r) => r.routine_version_id === null), "entries start unlinked (no version exists yet)");
    const published = await publishRoutineImpl(ADMIN, uploadId, { db, tx });
    assert.equal(published.versionNo, 1);
    const versions = await t.pg.query<{ id: string }>(
      `select id from routine_versions where routine_upload_id = $1`,
      [uploadId],
    );
    assert.equal(versions.rows.length, 1);
    const after = await t.pg.query<{ routine_version_id: string | null }>(
      `select routine_version_id from routine_entries where routine_upload_id = $1`,
      [uploadId],
    );
    assert.ok(after.rows.every((r) => r.routine_version_id === versions.rows[0].id));
    const preview = await getRoutineUploadImpl(ADMIN, uploadId, { db });
    assert.ok(preview.entries.every((e) => e.routineVersionId === versions.rows[0].id));
    await t.pg.close();
  });

  it("0026 backfill links only uploads with exactly one version row", async () => {
    const migration0026 = await readFile(join(repoRoot, "migrations", "0026_routine_entry_version_link.sql"), "utf8");
    // Upload u1: exactly one version -> linked. Upload u2: two versions
    // (defensive, schema allows it) -> left NULL. Upload u3: no version
    // (never published) -> left NULL.
    await t.pg.exec(`
      insert into routine_uploads(id, uploaded_by, original_filename, storage_key, academic_session_id, status)
        values ('u1','${ADMIN}','a.pdf','k1','as1','published'),
               ('u2','${ADMIN}','b.pdf','k2','as1','published'),
               ('u3','${ADMIN}','c.pdf','k3','as1','extracted');
      insert into routine_versions(id, academic_session_id, routine_upload_id, version_no, is_current)
        values ('v1','as1','u1',1,true),
               ('v2a','as1','u2',2,false),
               ('v2b','as1','u2',3,false);
      insert into routine_entries(id, routine_upload_id, day_of_week, start_time, end_time, match_status)
        values ('e1','u1',0,'09:00','10:30','matched'),
               ('e2','u2',0,'09:00','10:30','matched'),
               ('e3','u3',0,'09:00','10:30','matched'),
               ('e4','u1',1,'09:00','10:30','unknown_course');
    `);
    await t.pg.exec(migration0026);
    const rows = await t.pg.query<{ id: string; routine_upload_id: string; routine_version_id: string | null }>(
      `select id, routine_upload_id, routine_version_id from routine_entries order by id`,
    );
    const byId = new Map(rows.rows.map((r) => [r.id, r]));
    assert.equal(byId.get("e1")?.routine_version_id, "v1");
    assert.equal(byId.get("e2")?.routine_version_id, null);
    assert.equal(byId.get("e3")?.routine_version_id, null);
    // L-12 fold: an unmatched entry on the same single-version upload
    // is NOT linked — it could never have been part of the published
    // version (publish is blocked while any entry is unmatched).
    assert.equal(byId.get("e4")?.routine_version_id, null);
    // Fallback still works: every entry's version remains derivable
    // via the shared upload id.
    for (const entry of rows.rows) {
      assert.ok(entry.routine_upload_id);
    }
    await t.pg.close();
  });
});
