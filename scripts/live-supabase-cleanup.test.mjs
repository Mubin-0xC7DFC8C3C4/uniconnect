import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DELETE_STEPS,
  cleanupSyntheticUser,
  validateDatabaseUrl,
  validateEmail,
} from "./live-supabase-cleanup.mjs";

/**
 * Fake query port: returns canned rows per table, records every
 * statement. Counts return 1 row per table so the plan is observable.
 */
function fakeDb({ userId = "user-1", requestIds = ["req-1"], adminRows = [] } = {}) {
  const queries = [];
  let userDeleted = false;
  return {
    queries,
    async query(text, params = []) {
      queries.push({ text, params });
      if (/^delete from "user"/.test(text.trim())) userDeleted = true;
      if (/from "user"/.test(text)) {
        if (userDeleted) return [];
        return params[0] === "ghost@e2e-test.example" ? [] : [{ id: userId }];
      }
      if (/from admin_roles/.test(text)) return adminRows;
      if (/from verification_requests/.test(text)) return requestIds.map((id) => ({ id }));
      if (/count\(\*\)/.test(text)) return [{ n: 1 }];
      return [];
    },
  };
}

describe("validateEmail", () => {
  it("accepts a synthetic @e2e-test.example address (trimmed + lowercased)", () => {
    assert.equal(validateEmail("  Live-Test@E2E-Test.Example "), "live-test@e2e-test.example");
  });

  it("refuses any non-synthetic address — a real student can never match", () => {
    assert.throws(() => validateEmail("student@gmail.com"), /only synthetic live-test addresses/);
    assert.throws(() => validateEmail("admin@e2e-test.example.evil.com"), /only synthetic live-test addresses/);
    assert.throws(() => validateEmail(""), /--email is required/);
  });
});

describe("validateDatabaseUrl", () => {
  it("accepts the Session Pooler and loopback test mode", () => {
    assert.equal(
      validateDatabaseUrl("postgres://postgres.bvpejiepcxbmapgjyoyu:pw@aws-0-ap-south-1.pooler.supabase.com:5432/postgres").mode,
      "live",
    );
    assert.equal(
      validateDatabaseUrl("postgres://u:pw@127.0.0.1:5433/db").mode,
      "local-test",
    );
  });

  it("refuses Direct hosts and the Transaction Pooler port", () => {
    assert.throws(
      () => validateDatabaseUrl("postgres://postgres:pw@db.bvpejiepcxbmapgjyoyu.supabase.co:5432/postgres"),
      /Direct Connection/,
    );
    assert.throws(
      () => validateDatabaseUrl("postgres://postgres.bvpejiepcxbmapgjyoyu:pw@aws-0-ap-south-1.pooler.supabase.com:6543/postgres"),
      /6543/,
    );
  });
});

describe("cleanupSyntheticUser", () => {
  it("dry-run prints the plan and issues NO delete", async () => {
    const db = fakeDb();
    const plan = await cleanupSyntheticUser(db, "live-test@e2e-test.example", { confirm: false });
    assert.equal(plan.found, true);
    assert.equal(plan.userId, "user-1");
    assert.deepEqual(plan.requestIds, ["req-1"]);
    assert.ok(!db.queries.some((q) => /^delete/i.test(q.text.trim())), "dry-run must not delete");
    assert.ok(!db.queries.some((q) => q.text.trim() === "BEGIN"), "dry-run must not open a transaction");
    // Every DELETE_STEPS table is counted in the plan.
    assert.deepEqual(Object.keys(plan.deleted).sort(), DELETE_STEPS.map((s) => s.table).sort());
  });

  it("no user found -> found:false, no writes", async () => {
    const db = fakeDb();
    const plan = await cleanupSyntheticUser(db, "ghost@e2e-test.example", { confirm: true });
    assert.equal(plan.found, false);
    assert.ok(!db.queries.some((q) => /^delete/i.test(q.text.trim())));
  });

  it("refuses when the user has an admin_roles row — an admin is never cleaned up", async () => {
    const db = fakeDb({ adminRows: [{ role: "platform_admin" }] });
    await assert.rejects(
      () => cleanupSyntheticUser(db, "live-test@e2e-test.example", { confirm: true }),
      /has an admin_roles row/,
    );
    assert.ok(!db.queries.some((q) => /^delete/i.test(q.text.trim())));
  });

  it("confirm mode deletes in FK-safe order inside one transaction, then verifies", async () => {
    const db = fakeDb();
    const plan = await cleanupSyntheticUser(db, "live-test@e2e-test.example", { confirm: true });
    assert.equal(plan.found, true);
    const texts = db.queries.map((q) => q.text.trim());
    const beginAt = texts.indexOf("BEGIN");
    const commitAt = texts.indexOf("COMMIT");
    assert.ok(beginAt >= 0 && commitAt > beginAt, "deletes must run inside one BEGIN/COMMIT");
    const deletes = db.queries
      .filter((q) => /^delete/i.test(q.text.trim()))
      .map((q) => q.text.match(/^delete from (\S+)/i)[1]);
    assert.deepEqual(
      deletes,
      DELETE_STEPS.map((s) => s.table),
      "deletes must follow the FK-safe order (children first, user last)",
    );
    // The final verification re-reads the user row after COMMIT.
    const verifyAt = texts.findIndex(
      (t, i) => i > commitAt && t.startsWith('select id from "user"'),
    );
    assert.ok(verifyAt >= 0, "post-cleanup verification must re-read the user row after COMMIT");
  });

  it("rolls back when a delete fails and reports the original error", async () => {
    const db = fakeDb();
    const origQuery = db.query;
    db.query = async (text, params = []) => {
      db.queries.push({ text, params });
      if (/^delete from "user"/.test(text.trim())) throw new Error("synthetic delete failure");
      return origQuery(text, params);
    };
    await assert.rejects(
      () => cleanupSyntheticUser(db, "live-test@e2e-test.example", { confirm: true }),
      /synthetic delete failure/,
    );
    assert.ok(db.queries.some((q) => q.text.trim() === "ROLLBACK"));
  });
});
