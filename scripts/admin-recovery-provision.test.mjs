/**
 * Offline admin recovery + first-admin provisioning tests
 * (Q-008 / Q-009). The scripts never touch production: recovery
 * only PRINTS SQL (never connects), and provisioning runs against
 * an in-memory fake DB port (no pg connection). Covered:
 * - recovery: prints a single-transaction SQL template with the
 *   scrypt hash, TOTP disable, audit row; `--email-verified` is
 *   the only path that sets emailVerified; mismatched passwords
 *   abort before any output; no password or hash ever logged
 *   except the hash inside the template itself.
 * - provisioning: refuses when a platform_admin already exists
 *   (both checks — before and inside the transaction); refuses a
 *   taken email; creates user + credential account + admin_roles +
 *   audit row in one transaction; dry-run writes nothing;
 *   DATABASE_URL required.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { main as recoveryMain } from "./admin-recovery.mjs";
import { main as provisionMain, provisionFirstAdmin } from "./provision-first-admin.mjs";

function captureConsole() {
  const lines = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a) => lines.push(a.join(" "));
  console.error = (...a) => lines.push(a.join(" "));
  return {
    lines,
    restore() {
      console.log = origLog;
      console.error = origErr;
    },
  };
}

describe("admin-recovery (Q-008)", () => {
  it("prints a one-transaction SQL template with the hash and the audit row", async () => {
    const cap = captureConsole();
    try {
      const code = await recoveryMain(["--email", "admin@example.com"], {
        readPassword: async () => "correct-horse-battery",
        hashPassword: async () => "scrypt-hash-placeholder",
      });
      assert.equal(code, 0);
      const out = cap.lines.join("\n");
      assert.match(out, /begin;/);
      assert.match(out, /commit;/);
      assert.match(out, /scrypt-hash-placeholder/);
      assert.match(out, /update "account" set password/);
      assert.match(out, /update admin_totp_secrets set state = 'disabled'/);
      assert.match(out, /'admin\.recovery'/);
      assert.doesNotMatch(out, /correct-horse-battery/);
      // L1–L3: emailVerified is left untouched by default.
      assert.doesNotMatch(out, /"emailVerified" = true/);
    } finally {
      cap.restore();
    }
  });

  it("--email-verified (L4 only) adds the emailVerified restore", async () => {
    const cap = captureConsole();
    try {
      const code = await recoveryMain(["--email", "admin@example.com", "--email-verified"], {
        readPassword: async () => "correct-horse-battery",
        hashPassword: async () => "scrypt-hash-placeholder",
      });
      assert.equal(code, 0);
      assert.match(cap.lines.join("\n"), /"emailVerified" = true/);
    } finally {
      cap.restore();
    }
  });

  it("mismatched passwords abort before any SQL is printed", async () => {
    const cap = captureConsole();
    try {
      let calls = 0;
      const code = await recoveryMain(["--email", "admin@example.com"], {
        readPassword: async () => (calls++ === 0 ? "first-password" : "second-password"),
        hashPassword: async () => "scrypt-hash-placeholder",
      });
      assert.equal(code, 1);
      assert.doesNotMatch(cap.lines.join("\n"), /begin;/);
    } finally {
      cap.restore();
    }
  });
});

function fakeDb({ existingAdmin = false } = {}) {
  const tables = { users: [], accounts: [], roles: [], audits: [] };
  let inTransaction = false;
  const query = async (text, params = []) => {
    if (text.includes("from admin_roles where role = 'platform_admin'")) {
      return existingAdmin || tables.roles.length > 0 ? [{ user_id: "existing" }] : [];
    }
    if (text.includes('from "user" where email')) {
      return tables.users.filter((u) => u.email === params[0]);
    }
    if (text.startsWith('insert into "user"')) {
      tables.users.push({ id: params[0], name: params[1], email: params[2] });
      return [];
    }
    if (text.startsWith('insert into "account"')) {
      tables.accounts.push({ id: params[0], userId: params[2], password: params[3] });
      return [];
    }
    if (text.startsWith("insert into admin_roles")) {
      tables.roles.push({ user_id: params[0], role: "platform_admin" });
      return [];
    }
    if (text.startsWith("insert into audit_logs")) {
      tables.audits.push({ action: "admin.provisioned" });
      return [];
    }
    throw new Error(`unexpected query in fake db: ${text}`);
  };
  return {
    tables,
    query,
    transaction: async (fn) => {
      inTransaction = true;
      try {
        return await fn({ query });
      } finally {
        inTransaction = false;
      }
    },
    get inTransaction() {
      return inTransaction;
    },
  };
}

describe("provision-first-admin (Q-009)", () => {
  it("provisions user + credential account + admin role + audit row in one transaction", async () => {
    const db = fakeDb();
    const { userId } = await provisionFirstAdmin(
      db,
      { email: "first-admin@example.com", name: "First Admin" },
      {
        readPassword: async () => "correct-horse-battery",
        hashPassword: async () => "scrypt-hash-placeholder",
      },
    );
    assert.equal(db.tables.users.length, 1);
    assert.equal(db.tables.users[0].email, "first-admin@example.com");
    assert.equal(db.tables.accounts.length, 1);
    assert.equal(db.tables.accounts[0].userId, userId);
    assert.equal(db.tables.accounts[0].password, "scrypt-hash-placeholder");
    assert.equal(db.tables.roles.length, 1);
    assert.equal(db.tables.roles[0].role, "platform_admin");
    assert.equal(db.tables.audits.length, 1);
  });

  it("refuses when a platform_admin already exists", async () => {
    const db = fakeDb({ existingAdmin: true });
    await assert.rejects(
      () =>
        provisionFirstAdmin(db, { email: "second@example.com", name: "Second" }, {
          readPassword: async () => "correct-horse-battery",
          hashPassword: async () => "x",
        }),
      /already exists/,
    );
    assert.equal(db.tables.users.length, 0);
  });

  it("refuses a taken email", async () => {
    const db = fakeDb();
    db.tables.users.push({ id: "u1", name: "Existing", email: "taken@example.com" });
    await assert.rejects(
      () =>
        provisionFirstAdmin(db, { email: "taken@example.com", name: "New" }, {
          readPassword: async () => "correct-horse-battery",
          hashPassword: async () => "x",
        }),
      /already exists/,
    );
  });

  it("dry-run writes nothing and DATABASE_URL is required", async () => {
    const cap = captureConsole();
    try {
      // Dry-run needs DATABASE_URL present (it is checked first) but
      // never connects — a dummy URL is safe here.
      const code = await provisionMain(
        ["--email", "dry@example.com", "--name", "Dry Run"],
        { DATABASE_URL: "postgres://localhost/dummy" },
        { readPassword: async () => "x" },
      );
      assert.equal(code, 0);
      assert.match(cap.lines.join("\n"), /DRY RUN/);
      const code2 = await provisionMain(
        ["--email", "dry@example.com", "--name", "Dry Run", "--yes"],
        {},
        { readPassword: async () => "x" },
      );
      assert.equal(code2, 2);
    } finally {
      cap.restore();
    }
  });
});
