#!/usr/bin/env node
/**
 * First-admin bootstrap guard (Q-009, owner decision 2026-12-10).
 *
 * The `ADMIN_EMAIL` / `ADMIN_PASSWORD` / `ADMIN_NAME` bootstrap was
 * REMOVED. This script no longer reads those variables, no longer
 * creates an admin account from them, and no longer hashes or stores
 * any credential: there is deliberately NO admin sign-up page, NO
 * public way to become an admin, and NO default admin credential
 * anywhere in the code. The only behaviour the normal application
 * flow needs from this script is the existence check it already had
 * — exactly one `platform_admin` row — which is preserved verbatim
 * below (`checkAdminExists`).
 *
 * What this script does now, as the last step of the deploy build
 * (`npm run build`: `vite build` → `db:migrate` →
 * `db:bootstrap-admin`):
 * - No `DATABASE_URL` → SKIP, exit 0. A build without a database
 *   cannot verify admin existence, and no admin can be provisioned
 *   without one. This is the local-build case (no DATABASE_URL is
 *   set locally) and is unchanged from before: the script touches
 *   no database here.
 * - A `platform_admin` row exists → SKIP, exit 0 (idempotent).
 *   If any obsolete `ADMIN_*` variable is still set in the
 *   environment, a warning is printed: the vars are ignored, they
 *   create nothing, and they should be deleted from the dashboard
 *   once the owner separately authorizes that cleanup (Q-009 does
 *   NOT authorize deleting or modifying production env vars — this
 *   script never touches them).
 * - NO `platform_admin` row exists → FAIL, exit 1, with a clear
 *   message. The first admin must then be provisioned through an
 *   owner-authorized out-of-band procedure — never silently created,
 *   never silently skipped, and never created from `ADMIN_*` vars.
 *   A fresh database therefore fails the build loudly instead of
 *   deploying an admin-less platform.
 *
 * AMBIGUITY RESOLVED (2026-12-11, Q-009 implementation): the
 * replacement procedure now exists — `scripts/provision-first-
 * admin.mjs` + `docs/ADMIN_PROVISIONING.md`. It is an owner-run,
 * out-of-band script (DATABASE_URL access, password prompted,
 * never logged) that creates exactly one platform_admin in one
 * audited transaction and refuses if any admin already exists.
 * Run it BEFORE the build step that runs this guard, on a fresh
 * database.
 * Recovery (Q-008) must not depend on `ADMIN_*`
 * either: the lockout-recovery design is a separate proposal
 * (Batch D), and TOTP must not land before it is approved.
 *
 * No credentials are ever written to a file, printed, or committed.
 */
import { fileURLToPath } from "node:url";
import pg from "pg";

/** The obsolete bootstrap variables. Read ONLY to warn, never to act on. */
export const OBSOLETE_ADMIN_ENV_VARS = ["ADMIN_EMAIL", "ADMIN_PASSWORD", "ADMIN_NAME"];

/** True when at least one obsolete `ADMIN_*` variable is set. */
export function hasObsoleteAdminEnv(env = process.env) {
  return OBSOLETE_ADMIN_ENV_VARS.some((k) => (env[k] ?? "").trim() !== "");
}

/**
 * Pure decision function (unit-tested): given the environment and
 * whether a `platform_admin` row exists, what should the script do?
 * No I/O, no database, no credential handling.
 *
 * - `{ action: "skip-no-database" }` — no DATABASE_URL; nothing can
 *   be verified and nothing is provisioned.
 * - `{ action: "skip-admin-exists", obsoleteVarsPresent }` — an admin
 *   already exists; obsolete vars (if set) are ignored.
 * - `{ action: "fail-no-admin", obsoleteVarsPresent }` — no admin
 *   exists; the build must fail loudly (see the module header).
 */
export function resolveBootstrapAction(env = process.env, { adminExists }) {
  const databaseUrl = (env.DATABASE_URL ?? "").trim();
  if (!databaseUrl) return { action: "skip-no-database", obsoleteVarsPresent: false };
  const obsoleteVarsPresent = hasObsoleteAdminEnv(env);
  if (adminExists) return { action: "skip-admin-exists", obsoleteVarsPresent };
  return { action: "fail-no-admin", obsoleteVarsPresent };
}

/**
 * The preserved existence check (ROL-010): exactly one role value is
 * admissible, and the check names `platform_admin` specifically. A
 * non-admin row must never satisfy it.
 */
export async function checkAdminExists(db) {
  const existing = await db.query(
    "select user_id from admin_roles where role = 'platform_admin' limit 1",
  );
  return existing.length > 0;
}

function warnObsoleteVars() {
  console.warn(
    "[bootstrap-admin] WARNING: obsolete ADMIN_EMAIL / ADMIN_PASSWORD / ADMIN_NAME " +
      "vars are still set. They are IGNORED — no admin is created from them — " +
      "and they should be deleted from the dashboard once the owner authorizes " +
      "that cleanup (Q-009). This script never deletes or modifies them.",
  );
}

async function main() {
  const databaseUrl = (process.env.DATABASE_URL ?? "").trim();
  if (!databaseUrl) {
    console.log(
      "[bootstrap-admin] DATABASE_URL is not set — cannot verify admin existence; " +
        "skipping (no admin provisioned).",
    );
    return;
  }
  // Same pg setup as scripts/migrate.mjs: strip sslmode, explicit TLS
  // (rejectUnauthorized false for non-loopback — Supabase pooler chain).
  const dbUrl = new URL(databaseUrl);
  const isLoopback = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(
    dbUrl.hostname,
  );
  dbUrl.searchParams.delete("sslmode");
  const pool = new pg.Pool({
    connectionString: dbUrl.toString(),
    max: 1,
    ...(isLoopback ? {} : { ssl: { rejectUnauthorized: false } }),
  });
  const client = await pool.connect();
  try {
    const db = { query: (text, params = []) => client.query(text, params).then((r) => r.rows) };
    const adminExists = await checkAdminExists(db);
    const action = resolveBootstrapAction(process.env, { adminExists });
    if (action.action === "skip-admin-exists") {
      if (action.obsoleteVarsPresent) warnObsoleteVars();
      console.log("[bootstrap-admin] a platform_admin already exists — nothing created (idempotent skip).");
      return;
    }
    // fail-no-admin: no platform_admin exists and ADMIN_* bootstrap
    // was removed (Q-009). Fail loudly; never create one.
    if (action.obsoleteVarsPresent) warnObsoleteVars();
    console.error(
      "[bootstrap-admin] REFUSED: no platform_admin exists and the ADMIN_* " +
        "bootstrap was removed (Q-009, 2026-12-10). This script creates no admin. " +
        "Provision the first admin only through an owner-authorized out-of-band " +
        "procedure, then re-run the build.",
    );
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

const isMain =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main().catch((err) => {
    console.error("[bootstrap-admin] failed:", err?.message || err);
    process.exit(1);
  });
}
