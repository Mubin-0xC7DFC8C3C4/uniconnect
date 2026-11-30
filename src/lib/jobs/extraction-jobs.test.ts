/**
 * Extraction background jobs — status derivation, stall detection and
 * resume (Phase 2 Stage B, Agent 3).
 *
 * The workers themselves live in the Routine/Result Admin modules and
 * are covered by their own tests; these tests prove the shared layer:
 * status derivation from the upload row (incl. the `stalled` state),
 * marking a stalled row failed, and resume (incl. refusing a live
 * job). All data is synthetic on a fresh PGLite DB. The real
 * application c25b3803 is never referenced.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import type { DbPort } from "../registration/register.server.ts";
import { createSqlRoutineDb } from "../routine/match.server.ts";
import { createSqlResultDb } from "../results/match.server.ts";
import {
  STALLED_AFTER_MS,
  getExtractionJobStatus,
  markStalledJobAsFailed,
  resumeExtractionJob,
  type ExtractionJobKind,
} from "./extraction-jobs.server.ts";

const ADMIN = "admin-1";
const ROUTINE_PDF = "/home/hatch/workspace/user/files/CSE_DAY__Routine_-_Autumn_2026.pdf";

let t: TestPglite;
let db: DbPort;

async function seed() {
  t = await createTestPglite();
  db = { query: async (text, params = []) => t.sql.query(text, params) };
  await t.pg.exec(`
    insert into "user"(id, name, email, "emailVerified") values
      ('${ADMIN}','Admin','admin@e2e-test.example', true);
    insert into admin_roles(user_id, role, university) values ('${ADMIN}','platform_admin', null);
    insert into routine_uploads(id, uploaded_by, original_filename, storage_key, status)
      values ('rt-1','${ADMIN}','routine.pdf','k-rt-1','uploaded');
    insert into result_uploads(id, uploaded_by, original_filename, storage_key, status)
      values ('rs-1','${ADMIN}','result.pdf','k-rs-1','uploaded');
  `);
}

function fakeStorage(): { put: () => Promise<unknown>; get: () => Promise<{ body: Uint8Array; contentType: string }> } {
  return {
    put: async () => undefined,
    get: async () => ({ body: new Uint8Array(readFileSync(ROUTINE_PDF)), contentType: "application/pdf" }),
  };
}

/**
 * Poll a job until it leaves queued/processing, or time out.
 *
 * Polls every 1 s (like the Admin UI's ~5 s poll, not a tight loop):
 * PGLite serialises queries on one connection, and polling every
 * 250 ms from t=0 starved the background job's first queries in this
 * test environment — the job never left `failed` until polling
 * stopped. Production uses a real `pg` Pool, where concurrent
 * status reads and the worker's writes do not block each other.
 */
