/**
 * Tests for scripts/check-supabase-pooler.mjs (2026-11-29, Option 3).
 *
 * The script is a READ-ONLY connectivity check for the Supabase Session
 * Pooler DATABASE_URL: it must refuse to run without a URL, refuse a
 * Direct host and a Transaction Pooler (6543) host without ever opening
 * a connection, and contain no write/DDL statement of any kind. The
 * live test is opt-in via UNICONNECT_POOLER_CHECK_URL (a real Session
 * Pooler string, or the local Postgres fixture URL for a local run) and
 * is skipped when the variable is unset, so the suite stays green
 * without credentials.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const script = "scripts/check-supabase-pooler.mjs";

function run(env) {
  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      [script],
      { cwd: repoRoot, env: { ...process.env, ...env }, timeout: 30_000 },
      (err, stdout, stderr) => {
        resolvePromise({ code: err ? (err.code ?? 1) : 0, stdout, stderr });
      },
    );
  });
}

describe("check-supabase-pooler.mjs (read-only Session Pooler check)", () => {
  it("refuses to run with no DATABASE_URL (exit 1, nothing attempted)", async () => {
    const env = { ...process.env };
    delete env.DATABASE_URL;
    const { code, stderr } = await run(env);
    assert.notEqual(code, 0, "must exit non-zero without DATABASE_URL");
    assert.match(stderr, /DATABASE_URL is not set/);
    assert.match(stderr, /Session pooler/i);
  });

  it("refuses a Direct host without connecting (Direct is forbidden from Render)", async () => {
    const { code, stderr } = await run({
      DATABASE_URL: "postgres://user:pass@db.abcdefghijklm.supabase.co:5432/postgres",
    });
    assert.notEqual(code, 0, "must exit non-zero for a Direct host");
    assert.match(stderr, /not a Supabase pooler host/);
    assert.match(stderr, /FORBIDDEN/);
    assert.match(stderr, /Session Pooler/);
  });

  it("refuses the Transaction Pooler (6543) without connecting", async () => {
    const { code, stderr } = await run({
      DATABASE_URL:
        "postgres://postgres.abcdefghijklm:pass@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres",
    });
    assert.notEqual(code, 0, "must exit non-zero for port 6543");
    assert.match(stderr, /Transaction Pooler/);
    assert.match(stderr, /NOT used/);
  });

  it("contains no write or DDL statement (read-only by construction)", () => {
    const source = readFileSync(`${repoRoot}${script}`, "utf8");
    // Every query the script issues must be a SELECT. Collect the
    // first argument of each pool.query(...) call and pin it.
    const queries = [...source.matchAll(/pool\.query\(\s*"([^"]+)"/g)].map((m) => m[1]);
    assert.ok(queries.length >= 4, `expected >= 4 queries, found ${queries.length}`);
    for (const q of queries) {
      assert.match(q, /^\s*SELECT\b/i, `query must be a SELECT: ${q}`);
    }
    for (const keyword of ["INSERT", "UPDATE", "DELETE FROM", "CREATE TABLE", "ALTER TABLE", "DROP TABLE", "TRUNCATE"]) {
      assert.doesNotMatch(source.replace(/searchParams\.delete/g, ""), new RegExp(`\\b${keyword}\\b`, "i"), `script must not contain ${keyword}`);
    }
    assert.match(source, /information_schema\.tables/);
    assert.match(source, /FROM public\._migrations/);
  });

  it("live: connects and lists applied migrations (opt-in via UNICONNECT_POOLER_CHECK_URL)", async (t) => {
    const url = process.env.UNICONNECT_POOLER_CHECK_URL;
    if (!url) {
      t.skip("UNICONNECT_POOLER_CHECK_URL not set — live pooler check skipped");
      return;
    }
    const { code, stdout, stderr } = await run({ DATABASE_URL: url });
    assert.equal(code, 0, `live check must exit 0 (stderr: ${stderr})`);
    assert.match(stdout, /SELECT 1: ok/);
    assert.match(stdout, /READ-ONLY CHECK PASSED/);
  });
});
