#!/usr/bin/env node
/**
 * First-admin bootstrap (one-time, owner-provisioned).
 *
 * There is deliberately NO admin sign-up page and NO public way to
 * become an admin: the ONLY way an `admin_roles` row is created in
 * production is this script, run by the deploy build (see `package.json`
 * `build`: `vite build && db:migrate && db:bootstrap-admin`) when the
 * owner has set `ADMIN_EMAIL` / `ADMIN_PASSWORD` as Render dashboard
 * secrets. It can also be run by hand (`node scripts/bootstrap-admin.mjs`)
 * with `DATABASE_URL` + the `ADMIN_*` vars set.
 *
 * Rules (all fail-closed, all logged without the password):
 * - Both vars unset -> SKIP silently, exit 0. A deploy without admin
 *   vars is normal (admin already exists, or the owner has not
 *   provisioned one yet).
 * - Exactly one var set -> FAIL (exit 1): a half-provisioned admin is
 *   a misconfiguration, never a silent skip.
 * - Invalid email or password outside 12–128 chars -> FAIL (exit 1).
 *   12 is stricter than the 8-char registration minimum: this is a
 *   privileged account, and the owner chooses the password.
 * - An `admin_roles` row already exists -> SKIP, exit 0 ("an admin
 *   already exists"). The script NEVER creates a second admin and NEVER
 *   overwrites one — it is idempotent, so leaving the vars set through
 *   later deploys is safe (but the owner should still delete them after
 *   the first successful bootstrap + admin login, as hygiene).
 * - The email already belongs to a `user` row -> FAIL (exit 1). An
 *   existing account (e.g. a student) is NEVER converted into an admin
 *   by this script — that would be an escalation path.
 * - Success creates, in ONE transaction: a `user` row (emailVerified
 *   true — the account is owner-provisioned, not self-registered), an
 *   `account` row (`providerId 'credential'`, password hashed with
 *   Better Auth's scrypt `hashPassword`, the same function the e2e
 *   harnesses use to seed admins), and an `admin_roles` row
 *   (`platform_admin`, university NULL, granted_by NULL — there is no
 *   granter yet). The admin then signs in at `/admin/login` with the
 *   provisioned email + password.
 *
 * No credentials are ever written to a file, printed, or committed.
 * The password lives only in the Render dashboard secrets (owner-set)
 * until the owner deletes the vars after bootstrapping.
 *
 * Render Shell is NOT available on free-tier services (Render docs:
 * "Free web services don't support ... Shell access via SSH or the
 * Render Dashboard"), and free services cannot run one-off jobs — so
 * the build-time route above is the only $0 execution path. It needs
 * no shell: the build already runs `db:migrate` against the same
 * DATABASE_URL, so the bootstrap runs in the same step, after the
 * migrations that create `admin_roles`.
 */
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { hashPassword } from "better-auth/crypto";

/** Privileged account: stricter than the 8-char registration minimum. */
export const MIN_ADMIN_PASSWORD_LENGTH = 12;
export const MAX_ADMIN_PASSWORD_LENGTH = 128;
export const DEFAULT_ADMIN_NAME = "UniConnect Admin";

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Read + validate the bootstrap input from env. Returns `null` when
 * NEITHER var is set (skip). Throws when exactly one is set, or when
 * the values are invalid. Never includes the password in an error.
 */
