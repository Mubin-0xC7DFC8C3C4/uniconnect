/**
 * Tests for the Q-009 bootstrap guard in scripts/bootstrap-admin.mjs.
 *
 * The `ADMIN_*` bootstrap was REMOVED (owner decision 2026-12-10):
 * the script creates no admin from any environment variable, and
 * there is no default admin credential. These tests pin the new
 * behaviour:
 * - obsolete `ADMIN_*` vars are ignored: they change no decision and
 *   no admin is ever created from them (the normal application flow
 *   does not require them);
 * - the existence check still names `platform_admin` specifically
 *   (ROL-010): a non-admin row must not satisfy it;
 * - no DATABASE_URL → skip without touching a database;
 * - admin exists → skip; no admin + DATABASE_URL set → fail loudly.
 *
 * No live database is ever touched here; the check runs against a
 * fake query port. No real credential appears in this file.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  OBSOLETE_ADMIN_ENV_VARS,
  checkAdminExists,
  hasObsoleteAdminEnv,
  resolveBootstrapAction,
} from "./bootstrap-admin.mjs";

/** Fake query port: records statements, returns canned rows. */
function fakeDb({ adminRows = [] } = {}) {
  const queries = [];
  return {
    queries,
    async query(text, params = []) {
      queries.push({ text, params });
      if (text.includes("from admin_roles")) return adminRows;
      return [];
    },
  };
}

describe("bootstrap-admin (Q-009: ADMIN_* bootstrap removed)", () => {
  it("obsolete ADMIN_* vars are recognised but change no decision", () => {
    assert.deepEqual(OBSOLETE_ADMIN_ENV_VARS, ["ADMIN_EMAIL", "ADMIN_PASSWORD", "ADMIN_NAME"]);
    assert.equal(hasObsoleteAdminEnv({}), false);
    assert.equal(hasObsoleteAdminEnv({ ADMIN_EMAIL: "a@example.com" }), true);
    assert.equal(hasObsoleteAdminEnv({ ADMIN_PASSWORD: "x".repeat(20) }), true);
    assert.equal(hasObsoleteAdminEnv({ ADMIN_NAME: "Registrar" }), true);
    assert.equal(hasObsoleteAdminEnv({ ADMIN_EMAIL: "   " }), false, "blank is unset");
    // The decision depends only on DATABASE_URL + admin existence —
    // setting all three obsolete vars changes nothing.
    const withVars = {
      DATABASE_URL: "postgres://db:5432/app",
      ADMIN_EMAIL: "admin@example.com",
      ADMIN_PASSWORD: "correct-horse-battery-staple-1",
      ADMIN_NAME: "Registrar",
    };
    assert.deepEqual(resolveBootstrapAction(withVars, { adminExists: true }), {
      action: "skip-admin-exists",
      obsoleteVarsPresent: true,
    });
    assert.deepEqual(resolveBootstrapAction(withVars, { adminExists: false }), {
      action: "fail-no-admin",
      obsoleteVarsPresent: true,
    });
    assert.deepEqual(
      resolveBootstrapAction({ DATABASE_URL: "postgres://db:5432/app" }, { adminExists: true }),
      { action: "skip-admin-exists", obsoleteVarsPresent: false },
    );
  });

  it("no DATABASE_URL skips without a database (local-build behaviour)", () => {
    assert.deepEqual(resolveBootstrapAction({}, { adminExists: false }), {
      action: "skip-no-database",
      obsoleteVarsPresent: false,
    });
    // Even obsolete vars set cannot provision anything without a DB.
    assert.deepEqual(
      resolveBootstrapAction({ ADMIN_EMAIL: "a@example.com" }, { adminExists: false }),
      { action: "skip-no-database", obsoleteVarsPresent: false },
    );
  });

  it("admin exists skips; no admin fails loudly (never silently creates one)", () => {
    assert.equal(
      resolveBootstrapAction({ DATABASE_URL: "postgres://db:5432/app" }, { adminExists: true }).action,
      "skip-admin-exists",
    );
    assert.equal(
      resolveBootstrapAction({ DATABASE_URL: "postgres://db:5432/app" }, { adminExists: false }).action,
      "fail-no-admin",
    );
  });

  it("checkAdminExists names platform_admin specifically (ROL-010 preserved)", async () => {
    const db = fakeDb({ adminRows: [{ user_id: "admin-1" }] });
    assert.equal(await checkAdminExists(db), true);
    assert.ok(
      db.queries[0].text.includes("role = 'platform_admin'"),
      `existence check must predicate platform_admin, got: ${db.queries[0].text}`,
    );
    const empty = fakeDb({ adminRows: [] });
    assert.equal(await checkAdminExists(empty), false);
  });

  it("the script exports no credential-creating function", async () => {
    // The old surface (validateBootstrapInput / bootstrapAdmin, the
    // password-length constants and the default admin name) must be
    // gone: nothing may import a way to mint an admin from env vars.
    const mod = await import("./bootstrap-admin.mjs");
    assert.equal("validateBootstrapInput" in mod, false);
    assert.equal("bootstrapAdmin" in mod, false);
    assert.equal("MIN_ADMIN_PASSWORD_LENGTH" in mod, false);
    assert.equal("DEFAULT_ADMIN_NAME" in mod, false);
  });
});
