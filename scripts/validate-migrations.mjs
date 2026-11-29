#!/usr/bin/env node
/**
 * Migration validator (Stream C): applies `migrations/*.sql` in order to a
 * FRESH in-memory PGLite database — the same engine `src/lib/db.ts` uses as
 * its local fallback — and checks the result. No live database is ever
 * touched: this script does not read `DATABASE_URL` at all.
 *
 * Checks:
 * 1. Every `migrations/*.sql` file applies cleanly, in filename order
 *    (0001_auth.sql before 0002_registration.sql — 0002's foreign keys
 *    reference the `"user"` table 0001 creates).
 * 2. All expected tables exist (`"user"`, `"session"`, `"account"`,
 *    `"verification"`, `student_profiles`, `verification_requests`,
 *    `id_documents`, `otp_codes`, `admin_reviews`, `admin_roles`,
 *    `audit_logs`).
 * 3. Re-applying is idempotent (every statement is `IF NOT EXISTS`).
 * 4. Key constraints hold: the case-insensitive student-ID unique index
 *    rejects `' MU-123 '` after `'mu-123'`; the one-open-request partial
 *    unique index rejects a second `pending_review` request for the same
 *    user but allows one after the first is `rejected` (the resubmission
 *    path); `id_documents` rejects a second `front` for one request.
 * 5. `migrations/auth/0001_auth.sql` is byte-identical to
 *    `migrations/0001_auth.sql` (the copy 0002's header comment relies on).
 *
 * Usage: `node scripts/validate-migrations.mjs` (or `npm run db:validate`).
 * Exit 0 = all checks passed; exit 1 = failure, with the failing check
 * named. Requires the `@electric-sql/pglite` dev dependency (already in
 * package.json).
 */
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { PGlite } from "@electric-sql/pglite";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const migrationsDir = join(repoRoot, "migrations");

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
}

