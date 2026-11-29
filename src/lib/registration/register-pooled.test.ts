/**
 * G6 regression tests for the registration transaction pool
 * (`src/lib/registration/register.server.ts`, 2026-11-28, reworked
 * 2026-11-29 for Option 3).
 *
 * The `pg` pool in `withTransaction()` validates the DATABASE_URL
 * before any pool is created or used: a malformed URL fails closed
 * BEFORE the callback runs, so a registration can never silently run
 * against a broken connection string. Both Supabase endpoints are
 * accepted by validation — Session Pooler and direct — because
 * Render runs long-lived Node with a bounded pool (max 2), not
 * per-request Workers isolates. The DEPLOY value is the Session
 * Pooler (port 5432); Direct is forbidden for this service
 * (IPv6-only on Free vs IPv4-only Render; see render.yaml).
 *
 * All URLs below are synthetic — nothing here ever connects.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  resolveTransactionDatabaseUrl,
  withTransaction,
} from "./register.server.ts";

const SESSION_POOLER =
  "postgres://postgres.abcdefghijklm:pass@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres";
const DIRECT =
  "postgres://user:pass@db.abcdefghijklm.supabase.co:5432/postgres";
const LOOPBACK = "postgres://user:pass@localhost:5432/uniconnect";
const LOOPBACK_IP = "postgres://user:pass@127.0.0.1:5432/uniconnect";
const MALFORMED = "https://user:pass@example.com/db";

describe("G6 resolveTransactionDatabaseUrl", () => {
  it("returns a Session Pooler URL (trimmed) — the deploy value", () => {
    assert.equal(resolveTransactionDatabaseUrl(`  ${SESSION_POOLER}  `), SESSION_POOLER);
  });

  it("returns a direct Supabase URL for validation only (accepted by validation — forbidden as the deploy value on Render)", () => {
    assert.equal(resolveTransactionDatabaseUrl(DIRECT), DIRECT);
  });

  it("returns loopback URLs (local-dev)", () => {
    assert.equal(resolveTransactionDatabaseUrl(LOOPBACK), LOOPBACK);
    assert.equal(resolveTransactionDatabaseUrl(LOOPBACK_IP), LOOPBACK_IP);
  });

  it("returns undefined for unset / blank URLs (PGLite path)", () => {
    assert.equal(resolveTransactionDatabaseUrl(undefined), undefined);
    assert.equal(resolveTransactionDatabaseUrl("   "), undefined);
  });

  it("throws fail-closed on a malformed URL", () => {
    assert.throws(
      () => resolveTransactionDatabaseUrl(MALFORMED),
      /postgres:\/\//,
    );
  });

  it("never leaks credentials in the fail-closed error", () => {
    try {
      resolveTransactionDatabaseUrl(MALFORMED);
      assert.fail("expected resolveTransactionDatabaseUrl to throw");
    } catch (err) {
      assert.ok(err instanceof Error);
      assert.ok(!err.message.includes("pass"), "error must not contain the password");
      assert.ok(!err.message.includes("user:pass"), "error must not contain userinfo");
    }
  });
});

describe("G6 withTransaction fail-closed", () => {
  const savedDatabaseUrl = process.env.DATABASE_URL;

  it("rejects with a malformed URL and never runs the callback", async () => {
    process.env.DATABASE_URL = MALFORMED;
    try {
      let ran = false;
      await assert.rejects(
        withTransaction(async () => {
          ran = true;
          return "must not run";
        }),
        /postgres:\/\//,
      );
      assert.equal(ran, false, "the transaction callback must not run");
    } finally {
      if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = savedDatabaseUrl;
    }
  });

  it("still rejects with a malformed URL when a pool is already memoised", async () => {
    // A pool memoised by an earlier call must not let a later malformed
    // URL through: the validation runs before pool reuse.
    const g = globalThis as typeof globalThis & {
      __uniconnectTxPool__?: unknown;
    };
    const savedPool = g.__uniconnectTxPool__;
    let connectCalled = false;
    g.__uniconnectTxPool__ = {
      connect: async () => {
        connectCalled = true;
        throw new Error("pool must not be used for a malformed URL");
      },
    };
    process.env.DATABASE_URL = MALFORMED;
    try {
      await assert.rejects(
        withTransaction(async () => "must not run"),
        /postgres:\/\//,
      );
      assert.equal(connectCalled, false, "the memoised pool must not be touched");
    } finally {
      if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = savedDatabaseUrl;
      if (savedPool === undefined) delete g.__uniconnectTxPool__;
      else g.__uniconnectTxPool__ = savedPool;
    }
  });
});

describe("transaction pool limits (2026-11-28 final verification)", () => {
  it("bounds the per-instance pg pool instead of node-postgres defaults", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("./register.server.ts", import.meta.url), "utf8");
    const poolSites = src.match(/new Pool\(/g) ?? [];
    assert.equal(poolSites.length, 1, `expected exactly one new Pool(, found ${poolSites.length}`);
    const poolBody = src.slice(src.indexOf("new Pool({"), src.indexOf("});", src.indexOf("new Pool({")));
    for (const limit of [
      "...pgConnectionOptions(databaseUrl),",
      "max: 2,",
      "connectionTimeoutMillis: 5_000,",
      "idleTimeoutMillis: 10_000,",
      "statement_timeout: 5000,",
    ]) {
      assert.ok(poolBody.includes(limit), `transaction pool must set ${limit}`);
    }
  });
});
