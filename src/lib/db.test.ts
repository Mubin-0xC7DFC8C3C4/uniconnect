/**
 * Postgres (Supabase) pooling tests (2026-11-29, Option 3).
 *
 * Replaces the Neon tests (Stream D): the Neon HTTP driver is gone and
 * the database is a plain `pg` Pool over TCP. Runs with or without
 * DATABASE_URL set. Importing `db.ts` with no DATABASE_URL starts the
 * PGLite bootstrap, whose migration step skips itself under plain
 * `node --test` (Vite's `import.meta.glob` does not exist there) — so
 * no env var is needed to run this file. The URLs below are synthetic
 * (fake hosts, no real credentials); nothing here ever connects — only
 * the pure validators / backend selection are exercised. No live
 * Supabase verification is claimed: that still needs a real
 * DATABASE_URL + staging deploy.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  dbSource,
  pgConnectionOptions,
  PG_QUERY_TIMEOUT_MS,
  resolveDbSource,
  validatePostgresConnectionString,
} from "./db.ts";

const SESSION_POOLER =
  "postgres://postgres.abcdefghijklm:pass@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres";
const DIRECT =
  "postgres://user:pass@db.abcdefghijklm.supabase.co:5432/postgres";

describe("Postgres connection-string validation", () => {
  it("accepts the Session Pooler endpoint (port 5432, the deploy value) and reports pooled=true", () => {
    const v = validatePostgresConnectionString(SESSION_POOLER);
    assert.equal(v.pooled, true);
    assert.equal(v.local, false);
    assert.equal(v.host, "aws-0-ap-southeast-1.pooler.supabase.com");
    assert.equal(v.database, "postgres");
  });

  it("accepts a Supabase direct endpoint for validation only (not the deploy value — Direct is IPv6-only on Free, forbidden from Render)", () => {
    const v = validatePostgresConnectionString(DIRECT);
    assert.equal(v.pooled, false);
    assert.equal(v.local, false);
  });

  it("accepts loopback hosts as local (dev Postgres, exempt from TLS)", () => {
    for (const host of ["localhost", "127.0.0.1"]) {
      const v = validatePostgresConnectionString(`postgres://user:pass@${host}:5432/uniconnect`);
      assert.equal(v.local, true);
      assert.equal(v.pooled, false);
    }
  });

  it("rejects a non-postgres scheme, a missing host, and a missing database", () => {
    assert.throws(
      () => validatePostgresConnectionString("https://example.com/db"),
      /postgres:\/\//,
    );
    assert.throws(
      () => validatePostgresConnectionString("postgres:///uniconnect"),
      /no host/,
    );
    assert.throws(
      () => validatePostgresConnectionString("postgres://user:pass@aws-0-x.pooler.supabase.com:5432/"),
      /no database/,
    );
    assert.throws(
      () => validatePostgresConnectionString("not-a-url"),
      /not a valid URL/,
    );
  });

  it("never includes credentials in a validation error", () => {
    assert.throws(
      () => validatePostgresConnectionString("https://user:s3cret-value@example.com/db"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.doesNotMatch(err.message, /s3cret-value/);
        return true;
      },
    );
  });
});

describe("pgConnectionOptions (sslmode stripping + TLS)", () => {
  it("strips sslmode from a Session Pooler URL and sets unverified TLS", () => {
    const opts = pgConnectionOptions(
      "postgres://postgres.abcdefghijklm:pass@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres?sslmode=require",
    );
    assert.ok(!opts.connectionString.includes("sslmode"), "sslmode must be stripped");
    assert.ok(opts.connectionString.includes("pooler.supabase.com:5432"));
    assert.deepEqual(opts.ssl, { rejectUnauthorized: false });
  });

  it("sets unverified TLS for a direct URL without sslmode too", () => {
    const opts = pgConnectionOptions(DIRECT);
    assert.deepEqual(opts.ssl, { rejectUnauthorized: false });
    assert.ok(opts.connectionString.includes("db.abcdefghijklm.supabase.co"));
  });

  it("sets no TLS for loopback hosts", () => {
    const opts = pgConnectionOptions("postgres://user:pass@localhost:5432/uniconnect");
    assert.equal(opts.ssl, undefined);
    assert.equal(opts.connectionString, "postgres://user:pass@localhost:5432/uniconnect");
  });

  it("keeps other query parameters while stripping sslmode", () => {
    const opts = pgConnectionOptions(
      "postgres://postgres.abcdefghijklm:pass@aws-0-x.pooler.supabase.com:5432/postgres?sslmode=require&application_name=uniconnect",
    );
    assert.ok(!opts.connectionString.includes("sslmode"));
    assert.ok(opts.connectionString.includes("application_name=uniconnect"));
  });

  it("throws on a malformed URL", () => {
    assert.throws(() => pgConnectionOptions("https://example.com/db"), /postgres:\/\//);
  });
});

describe("Postgres driver config", () => {
  it("selects the Postgres path for a non-blank DATABASE_URL, PGLite otherwise", () => {
    // The selection logic lives in pure `resolveDbSource`: the module-level
    // `dbSource` is snapshotted from process.env at import time, so a test
    // cannot flip it by setting the env var afterwards.
    assert.equal(resolveDbSource(SESSION_POOLER), "postgres");
    assert.equal(resolveDbSource(DIRECT), "postgres");
    assert.equal(resolveDbSource(undefined), "pglite");
    assert.equal(resolveDbSource(""), "pglite");
    assert.equal(resolveDbSource("   "), "pglite");
    // And the module snapshot agrees with the resolver on the real env.
    assert.equal(dbSource, resolveDbSource(process.env.DATABASE_URL));
  });

  it("per-query timeout is 5 s", () => {
    assert.equal(PG_QUERY_TIMEOUT_MS, 5_000);
  });
});
