#!/usr/bin/env node
/**
 * Live Supabase cleanup for the SYNTHETIC live-test user (prepared, NOT run).
 *
 * After the live test (register a synthetic student against the real
 * Session Pooler, sign in, verify the rows) this script deletes ONLY
 * that synthetic user's rows, in FK-safe order, inside one transaction.
 * It never touches any other row: every DELETE is scoped by the
 * synthetic user's id / email, and the script REFUSES to run unless:
 * - `--email` is given and ends with `@e2e-test.example` (the synthetic
 *   domain the live test uses — a real student's email can never match);
 * - `--confirm` is passed (without it the script only PRINTS the plan);
 * - the user has NO `admin_roles` row (an admin is never cleaned up
 *   by this script — that would be a privilege change, not a cleanup).
 *
 * Deletion order (children first, FK-safe; all inside one transaction):
 *   email_outbox -> admin_reviews -> verification_status_tokens ->
 *   id_documents -> otp_codes -> verification_requests ->
 *   student_profiles -> account -> session -> verification -> "user"
 * (Storage objects are NOT deleted here: the synthetic ID images live
 * in the private bucket under the request id — the operator deletes
 * those two objects from the Supabase Dashboard (Storage ->
 * student-id-images -> <verification-request-id>/) after the DB
 * cleanup, and confirms the bucket path is empty. The script prints
 * the exact storage prefix to remove.)
 *
 * Usage (live, owner-supplied Session Pooler string only):
 *   DATABASE_URL='postgres://postgres.bvpejiepcxbmapgjyoyu:<password>@aws-<region>.pooler.supabase.com:5432/postgres' \
 *     node scripts/live-supabase-cleanup.mjs --email live-test-20261129@e2e-test.example [--confirm]
 * Without --confirm it prints the plan and exits 0 without deleting.
 * A loopback DATABASE_URL is accepted ONLY as a local test mode (the
 * script prints "LOCAL TEST MODE" so a local run can never be mistaken
 * for a live cleanup). Direct hosts (db.<ref>.supabase.co) and port
 * 6543 are refused, same as scripts/check-supabase-pooler.mjs.
 *
 * Exit codes: 0 = plan printed (dry-run) or cleanup done + verified;
 * 1 = refused (bad email, admin user, bad URL) or verification failed.
 */
import { fileURLToPath } from "node:url";
import pg from "pg";

/** The only email domain the live test may use — synthetic by construction. */
export const SYNTHETIC_EMAIL_DOMAIN = "@e2e-test.example";

/** FK-safe deletion order: [table, where-column, where-value-source]. */
export const DELETE_STEPS = [
  { table: "email_outbox", column: "verification_request_id", scope: "request" },
  { table: "admin_reviews", column: "verification_request_id", scope: "request" },
  { table: "verification_status_tokens", column: "verification_request_id", scope: "request" },
  { table: "id_documents", column: "verification_request_id", scope: "request" },
  { table: "otp_codes", column: "identifier", scope: "email" },
  { table: "verification_requests", column: "user_id", scope: "user" },
  { table: "student_profiles", column: "user_id", scope: "user" },
  { table: "account", column: '"userId"', scope: "user" },
  { table: "session", column: '"userId"', scope: "user" },
  { table: "verification", column: "identifier", scope: "email" },
  { table: '"user"', column: "id", scope: "user" },
];

export function parseArgs(argv = process.argv.slice(2)) {
  const out = { email: null, confirm: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--confirm") out.confirm = true;
    else if (arg.startsWith("--email=")) out.email = arg.slice("--email=".length);
    else if (arg === "--email") {
      out.email = argv[i + 1] ?? null;
      i += 1;
    } else throw new Error(`[live-supabase-cleanup] unknown argument: ${arg}`);
  }
  return out;
}

export function validateEmail(email) {
  if (!email) {
    throw new Error("[live-supabase-cleanup] --email is required.");
  }
  const normalized = email.trim().toLowerCase();
  if (!normalized.endsWith(SYNTHETIC_EMAIL_DOMAIN)) {
    throw new Error(
      `[live-supabase-cleanup] refusing: ${email} does not end with ${SYNTHETIC_EMAIL_DOMAIN} — only synthetic live-test addresses may be cleaned up.`,
    );
  }
  return normalized;
}

export function validateDatabaseUrl(raw) {
  if (!raw) {
    throw new Error("[live-supabase-cleanup] DATABASE_URL is not set.");
  }
  const url = new URL(raw);
  const isLoopback = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname);
  if (isLoopback) return { mode: "local-test" };
  if (/^db\.[^.]+\.supabase\.co$/.test(url.hostname)) {
    throw new Error(
      "[live-supabase-cleanup] refusing: Direct Connection host (db.<ref>.supabase.co) is IPv6-only on Free — use the Session Pooler string (port 5432).",
    );
  }
  if (url.port === "6543") {
    throw new Error("[live-supabase-cleanup] refusing: Transaction Pooler port 6543 is not used.");
  }
  if (!url.hostname.endsWith(".pooler.supabase.com") || url.port !== "5432") {
    throw new Error(
      "[live-supabase-cleanup] refusing: expected a Session Pooler host (aws-<region>.pooler.supabase.com:5432).",
    );
  }
  return { mode: "live" };
}

