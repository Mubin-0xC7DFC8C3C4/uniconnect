#!/usr/bin/env node
/**
 * Deploy-time database migrator (node-postgres, `pg`).
 *
 * Runs during `npm run build` (deploy-time), applying pending files
 * in ../migrations to DATABASE_URL. Each file is applied in one transaction and
 * recorded in a `_migrations` table, so it runs once and is safe to re-run.
 *
 * The read is non-recursive, so the dormant source copy under
 * migrations/auth/ is not applied — the live auth schema is the copy at
 * migrations/0001_auth.sql (see migrations/0002_registration.sql header).
 *
 * No DATABASE_URL (local / preview builds) -> FAIL CLOSED (non-zero
 * exit) unless the deployer explicitly opts out with `--allow-skip` or
 * `MIGRATE_SKIP=1`. A silent skip used to let `npm run deploy` succeed
 * against an empty schema (Wave 1 fix 3): the build-time migration step
 * is the only thing standing between a deploy and an unmigrated
 * database, so skipping it must be a deliberate, visible choice, never
 * the default. NOTE: on Render, DATABASE_URL must be set as a service
 * env var BEFORE the first build — `npm run build` runs `vite build`
 * and then this script, and Render exposes env vars to the build.
 *
 * TLS: the `sslmode` parameter is stripped from the URL and TLS is set
 * explicitly (see `pgConnectionOptions` in src/lib/db.ts for why:
 * `pg` lets the URL override explicit Pool config, and
 * `sslmode=require` means verify-full in the installed pg version,
 * which fails against Supabase's pooler certificate chain).
 */
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import pg from "pg";
import { pendingMigrations } from "./migration-plan.mjs";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  const explicitSkip =
    process.argv.includes("--allow-skip") || process.env.MIGRATE_SKIP === "1";
  if (!explicitSkip) {
    console.error(
      "[migrate] DATABASE_URL is not set — refusing to skip migrations. " +
        "Set DATABASE_URL as a Render service env var before building, " +
        "or pass --allow-skip / MIGRATE_SKIP=1 to " +
        "skip explicitly (local / preview builds only).",
    );
    process.exit(1);
  }
  console.log(
    "[migrate] DATABASE_URL not set — skipping by explicit opt-out (--allow-skip / MIGRATE_SKIP=1).",
  );
  process.exit(0);
}

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

async function main() {
  let entries;
  try {
    entries = await readdir(migrationsDir);
  } catch {
    console.log("[migrate] no migrations/ directory — nothing to do.");
    return;
  }
  // An app with no schema of its own must not pay for a database connection.
  if (pendingMigrations(entries, []).length === 0) {
    console.log("[migrate] no migrations — nothing to do.");
    return;
  }

  const dbUrl = new URL(databaseUrl);
  const isLoopback = ["localhost", "127.0.0.1", "::1", "[::1]"].includes(
    dbUrl.hostname,
  );
  // Strip sslmode (see header): pg lets the URL override explicit Pool
  // config, and sslmode=require means verify-full here.
  dbUrl.searchParams.delete("sslmode");
  const pool = new pg.Pool({
    connectionString: dbUrl.toString(),
    max: 1,
    ...(isLoopback ? {} : { ssl: { rejectUnauthorized: false } }),
  });
  const client = await pool.connect();
  try {
    await client.query(
      "CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())",
    );
    const applied = (await client.query("SELECT name FROM _migrations")).rows.map(
      (r) => r.name,
    );

    let count = 0;
    for (const { name } of pendingMigrations(entries, applied)) {
      const text = await readFile(join(migrationsDir, name), "utf8");
      try {
        await client.query("BEGIN");
        // pg's simple-query protocol runs a whole multi-statement file at once.
        await client.query(text);
        await client.query("INSERT INTO _migrations (name) VALUES ($1)", [name]);
        await client.query("COMMIT");
      } catch (err) {
        console.error(`[migrate] error applying ${name}`);
        try {
          await client.query("ROLLBACK");
        } catch {
          // ROLLBACK fails when the connection died — keep the original error.
        }
        throw err;
      }
      console.log(`[migrate] applied ${name}`);
      count += 1;
    }
    console.log(count ? `[migrate] done — ${count} migration(s) applied.` : "[migrate] up to date.");
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error("[migrate] failed:", err?.message || err);
  // pg errors carry the context needed to debug a bad SQL file.
  for (const key of ["code", "detail", "hint", "position", "where"]) {
    if (err?.[key] != null) console.error(`[migrate]   ${key}: ${err[key]}`);
  }
  process.exit(1);
});
