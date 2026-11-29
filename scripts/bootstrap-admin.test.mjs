import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  bootstrapAdmin,
  DEFAULT_ADMIN_NAME,
  MAX_ADMIN_PASSWORD_LENGTH,
  MIN_ADMIN_PASSWORD_LENGTH,
  validateBootstrapInput,
} from "./bootstrap-admin.mjs";

/** Fake query port: records statements, returns canned rows. */
function fakeDb({ adminRows = [], userRows = [] } = {}) {
  const queries = [];
  return {
    queries,
    async query(text, params = []) {
      queries.push({ text, params });
      if (/from admin_roles/.test(text)) return adminRows;
      if (/from "user"/.test(text)) return userRows;
      return [];
    },
  };
}

const VALID = {
  ADMIN_EMAIL: "Admin@Example.edu",
  ADMIN_PASSWORD: "correct-horse-battery-staple-1",
  ADMIN_NAME: "Registrar",
};

describe("validateBootstrapInput", () => {
  it("returns null (skip) when neither var is set", () => {
    assert.equal(validateBootstrapInput({}), null);
    assert.equal(validateBootstrapInput({ ADMIN_EMAIL: "", ADMIN_PASSWORD: "" }), null);
  });

  it("throws when exactly one var is set (half-provisioned)", () => {
    assert.throws(
      () => validateBootstrapInput({ ADMIN_EMAIL: "a@example.com" }),
      /ADMIN_PASSWORD is missing/,
    );
    assert.throws(
      () => validateBootstrapInput({ ADMIN_PASSWORD: "a-long-enough-password" }),
      /ADMIN_EMAIL is missing/,
    );
  });

  it("throws on an invalid email and never includes the password in the error", () => {
    assert.throws(
      () => validateBootstrapInput({ ...VALID, ADMIN_EMAIL: "not-an-email" }),
      /not a valid email/,
    );
    try {
      validateBootstrapInput({ ...VALID, ADMIN_EMAIL: "not-an-email" });
      assert.fail("should have thrown");
    } catch (err) {
      assert.ok(!String(err.message).includes(VALID.ADMIN_PASSWORD));
    }
  });

  it("throws on a password shorter than 12 chars or longer than 128", () => {
    assert.throws(
      () => validateBootstrapInput({ ...VALID, ADMIN_PASSWORD: "short-11-ch" }),
      new RegExp(`at least ${MIN_ADMIN_PASSWORD_LENGTH}`),
    );
    assert.throws(
      () =>
        validateBootstrapInput({
          ...VALID,
          ADMIN_PASSWORD: "x".repeat(MAX_ADMIN_PASSWORD_LENGTH + 1),
        }),
      new RegExp(`at most ${MAX_ADMIN_PASSWORD_LENGTH}`),
    );
  });

  it("normalises the email (trim + lowercase) and defaults the name", () => {
    const input = validateBootstrapInput({
      ADMIN_EMAIL: "  Admin@Example.edu ",
      ADMIN_PASSWORD: VALID.ADMIN_PASSWORD,
    });
    assert.equal(input.email, "admin@example.edu");
    assert.equal(input.name, DEFAULT_ADMIN_NAME);
    assert.equal(input.password, VALID.ADMIN_PASSWORD);
  });
});

describe("bootstrapAdmin", () => {
  it("skips (no writes) when an admin already exists", async () => {
    const db = fakeDb({ adminRows: [{ user_id: "existing-admin" }] });
    const result = await bootstrapAdmin(db, {
      email: "new-admin@example.com",
      password: VALID.ADMIN_PASSWORD,
      name: "New Admin",
    });
    assert.deepEqual(result, { created: false, reason: "admin-exists" });
    assert.equal(
      db.queries.filter((q) => /^insert/i.test(q.text.trim())).length,
      0,
      "no INSERT must run when an admin already exists",
    );
  });

  it("throws (no writes) when the email already belongs to a user — never converts an account", async () => {
    const db = fakeDb({ userRows: [{ id: "existing-user" }] });
    await assert.rejects(
      () =>
        bootstrapAdmin(db, {
          email: "student@example.com",
          password: VALID.ADMIN_PASSWORD,
          name: "Student",
        }),
      /already belongs to a user account/,
    );
    assert.equal(
      db.queries.filter((q) => /^insert/i.test(q.text.trim())).length,
      0,
      "no INSERT must run when the email is taken",
    );
  });

  it("creates user + credential account + platform_admin row in one transaction", async () => {
    const db = fakeDb();
    const hash = async () => "scrypt-hash-synthetic";
    const result = await bootstrapAdmin(
      db,
      { email: "admin@example.com", password: VALID.ADMIN_PASSWORD, name: "Registrar" },
      { hash },
    );
    assert.equal(result.created, true);
    assert.equal(result.email, "admin@example.com");
    assert.match(result.userId, /^[0-9a-f-]{36}$/);
    const texts = db.queries.map((q) => q.text);
    // Existence checks run first (outside the transaction), then the
    // three inserts run inside one BEGIN/COMMIT.
    const beginAt = texts.findIndex((t) => t.trim() === "BEGIN");
    const commitAt = texts.findIndex((t) => t.trim() === "COMMIT");
    assert.ok(beginAt >= 0 && commitAt > beginAt, "BEGIN must precede COMMIT");
    assert.ok(!texts.some((t) => t.trim() === "ROLLBACK"));
    const inserts = db.queries.filter((q) => /^insert/i.test(q.text.trim()));
    assert.equal(inserts.length, 3);
    const [userIns, accountIns, roleIns] = inserts;
    // user row: emailVerified true, no password column anywhere.
    assert.match(userIns.text, /insert into "user"/);
    assert.match(userIns.text, /"emailVerified"/);
    assert.equal(userIns.params[2], "admin@example.com");
    assert.equal(userIns.params[1], "Registrar");
    // account row: credential provider, HASHED password (never plaintext).
    assert.match(accountIns.text, /insert into "account"/);
    assert.match(accountIns.text, /'credential'/);
    assert.equal(accountIns.params[3], "scrypt-hash-synthetic");
    assert.ok(!JSON.stringify(db.queries).includes(VALID.ADMIN_PASSWORD));
    // admin_roles row: platform_admin, university NULL, granted_by NULL.
    assert.match(roleIns.text, /insert into admin_roles/);
    assert.match(roleIns.text, /'platform_admin'/);
    assert.equal(roleIns.params[0], result.userId);
  });

  it("rolls back on a failed insert and reports the original error", async () => {
    const db = fakeDb();
    db.query = async (text, params = []) => {
      db.queries.push({ text, params });
      if (/from admin_roles/.test(text)) return [];
      if (/from "user"/.test(text)) return [];
      if (/insert into "account"/.test(text)) throw new Error("synthetic insert failure");
      return [];
    };
    await assert.rejects(
      () =>
        bootstrapAdmin(db, {
          email: "admin@example.com",
          password: VALID.ADMIN_PASSWORD,
          name: "Registrar",
        }),
      /synthetic insert failure/,
    );
    assert.ok(db.queries.some((q) => q.text.trim() === "ROLLBACK"));
  });
});
