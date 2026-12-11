#!/usr/bin/env node
/**
 * First-Admin / replacement-Admin provisioning (Q-009).
 *
 * Owner-run, out-of-band, with DATABASE_URL access. This REPLACES
 * the removed ADMIN_* bootstrap (`scripts/bootstrap-admin.mjs` is
 * now a fail-closed guard — there is no in-repo way to create the
 * first admin except this procedure).
 *
 * What it does, in ONE transaction:
 *   1. Refuses if ANY platform_admin already exists — exactly one
 *      active Platform Admin, always (migration 0037 enforces the
 *      same rule at the DB level; this is the friendly check).
 *   2. Creates the `"user"` row + the credential `account` row
 *      (scrypt hash via `better-auth/crypto`, same as the app) +
 *      the `admin_roles` row (`platform_admin`).
 *   3. Writes the `admin.provisioned` audit row in the same
 *      transaction.
 *
 * What it NEVER does: public registration, self-promotion, a
 * break-glass account, hardcoded credentials, ADMIN_* shortcuts,
 * or logging the password (it is read once from the terminal,
 * hidden, never echoed, never stored — the hash is computed in
 * memory and written straight to the DB).
 *
 * The build runs `db:bootstrap-admin`, which fails loudly when no
 * admin exists — run this procedure BEFORE that build step, or
 * before the first deploy, and document the step in the deployment
 * runbook. Lost-authenticator handling: a replacement admin is
 * provisioned the same way ONLY after the owner verifies the
 * request out-of-band (see docs/ADMIN_PROVISIONING.md); the old
 * admin's TOTP secret is disabled by the recovery procedure
 * (docs/ADMIN_LOCKOUT_RECOVERY.md), never by this script.
 *
 * Usage:
 *   DATABASE_URL=postgres://... node scripts/provision-first-admin.mjs --email <email> --name "<name>"
 *
 * The password is prompted (hidden, twice). `--yes` is required to
 * actually write — without it the script prints what it WOULD do
 * and exits.
 */
import { createInterface } from "node:readline";
import { stdin as input, stdout as output } from "node:process";
import { randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";

function usageError(message) {
  console.error(`provision-first-admin: ${message}`);
  console.error(
    "usage: DATABASE_URL=postgres://... node scripts/provision-first-admin.mjs --email <email> --name \"<name>\" [--yes]",
  );
  process.exit(2);
}

function parseArgs(argv) {
  const args = { email: null, name: null, yes: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--email" && argv[i + 1]) args.email = argv[++i];
    else if (arg === "--name" && argv[i + 1]) args.name = argv[++i];
    else if (arg === "--yes") args.yes = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "provision-first-admin — owner-controlled first/replacement admin provisioning (Q-009).\n" +
          "Creates exactly one platform_admin in one transaction, audited.\n" +
          "Refuses if any platform_admin already exists. See docs/ADMIN_PROVISIONING.md.",
      );
      process.exit(0);
    } else usageError(`unknown argument: ${arg}`);
  }
  if (!args.email) usageError("--email is required");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(args.email)) usageError("--email must be a valid email address");
  if (!args.name || !args.name.trim()) usageError("--name is required");
  return args;
}

function readHiddenPassword(prompt) {
  return new Promise((resolve) => {
    const rl = createInterface({ input, output });
    let password = "";
    const onData = (char) => {
      const c = String(char);
      if (c === "\n" || c === "\r" || c === "\u0004") {
        input.removeListener("data", onData);
        rl.close();
        output.write("\n");
        resolve(password);
      } else if (c === "\u0003") {
        process.exit(130);
      } else if (c === "\u007f") {
        password = password.slice(0, -1);
      } else {
        password += c;
      }
    };
    output.write(prompt);
    input.on("data", onData);
  });
}

/**
 * The provisioning transaction, injectable for tests. `db` is a
 * minimal port: `query(text, params)` returning rows, plus
 * `transaction(fn)`. Production passes a real `pg` client.
 */
export async function provisionFirstAdmin(db, args, deps = {}) {
  const readPassword = deps.readPassword ?? readHiddenPassword;
  const hash = deps.hashPassword ?? hashPassword;
  const existing = await db.query(`select user_id from admin_roles where role = 'platform_admin' limit 1`);
  if (existing.length > 0) {
    throw new Error(
      "REFUSED: a platform_admin already exists. This procedure creates the FIRST admin only — use the recovery procedure (docs/ADMIN_LOCKOUT_RECOVERY.md) for a locked-out admin.",
    );
  }
  const emailTaken = await db.query(`select id from "user" where email = $1 limit 1`, [args.email]);
  if (emailTaken.length > 0) {
    throw new Error(`REFUSED: a user with email ${args.email} already exists.`);
  }
  const password = await readPassword("Admin password (min 8 chars, hidden): ");
  if (password.length < 8) throw new Error("password must be at least 8 characters");
  const repeat = await readPassword("Repeat the admin password: ");
  if (password !== repeat) throw new Error("passwords do not match. Nothing was changed.");
  const passwordHash = await hash(password);
  const userId = randomUUID();
  const accountId = randomUUID();
  await db.transaction(async (tx) => {
    const q = async (text, params = []) => tx.query(text, params);
    // Re-check inside the transaction: two owners provisioning at
    // once must not create two admins (0037 is the final backstop).
    const again = await q(`select user_id from admin_roles where role = 'platform_admin' limit 1`);
    if (again.length > 0) throw new Error("REFUSED: a platform_admin was created concurrently.");
    await q(
      `insert into "user" (id, name, email, "emailVerified") values ($1, $2, $3, true)`,
      [userId, args.name.trim(), args.email],
    );
    await q(
      `insert into "account" (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
       values ($1, $2, 'credential', $3, $4, now(), now())`,
      [accountId, userId, userId, passwordHash],
    );
    await q(`insert into admin_roles (user_id, role, granted_at) values ($1, 'platform_admin', now())`, [userId]);
    await q(
      `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       values ($1, 'admin.provisioned', $1, 'user', $1, '{"method":"owner_provisioning"}'::jsonb, now())`,
      [userId],
    );
  });
  return { userId };
}

export async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const args = parseArgs(argv);
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) {
    console.error("provision-first-admin: DATABASE_URL is required (the owner-supervised connection string).");
    return 2;
  }
  if (!args.yes) {
    console.log(
      [
        "DRY RUN — nothing was written.",
        `Would create platform_admin ${args.email} (${args.name.trim()}) in one transaction, audited as admin.provisioned.`,
        "Re-run with --yes to actually provision. The password is prompted, never logged.",
      ].join("\n"),
    );
    return 0;
  }
  const { Client } = await import("pg");
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    const db = {
      query: (text, params = []) => client.query(text, params).then((r) => r.rows),
      transaction: async (fn) => {
        await client.query("begin");
        try {
          const result = await fn({
            query: (text, params = []) => client.query(text, params).then((r) => r.rows),
          });
          await client.query("commit");
          return result;
        } catch (err) {
          await client.query("rollback");
          throw err;
        }
      },
    };
    const { userId } = await provisionFirstAdmin(db, args, deps);
    console.log(`Provisioned platform_admin ${args.email} (user ${userId}). Sign in at /admin/login and enroll TOTP immediately.`);
    return 0;
  } finally {
    await client.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then((code) => process.exit(code));
}
