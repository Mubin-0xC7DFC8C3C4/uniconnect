#!/usr/bin/env node
/**
 * UniConnect backup / restore runbook (Stream D).
 *
 * This script NEVER deletes, overwrites, drops, or restores anything.
 * There is deliberately no destructive mode: it only PRINTS the
 * runbook, and — with explicit confirmation — runs READ-ONLY
 * verification queries (row counts, _migrations, outbox depth).
 *
 * Usage:
 *   node scripts/backup-restore-runbook.mjs
 *       Print the full runbook (backup, restore, retention). No
 *       database connection, no credentials needed, always safe.
 *
 *   node scripts/backup-restore-runbook.mjs --check
 *       Read-only verification against DATABASE_URL. Requires BOTH:
 *         UNICONNECT_RUNBOOK_CONFIRM=READ-ONLY
 *       and DATABASE_URL set in the environment. Runs only
 *       SELECT count(*) / SELECT name queries (listed in
 *       READ_ONLY_QUERIES below). Refuses to run without the
 *       confirmation variable, and refuses if it is any other value.
 *       Never run this against production without the owner's
 *       explicit authorisation for that check.
 *
 *   Any other argument: usage error, exit 1.
 *
 * Full procedures (pg_dump, Neon branching / instant restore, R2
 * backup, admin bootstrap, retention rules): docs/BACKUP_RECOVERY.md.
 */

const CONFIRM_VALUE = "READ-ONLY";

/** The ONLY statements --check may run. No writes, no DDL, no deletes. */
export const READ_ONLY_QUERIES = [
  { name: "_migrations (applied files)", sql: "select name from _migrations order by name" },
  { name: "student_profiles rows", sql: "select count(*)::text as n from student_profiles" },
  { name: "verification_requests rows", sql: "select count(*)::text as n from verification_requests" },
  { name: "id_documents rows", sql: "select count(*)::text as n from id_documents" },
  { name: "otp_codes rows", sql: "select count(*)::text as n from otp_codes" },
  { name: "admin_roles rows", sql: "select count(*)::text as n from admin_roles" },
  { name: "audit_logs rows", sql: "select count(*)::text as n from audit_logs" },
  { name: "email_outbox by status", sql: "select status, count(*)::text as n from email_outbox group by status order by status" },
  { name: "verification_status_tokens rows", sql: "select count(*)::text as n from verification_status_tokens" },
];

export function printRunbook() {
  console.log(`
UniConnect backup / restore runbook — READ-ONLY script (never deletes or overwrites)
====================================================================================
Full procedures: docs/BACKUP_RECOVERY.md. Summary:

1. BEFORE EVERY PRODUCTION DEPLOY THAT INCLUDES A MIGRATION (and weekly while
   real students register): take a pg_dump against the SESSION POOLER
   connection string (the same DATABASE_URL the app uses — a real
   Postgres session, so pg_dump works over it):
     pg_dump "<session-pooler-connection-string>?sslmode=require" \\
       --no-owner --no-privileges --format=custom \\
       --file="uniconnect-backup-YYYY-MM-DD.dump"
   Verify it immediately (pg_restore --list), store it access-controlled
   and encrypted. The dump contains personal data: never email it, never
   commit it, never upload it to a file host.

2. POINT-IN-TIME RESTORE (Neon free tier: 6 hours of history, 1 GB of
   changes): Neon console -> Branches -> Restore -> restore to a NEW branch,
   verify on staging, then switch production DATABASE_URL to it. Anything
   older than 6 hours needs the pg_dump from step 1.

3. R2 (ID card images): the database holds only storage keys, never bytes.
   Back up the bucket objects (monthly, and before any retention purge) to
   owner-controlled encrypted storage with the R2 API credentials. A DB
   restore without the R2 restore leaves id_documents rows pointing at
   missing objects.

4. RETENTION / CLEANUP (operator-only, owner approval required, never automatic):
   - Safe to delete: expired/consumed otp_codes; expired/consumed
     verification_status_tokens; 'sent' email_outbox rows older than 90 days.
   - NEVER bulk-delete: audit_logs (decision trail), "user" rows (cascades to
     everything), 'queued'/'sending' outbox rows (mail the system still owes).
   - ID images: ONLY via purgeExpiredIdImages, 90 days after the FINAL decision
     (PROPOSED default, not approved); verification_failed and open requests
     are never purged.

5. ADMIN BOOTSTRAP: no admin sign-up page exists. The ADMIN_*
   bootstrap was REMOVED (Q-009, 2026-12-10): scripts/bootstrap-admin.mjs
   no longer reads ADMIN_EMAIL / ADMIN_PASSWORD / ADMIN_NAME and creates
   no admin; it only guards (fails the build when no platform_admin
   exists, skips idempotently when one does). The first admin is
   provisioned only through an owner-authorized out-of-band procedure
   (see docs/BACKUP_RECOVERY.md §5). If the obsolete ADMIN_* vars are
   still set in the Render dashboard, delete them only once the owner
   separately authorizes that cleanup. Render Shell is NOT available on
   free tier, so there is no shell route to seed an admin.

6. VERIFY (read-only) with:  node scripts/backup-restore-runbook.mjs --check
   Requires UNICONNECT_RUNBOOK_CONFIRM=READ-ONLY and DATABASE_URL.
   Runs only the SELECT queries listed in READ_ONLY_QUERIES.
`);
}

async function runCheck() {
  const confirm = process.env.UNICONNECT_RUNBOOK_CONFIRM;
  if (confirm !== CONFIRM_VALUE) {
    console.error(
      "[runbook] --check refused: set UNICONNECT_RUNBOOK_CONFIRM=READ-ONLY " +
        "to confirm you intend a read-only check, and only with the owner's " +
        "authorisation. Nothing was run.",
    );
    process.exit(1);
  }
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    console.error("[runbook] --check refused: DATABASE_URL is not set. Nothing was run.");
    process.exit(1);
  }
  // Never print the connection string (it holds the password).
  console.log("[runbook] read-only check: running SELECT queries only (no writes).");
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 1 });
  try {
    for (const { name, sql } of READ_ONLY_QUERIES) {
      const res = await pool.query(sql);
      console.log(`  ${name}: ${JSON.stringify(res.rows)}`);
    }
    console.log("[runbook] read-only check done. No data was changed.");
  } finally {
    await pool.end();
  }
}

const args = process.argv.slice(2);
if (args.length === 0) {
  printRunbook();
} else if (args.length === 1 && args[0] === "--check") {
  await runCheck();
} else {
  console.error(
    "Usage: node scripts/backup-restore-runbook.mjs [--check]\n" +
      "  (no args)  print the runbook\n" +
      "  --check    read-only verification; requires UNICONNECT_RUNBOOK_CONFIRM=READ-ONLY and DATABASE_URL",
  );
  process.exit(1);
}

// Keep `node --test` honest: this file has no test surface of its own;
// READ_ONLY_QUERIES is exported so a test can assert it contains no
// write statement.
export function assertReadOnlyQueries() {
  const forbidden = /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke)\b/i;
  for (const { sql } of READ_ONLY_QUERIES) {
    if (forbidden.test(sql)) throw new Error(`runbook query is not read-only: ${sql}`);
  }
  return true;
}