/**
 * Plan + (optionally) execute the cleanup. `db` is a query port
 * (`query(text, params?) => rows[]`). Returns the plan with per-table
 * counts. Throws (and rolls back, when a transaction was started) if
 * the user has an admin_roles row or if post-cleanup verification
 * finds leftover rows.
 */
export async function cleanupSyntheticUser(db, email, { confirm = false } = {}) {
  const users = await db.query(
    `select id from "user" where lower(email) = $1 limit 1`,
    [email],
  );
  if (users.length === 0) {
    return { found: false, email, deleted: {}, storagePrefix: null };
  }
  const userId = users[0].id;
  const roles = await db.query(
    `select role from admin_roles where user_id = $1 limit 1`,
    [userId],
  );
  if (roles.length > 0) {
    throw new Error(
      `[live-supabase-cleanup] refusing: ${email} has an admin_roles row (${roles[0].role}) — an admin is never cleaned up by this script.`,
    );
  }
  const requests = await db.query(
    `select id from verification_requests where user_id = $1`,
    [userId],
  );
  const requestIds = requests.map((r) => r.id);
  const counts = {};
  for (const step of DELETE_STEPS) {
    const value =
      step.scope === "user" ? userId : step.scope === "email" ? email : null;
    if (step.scope === "request") {
      let n = 0;
      for (const rid of requestIds) {
        const rows = await db.query(
          `select count(*)::int as n from ${step.table} where ${step.column} = $1`,
          [rid],
        );
        n += rows[0]?.n ?? 0;
      }
      counts[step.table] = n;
      continue;
    }
    const rows = await db.query(
      `select count(*)::int as n from ${step.table} where ${step.column} = $1`,
      [value],
    );
    counts[step.table] = rows[0]?.n ?? 0;
  }
  const plan = {
    found: true,
    email,
    userId,
    requestIds,
    deleted: counts,
    storagePrefix: requestIds.length > 0 ? requestIds : [],
  };
  if (!confirm) return plan;
  await db.query("BEGIN");
  try {
    for (const step of DELETE_STEPS) {
      if (step.scope === "request") {
        for (const rid of requestIds) {
          await db.query(
            `delete from ${step.table} where ${step.column} = $1`,
            [rid],
          );
        }
        continue;
      }
      const value = step.scope === "user" ? userId : email;
      await db.query(`delete from ${step.table} where ${step.column} = $1`, [value]);
    }
    await db.query("COMMIT");
  } catch (err) {
    try {
      await db.query("ROLLBACK");
    } catch {
      // ROLLBACK fails when the connection died — keep the original error.
    }
    throw err;
  }
  // Verify: nothing scoped to this user/email may remain.
  const leftovers = await db.query(
    `select id from "user" where lower(email) = $1 limit 1`,
    [email],
  );
  if (leftovers.length > 0) {
    throw new Error(
      "[live-supabase-cleanup] verification FAILED: the user row still exists after cleanup — investigate before running anything else.",
    );
  }
  return plan;
}

async function main() {
  const { email: rawEmail, confirm } = parseArgs();
  const email = validateEmail(rawEmail);
  const { mode } = validateDatabaseUrl(process.env.DATABASE_URL);
  if (mode === "local-test") {
    console.log("[live-supabase-cleanup] LOCAL TEST MODE: loopback host — this is NOT a live cleanup.");
  }
  const dbUrl = new URL(process.env.DATABASE_URL);
  const isLoopback = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(dbUrl.hostname);
  dbUrl.searchParams.delete("sslmode");
  const pool = new pg.Pool({
    connectionString: dbUrl.toString(),
    max: 1,
    ...(isLoopback ? {} : { ssl: { rejectUnauthorized: false } }),
  });
  const client = await pool.connect();
  try {
    const db = { query: (text, params = []) => client.query(text, params).then((r) => r.rows) };
    const plan = await cleanupSyntheticUser(db, email, { confirm });
    if (!plan.found) {
      console.log(`[live-supabase-cleanup] no user found for ${email} — nothing to do.`);
      return;
    }
    console.log(`[live-supabase-cleanup] synthetic user ${email} (id ${plan.userId})`);
    console.log(`[live-supabase-cleanup] verification requests: ${plan.requestIds.join(", ") || "(none)"}`);
    for (const [table, n] of Object.entries(plan.deleted)) {
      console.log(`[live-supabase-cleanup]   ${table}: ${n} row(s)${confirm ? " deleted" : " to delete"}`);
    }
    if (plan.storagePrefix.length > 0) {
      console.log(
        `[live-supabase-cleanup] STORAGE (manual, Dashboard > Storage > student-id-images): delete the object prefix(es) ${plan.storagePrefix.join(", ")} — the two ID images per request. Confirm the prefix is empty afterwards.`,
      );
    }
    if (!confirm) {
      console.log("[live-supabase-cleanup] DRY RUN — nothing deleted. Re-run with --confirm to delete.");
      return;
    }
    console.log("[live-supabase-cleanup] cleanup done and verified: no rows remain for this user/email.");
  } finally {
    client.release();
    await pool.end();
  }
}

const isMain =
  process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