async function waitForSettled(kind: ExtractionJobKind, uploadId: string, timeoutMs = 120_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  // Let the background run land its first update before polling.
  await new Promise((r) => setTimeout(r, 500));
  for (;;) {
    const s = await getExtractionJobStatus(db, kind, uploadId);
    if (s.jobState !== "queued" && s.jobState !== "processing") return s.jobState;
    if (Date.now() > deadline) throw new Error(`job ${kind}/${uploadId} did not settle (last: ${s.jobState})`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

describe("extraction job status", () => {
  beforeEach(seed);

  it("derives queued / processing / extracted / failed from the upload row", async () => {
    let s = await getExtractionJobStatus(db, "routine", "rt-1");
    assert.equal(s.jobState, "queued");
    assert.equal(s.stalled, false);
    assert.equal(s.resumable, true);
    assert.equal(s.progress, 0);

    await t.pg.exec(
      `update routine_uploads set status = 'processing',
         extraction_summary = '{"progress": 0, "stage": "extracting"}'::jsonb where id = 'rt-1'`,
    );
    s = await getExtractionJobStatus(db, "routine", "rt-1");
    assert.equal(s.jobState, "processing");
    assert.equal(s.stalled, false);
    assert.equal(s.resumable, false);
    assert.equal(s.stage, "extracting");

    await t.pg.exec(
      `update routine_uploads set status = 'extracted',
         extraction_summary = '{"progress": 100, "stage": "extracted", "total": 600}'::jsonb where id = 'rt-1'`,
    );
    s = await getExtractionJobStatus(db, "routine", "rt-1");
    assert.equal(s.jobState, "extracted");
    assert.equal(s.progress, 100);
    assert.equal(s.recordsSoFar, 600);
    assert.equal(s.resumable, true);

    await t.pg.exec(
      `update result_uploads set status = 'failed',
         extraction_summary = '{"progress": 0, "stage": "failed", "error": "boom"}'::jsonb where id = 'rs-1'`,
    );
    s = await getExtractionJobStatus(db, "result", "rs-1");
    assert.equal(s.jobState, "failed");
    assert.equal(s.error, "boom");
    assert.equal(s.resumable, true);
    await t.pg.close();
  });

  it("reads a processing job as stalled only once its heartbeat is older than STALLED_AFTER_MS", async () => {
    await t.pg.exec(
      `update routine_uploads set status = 'processing',
         extraction_summary = '{"progress": 0, "stage": "extracting"}'::jsonb,
         updated_at = now() - interval '20 minutes' where id = 'rt-1'`,
    );
    const s = await getExtractionJobStatus(db, "routine", "rt-1");
    assert.equal(s.jobState, "stalled");
    assert.equal(s.stalled, true);
    assert.equal(s.resumable, true);

    // 5 minutes stale is still a live job, not a stall.
    await t.pg.exec(
      `update routine_uploads set status = 'processing', updated_at = now() - interval '5 minutes' where id = 'rt-1'`,
    );
    const fresh = await getExtractionJobStatus(db, "routine", "rt-1");
    assert.equal(fresh.jobState, "processing");
    assert.equal(fresh.stalled, false);
    assert.equal(fresh.resumable, false);
    await t.pg.close();
  });

  it("throws NOT_FOUND for an unknown upload", async () => {
    await assert.rejects(getExtractionJobStatus(db, "routine", "nope"), /NOT_FOUND/);
    await t.pg.close();
  });
});

describe("stalled jobs", () => {
  beforeEach(seed);

  it("marks a stale processing row failed (preserving its summary) and leaves a live one alone", async () => {
    await t.pg.exec(
      `update routine_uploads set status = 'processing',
         extraction_summary = '{"progress": 0, "stage": "extracting"}'::jsonb,
         updated_at = now() - interval '20 minutes' where id = 'rt-1'`,
    );
    assert.equal(await markStalledJobAsFailed(db, "routine", "rt-1"), true);
    const s = await getExtractionJobStatus(db, "routine", "rt-1");
    assert.equal(s.jobState, "failed");
    assert.equal(s.stage, "stalled");
    assert.match(s.error ?? "", /stalled/);

    // A live processing row is not marked.
    await t.pg.exec(
      `update routine_uploads set status = 'processing', updated_at = now() where id = 'rt-1'`,
    );
    assert.equal(await markStalledJobAsFailed(db, "routine", "rt-1"), false);
    assert.equal(STALLED_AFTER_MS, 10 * 60 * 1000);
    await t.pg.close();
  });
});

describe("resume", () => {
  beforeEach(seed);

  it("resumes a failed routine job with the real extractor and reaches extracted (600 entries)", { timeout: 180000 }, async (tt) => {
    if (!existsSync(ROUTINE_PDF)) {
      tt.skip("real Routine PDF not present");
      return;
    }
    await t.pg.exec(
      `update routine_uploads set status = 'failed',
         extraction_summary = '{"progress": 0, "stage": "failed", "error": "simulated failure"}'::jsonb where id = 'rt-1'`,
    );
    const res = await resumeExtractionJob(db, "routine", "rt-1", ADMIN, {
      db,
      storage: fakeStorage(),
      routineDb: createSqlRoutineDb(async () => t.sql),
    });
    assert.equal(res.status, "processing");
    assert.equal(res.resumedFrom, "failed");
    // The start returned immediately; the run finishes in the background.
    assert.equal(await waitForSettled("routine", "rt-1"), "extracted");
    const s = await getExtractionJobStatus(db, "routine", "rt-1");
    assert.equal(s.recordsSoFar, 600);
    const n = await t.sql.query<{ n: string }>(
      `select count(*)::text as n from routine_entries where routine_upload_id = 'rt-1'`,
    );
    assert.equal(Number(n[0].n), 600);
    await t.pg.close();
  });

  it("resumes a stalled result job from a fake one-page extraction and refuses a live job", { timeout: 120000 }, async () => {
    await t.pg.exec(
      `update result_uploads set status = 'processing',
         extraction_summary = '{"progress": 10, "stage": "extracting", "pagesProcessed": 0, "totalPages": 1}'::jsonb,
         updated_at = now() - interval '20 minutes' where id = 'rs-1'`,
    );
    const fakeFirst = {
      header: {
        examination: "Spring Term Final Examination - 2026",
        programme: "B.Sc. Engineering in Computer Science and Engineering",
        yearTerm: "3rd year 1st term",
        batch: "60th",
        academicYear: "Spring 2024",
        printedOn: "14/05/2026",
        pageCount: 1,
      },
      courses: [{ code: "CSE-134", title: "Data Structure Lab" }],
      records: [],
      pagesProcessed: [1],
      warnings: [],
    };
    const res = await resumeExtractionJob(db, "result", "rs-1", ADMIN, {
      db,
      storage: fakeStorage(),
      resultDb: createSqlResultDb(async () => t.sql),
      extractResult: async () => fakeFirst,
    });
    assert.equal(res.status, "processing");
    assert.equal(res.resumedFrom, "stalled");
    assert.equal(await waitForSettled("result", "rs-1"), "extracted");

    // A live processing job cannot be resumed.
    await t.pg.exec(`update result_uploads set status = 'processing', updated_at = now() where id = 'rs-1'`);
    await assert.rejects(
      resumeExtractionJob(db, "result", "rs-1", ADMIN, { db }),
      /INVALID_STATUS: extraction is already running/,
    );
    await t.pg.close();
  });

  it("refuses to resume a published upload", async () => {
    await t.pg.exec(`update routine_uploads set status = 'published' where id = 'rt-1'`);
    await assert.rejects(
      resumeExtractionJob(db, "routine", "rt-1", ADMIN, { db }),
      /INVALID_STATUS: extraction cannot resume from a published/,
    );
    await t.pg.close();
  });
});