async function main() {
  const entries = (await readdir(migrationsDir))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  check(
    "core migrations present (0001_auth, 0002_registration)",
    entries.includes("0001_auth.sql") && entries.includes("0002_registration.sql"),
    entries.join(", "),
  );
  // Migration numbers must be unique: applied files are keyed by basename
  // in _migrations, so a duplicate number is a real failure, not a warning.
  // (Resolved 2026-11-27: the status-token migration was renumbered from
  // 0003 to 0004 before any live database applied either file. Never rename
  // a migration casually after it has been applied anywhere.)
  const prefixes = entries.map((n) => n.split("_")[0]);
  const dupes = [...new Set(prefixes.filter((p, i) => prefixes.indexOf(p) !== i))];
  check("no duplicate migration numbers", dupes.length === 0, dupes.join(", "));

  const authTop = await readFile(join(migrationsDir, "0001_auth.sql"), "utf8");
  const authNested = await readFile(join(migrationsDir, "auth", "0001_auth.sql"), "utf8");
  check("migrations/auth/0001_auth.sql is byte-identical to migrations/0001_auth.sql", authTop === authNested);

  const pg = new PGlite();
  await pg.waitReady;
  try {
    // Apply in order, twice (idempotency).
    for (let pass = 1; pass <= 2; pass += 1) {
      for (const name of entries) {
        const sql = await readFile(join(migrationsDir, name), "utf8");
        await pg.exec(sql);
      }
      check(`pass ${pass}: all migrations apply cleanly`, true);
    }

    const tables = (
      await pg.query(
        `select table_name from information_schema.tables
          where table_schema = 'public' order by table_name`,
      )
    ).rows.map((r) => r.table_name);
    for (const expected of [
      "user",
      "session",
      "account",
      "verification",
      "student_profiles",
      "verification_requests",
      "id_documents",
      "otp_codes",
      "admin_reviews",
      "admin_roles",
      "audit_logs",
      "email_outbox",
      "verification_status_tokens",
      "activation_tokens",
      "activation_sessions",
    ]) {
      check(`table exists: ${expected}`, tables.includes(expected));
    }

    // Seed the FK parents, then exercise the constraints.
    await pg.exec(
      `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       values ('u-1', 'A', 'a@example.com', false, now(), now()),
              ('u-2', 'B', 'b@example.com', false, now(), now())`,
    );
    await pg.exec(
      `insert into student_profiles (user_id, full_name, phone, personal_email, student_id, status)
       values ('u-1', 'A', '01700000000', 'a@example.com', 'mu-123', 'pending_review')`,
    );
    let rejected = false;
    try {
      await pg.exec(
        `insert into student_profiles (user_id, full_name, phone, personal_email, student_id, status)
         values ('u-2', 'B', '01700000001', 'b@example.com', ' MU-123 ', 'pending_review')`,
      );
    } catch {
      rejected = true;
    }
    check("case/whitespace-insensitive student-ID uniqueness ('mu-123' vs ' MU-123 ')", rejected);

    await pg.exec(
      `insert into verification_requests (id, user_id, status) values ('r-1', 'u-1', 'pending_review')`,
    );
    let secondOpenRejected = false;
    try {
      await pg.exec(
        `insert into verification_requests (id, user_id, status) values ('r-2', 'u-1', 'pending_review')`,
      );
    } catch {
      secondOpenRejected = true;
    }
    check("one open request per user (second pending_review rejected)", secondOpenRejected);

    await pg.exec(`update verification_requests set status = 'rejected' where id = 'r-1'`);
    await pg.exec(
      `insert into verification_requests (id, user_id, status) values ('r-2', 'u-1', 'pending_review')`,
    );
    check("new request allowed after previous is rejected (resubmission path)", true);

    await pg.exec(
      `insert into id_documents (id, user_id, verification_request_id, side, storage_key, content_type, byte_size, sha256_hex)
       values ('d-1', 'u-1', 'r-2', 'front', 'k-front', 'image/jpeg', 10, '${"a".repeat(64)}')`,
    );
    let secondFrontRejected = false;
    try {
      await pg.exec(
        `insert into id_documents (id, user_id, verification_request_id, side, storage_key, content_type, byte_size, sha256_hex)
         values ('d-2', 'u-1', 'r-2', 'front', 'k-front-2', 'image/jpeg', 10, '${"b".repeat(64)}')`,
      );
    } catch {
      secondFrontRejected = true;
    }
    check("one front document per request (second front rejected)", secondFrontRejected);

    // 0013_activation: new lifecycle states, activation OTP purpose,
    // activation token/session tables + one-live-per-request guards, and
    // the approval-email outcome columns. (Owner brief 2026-11-29.)
    await pg.exec(
      `insert into verification_requests (id, user_id, status) values ('r-3', 'u-2', 'pending_email_verification')`,
    );
    check("verification_requests accepts 'pending_email_verification'", true);
    await pg.exec(`update verification_requests set status = 'active' where id = 'r-3'`);
    check("verification_requests accepts 'active'", true);
    let badStatusRejected = false;
    try {
      await pg.exec(
        `insert into verification_requests (id, user_id, status) values ('r-4', 'u-2', 'bogus')`,
      );
    } catch {
      badStatusRejected = true;
    }
    check("verification_requests still rejects an unknown status", badStatusRejected);
    await pg.exec(
      `insert into otp_codes (id, user_id, identifier, channel, purpose, code_hash, code_salt, expires_at)
       values ('o-1', 'u-1', 'a@example.com', 'email', 'activation', 'aa', 'bb', now() + interval '10 minutes')`,
    );
    check("otp_codes accepts purpose 'activation'", true);
    const emailCols = (
      await pg.query(
        `select column_name from information_schema.columns
          where table_name = 'verification_requests'
            and column_name in ('activation_email_status', 'activation_email_error', 'activation_email_sent_at')`,
      )
    ).rows.map((r) => r.column_name);
    check(
      "verification_requests has activation_email_* columns",
      emailCols.length === 3,
      emailCols.join(", "),
    );
    // One live activation token per request: a second live token is
    // rejected; consuming the first allows a fresh one (the resend path).
    await pg.exec(
      `insert into activation_tokens (token_hash, verification_request_id, user_id, expires_at)
       values ('tok-1', 'r-2', 'u-1', now() + interval '7 days')`,
    );
    let secondLiveTokenRejected = false;
    try {
      await pg.exec(
        `insert into activation_tokens (token_hash, verification_request_id, user_id, expires_at)
         values ('tok-2', 'r-2', 'u-1', now() + interval '7 days')`,
      );
    } catch {
      secondLiveTokenRejected = true;
    }
    check("one live activation token per request (second live rejected)", secondLiveTokenRejected);
    await pg.exec(`update activation_tokens set consumed_at = now() where token_hash = 'tok-1'`);
    await pg.exec(
      `insert into activation_tokens (token_hash, verification_request_id, user_id, expires_at)
       values ('tok-2', 'r-2', 'u-1', now() + interval '7 days')`,
    );
    check("fresh activation token allowed after the old one is consumed", true);
    // One live activation session per request (same guard).
    await pg.exec(
      `insert into activation_sessions (session_token_hash, verification_request_id, user_id, activation_token_hash, expires_at)
       values ('ses-1', 'r-2', 'u-1', 'tok-2', now() + interval '60 minutes')`,
    );
    let secondLiveSessionRejected = false;
    try {
      await pg.exec(
        `insert into activation_sessions (session_token_hash, verification_request_id, user_id, activation_token_hash, expires_at)
         values ('ses-2', 'r-2', 'u-1', 'tok-2', now() + interval '60 minutes')`,
      );
    } catch {
      secondLiveSessionRejected = true;
    }
    check("one live activation session per request (second live rejected)", secondLiveSessionRejected);
    // The one-open-request rule now covers 'approved' too: u-1's r-2 is
    // pending_review, so a second request in 'approved' must be rejected.
    let secondApprovedRejected = false;
    try {
      await pg.exec(
        `insert into verification_requests (id, user_id, status) values ('r-5', 'u-1', 'approved')`,
      );
    } catch {
      secondApprovedRejected = true;
    }
    check("one open request per user covers 'approved'", secondApprovedRejected);
  } finally {
    await pg.close();
  }

  if (failures > 0) {
    console.error(`[validate-migrations] ${failures} check(s) FAILED.`);
    process.exit(1);
  }
  console.log("[validate-migrations] all checks passed.");
}

main().catch((err) => {
  console.error("[validate-migrations] failed:", err?.message || err);
  process.exit(1);
});