export function validateBootstrapInput(env = process.env) {
  const emailRaw = env.ADMIN_EMAIL?.trim() || "";
  const passwordRaw = env.ADMIN_PASSWORD?.trim() || "";
  const nameRaw = env.ADMIN_NAME?.trim() || "";
  if (!emailRaw && !passwordRaw) return null;
  if (!emailRaw) {
    throw new Error("[bootstrap-admin] ADMIN_EMAIL is missing but ADMIN_PASSWORD is set — refusing to bootstrap a half-provisioned admin.");
  }
  if (!passwordRaw) {
    throw new Error("[bootstrap-admin] ADMIN_PASSWORD is missing but ADMIN_EMAIL is set — refusing to bootstrap a half-provisioned admin.");
  }
  const email = emailRaw.toLowerCase();
  if (!EMAIL_RE.test(email)) {
    throw new Error("[bootstrap-admin] ADMIN_EMAIL is not a valid email address.");
  }
  if (passwordRaw.length < MIN_ADMIN_PASSWORD_LENGTH) {
    throw new Error(
      `[bootstrap-admin] ADMIN_PASSWORD must be at least ${MIN_ADMIN_PASSWORD_LENGTH} characters.`,
    );
  }
  if (passwordRaw.length > MAX_ADMIN_PASSWORD_LENGTH) {
    throw new Error(
      `[bootstrap-admin] ADMIN_PASSWORD must be at most ${MAX_ADMIN_PASSWORD_LENGTH} characters.`,
    );
  }
  if (nameRaw.length > 120) {
    throw new Error("[bootstrap-admin] ADMIN_NAME must be at most 120 characters.");
  }
  return { email, password: passwordRaw, name: nameRaw || DEFAULT_ADMIN_NAME };
}

/**
 * Create the first admin, or refuse. `db` is a minimal query port
 * (`query(text, params?) => rows[]`) — the same shape the registration
 * `DbPort` uses — so tests inject a fake. `hash` defaults to Better
 * Auth's scrypt `hashPassword`.
 *
 * Returns `{ created: true, userId, email }` on success, or
 * `{ created: false, reason: "admin-exists" }` when an admin already
 * exists (idempotent skip). Throws when the email already belongs to
 * a user row (never converts an existing account into an admin).
 */
export async function bootstrapAdmin(db, input, { hash = hashPassword } = {}) {
  const existing = await db.query(
    "select user_id from admin_roles limit 1",
  );
  if (existing.length > 0) {
    return { created: false, reason: "admin-exists" };
  }
  const users = await db.query(
    `select id from "user" where email = $1 limit 1`,
    [input.email],
  );
  if (users.length > 0) {
    throw new Error(
      "[bootstrap-admin] ADMIN_EMAIL already belongs to a user account — refusing to convert an existing account into an admin.",
    );
  }
  const userId = randomUUID();
  const hashed = await hash(input.password);
  const now = new Date().toISOString();
  await db.query("BEGIN");
  try {
    await db.query(
      `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       values ($1, $2, $3, true, $4, $4)`,
      [userId, input.name, input.email, now],
    );
    await db.query(
      `insert into "account" (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
       values ($1, $2, 'credential', $3, $4, $5, $5)`,
      [randomUUID(), userId, userId, hashed, now],
    );
    await db.query(
      `insert into admin_roles (user_id, role, university, granted_by)
       values ($1, 'platform_admin', null, null)`,
      [userId],
    );
    await db.query("COMMIT");
  } catch (err) {
    try {
      await db.query("ROLLBACK");
    } catch {
      // ROLLBACK fails when the connection died — keep the original error.
    }
    throw err;
  }
  return { created: true, userId, email: input.email };
}

async function main() {
  let input;
  try {
    input = validateBootstrapInput(process.env);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
  if (!input) {
    console.log("[bootstrap-admin] ADMIN_EMAIL/ADMIN_PASSWORD not set — skipping (no admin to provision).");
    return;
  }
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    console.error(
      "[bootstrap-admin] ADMIN_* vars are set but DATABASE_URL is not — refusing to bootstrap without a database.",
    );
    process.exit(1);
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
    const result = await bootstrapAdmin(db, input);
    if (!result.created) {
      console.log("[bootstrap-admin] an admin already exists — nothing created (idempotent skip).");
      return;
    }
    console.log(
      `[bootstrap-admin] first admin created: ${result.email} (user ${result.userId}). ` +
        "Sign in at /admin/login, then DELETE the ADMIN_EMAIL / ADMIN_PASSWORD / ADMIN_NAME vars from the dashboard.",
    );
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
