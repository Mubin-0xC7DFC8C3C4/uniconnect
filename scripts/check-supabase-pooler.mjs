/**
 * Read-only Session Pooler connectivity check (2026-11-29, Option 3).
 *
 * Purpose: verify a Supabase SESSION POOLER DATABASE_URL the moment one
 * is available, WITHOUT changing any production data. This script performs
 * ONLY reads:
 *   - `SELECT 1`                    (auth + connectivity probe)
 *   - `SELECT version()`            (server version, for the report)
 *   - information_schema lookup    (does public._migrations exist?)
 *   - `SELECT name FROM public._migrations` (which migrations applied)
 * It never issues a write or DDL statement of any kind, never creates a
 * table, never inserts, updates, deletes, alters, drops or truncates
 * anything, and never runs `db:migrate`. The deploy-time fallback live
 * proof remains the build's `db:migrate` step, which fails closed
 * (build fails, nothing deploys) if the connection ever fails.
 *
 * Usage:
 *   DATABASE_URL='postgres://postgres.<ref>:<password>@aws-<region>.pooler.supabase.com:5432/postgres' \
 *     node scripts/check-supabase-pooler.mjs
 *
 * The URL is NEVER printed (host only, on error). The script refuses:
 *   - no DATABASE_URL set
 *   - a Direct host (db.<ref>.supabase.co) — Direct is IPv6-only on
 *     Free and Render is IPv4-only, so Direct is forbidden for this
 *     service; use the Session Pooler string from the Supabase
 *     dashboard (Connect -> "Session pooler", port 5432)
 *   - a Transaction Pooler host on port 6543 — not used unless
 *     independently proven
 * A loopback host is accepted ONLY as a local test mode (the script
 * prints "LOCAL TEST MODE" so a local run can never be mistaken for a
 * Supabase check). The expected DATABASE_URL for this project is the
 * Session Pooler: postgres://postgres.bvpejiepcxbmapgjyoyu:<password>
 * @aws-<region>.pooler.supabase.com:5432/postgres (region/host copied
 * exactly from the dashboard, never guessed).
 *
 * Exit codes: 0 = connected and all read checks passed; 1 = anything
 * else (refused URL, connection failure, or a check failure).
 */
import pg from "pg";

const { Pool } = pg;

const rawUrl = process.env.DATABASE_URL?.trim();
if (!rawUrl) {
  console.error(
    "REFUSED: DATABASE_URL is not set.\n" +
      "Set it to the Supabase Session Pooler string (Connect -> \"Session pooler\", port 5432)\n" +
      "and re-run. Nothing was attempted.",
  );
  process.exit(1);
}

let url;
try {
  url = new URL(rawUrl);
} catch {
  console.error("REFUSED: DATABASE_URL is not a valid URL. Nothing was attempted.");
  process.exit(1);
}
if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
  console.error(`REFUSED: DATABASE_URL scheme must be postgres:// (got ${url.protocol}).`);
  process.exit(1);
}
if (!url.hostname || !url.pathname || url.pathname === "/") {
  console.error("REFUSED: DATABASE_URL must include a host and a database name.");
  process.exit(1);
}

const host = url.hostname;
const port = Number(url.port || 5432);
const isLoopback = host === "localhost" || host === "127.0.0.1" || host === "::1";
const isPooler = host.includes("pooler");

if (!isLoopback && !isPooler) {
  console.error(
    `REFUSED: host ${host} is not a Supabase pooler host.\n` +
      "Direct Connection (db.<ref>.supabase.co) is IPv6-only on Free and Render is IPv4-only,\n" +
      "so Direct is FORBIDDEN for this Render service. Use the Session Pooler string from the\n" +
      "Supabase dashboard (Connect -> \"Session pooler\", port 5432). Nothing was attempted.",
  );
  process.exit(1);
}
if (isPooler && port === 6543) {
  console.error(
    `REFUSED: ${host}:6543 is the Transaction Pooler, which is NOT used unless independently proven.\n` +
      "Use the Session Pooler string (port 5432) from the Supabase dashboard (Connect -> \"Session pooler\").\n" +
      "Nothing was attempted.",
  );
  process.exit(1);
}
if (isPooler && port !== 5432) {
  console.error(`REFUSED: pooler host ${host} on unexpected port ${port} (expected 5432).`);
  process.exit(1);
}

if (isLoopback) {
  console.log("LOCAL TEST MODE: loopback host — this is NOT a Supabase check.");
} else {
  console.log(`Checking Session Pooler host ${host}:5432 (read-only, no writes, no DDL)…`);
}

// Same TLS treatment as the app (src/lib/db.ts pgConnectionOptions):
// `pg` lets a URL's sslmode override explicit Pool config, and
// sslmode=require means verify-full in this pg version, which fails
// against Supavisor's certificate chain — so strip sslmode and set
// unverified-but-encrypted TLS explicitly. No TLS for loopback.
const clean = new URL(rawUrl);
clean.searchParams.delete("sslmode");
const pool = new Pool({
  connectionString: clean.toString(),
  ssl: isLoopback ? undefined : { rejectUnauthorized: false },
  max: 1,
  connectionTimeoutMillis: 5_000,
  idleTimeoutMillis: 10_000,
  statement_timeout: 5_000,
});

try {
  const probe = await pool.query("SELECT 1 AS ok");
  console.log(`SELECT 1: ${probe.rows[0]?.ok === 1 ? "ok" : "UNEXPECTED"}`);

  const version = await pool.query("SELECT version() AS version");
  console.log(`Server: ${version.rows[0]?.version}`);

  const exists = await pool.query(
    "SELECT EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = '_migrations') AS migrations_table_exists",
  );
  const tableExists = exists.rows[0]?.migrations_table_exists === true;
  console.log(`_migrations table present: ${tableExists ? "yes" : "no"}`);
  if (tableExists) {
    const applied = await pool.query(
      "SELECT name FROM public._migrations ORDER BY name",
    );
    console.log(`Applied migrations (${applied.rows.length}):`);
    for (const row of applied.rows) console.log(`  - ${row.name}`);
  } else {
    console.log("No migrations applied yet — db:migrate has not run against this database.");
  }

  console.log("READ-ONLY CHECK PASSED: connected, SELECT 1 ok, no data changed.");
  process.exitCode = 0;
} catch (err) {
  console.error(
    `CHECK FAILED against host ${host}:5432: ${err instanceof Error ? err.message : String(err)}`,
  );
  process.exitCode = 1;
} finally {
  await pool.end();
}
