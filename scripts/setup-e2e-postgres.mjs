/**
 * Recreate the throwaway local Postgres fixture for the built-proxy e2e
 * (`scripts/e2e-proxy-built.mjs`). The fixture is EPHEMERAL: it lives in
 * /tmp and is wiped by a VM/service restart (which also wipes the
 * apt-installed PostgreSQL binaries — reinstall with
 * `sudo apt-get install -y postgresql-16` first). This script rebuilds
 * it idempotently, so a lost fixture is one command away:
 *
 *   node scripts/setup-e2e-postgres.mjs
 *
 * What it creates (local test data ONLY — never a production database;
 * Supabase remains the one production DB):
 *   - Cluster at /tmp/uniconnect-pg/data, socket /tmp/uniconnect-pg,
 *     port 5433 (started if not already running).
 *   - Role + database `uniconnect_e2e`; the DB password is generated
 *     once and kept in /tmp/uniconnect-pg/pw.txt (chmod 600), reused
 *     on later runs.
 *   - All repo migrations applied via `scripts/migrate.mjs`
 *     (0001-0005 + 0012_gemini_consent).
 *   - Platform admin `e2e-built-admin@e2e-test.example` (real scrypt
 *     hash via better-auth/crypto, `admin_roles` row
 *     `platform_admin`); its password is generated once and kept in
 *     /tmp/uniconnect-pg/admin-pw.txt (chmod 600), reused on later
 *     runs. The e2e script reads both password files — it never
 *     generates or prints them.
 *
 * Nothing here touches the repo, the network, or any cloud account.
 * Safe to re-run: existing cluster / role / database / admin are
 * reused, migrations are re-applied only if pending.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import pg from "pg";

const { Client } = pg;

const PG_BIN = "/usr/lib/postgresql/16/bin";
const BASE = "/tmp/uniconnect-pg";
const DATA = join(BASE, "data");
const PORT = 5433;
const DB = "uniconnect_e2e";
const ROLE = "uniconnect_e2e";
const E2E_ADMIN_EMAIL = "e2e-built-admin@e2e-test.example";
const PW_FILE = join(BASE, "pw.txt");
const ADMIN_PW_FILE = join(BASE, "admin-pw.txt");

function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { stdio: "inherit", ...opts });
}

function readOrCreatePassword(file, label) {
  if (existsSync(file)) return readFileSync(file, "utf8").trim();
  const pw = randomBytes(24).toString("base64url");
  writeFileSync(file, `${pw}\n`, { mode: 0o600 });
  chmodSync(file, 0o600);
  console.log(`[setup-e2e-postgres] generated ${label} password in ${file}`);
  return pw;
}

mkdirSync(BASE, { recursive: true });
// The agent's umask (0007) makes new dirs group-only, and the server
// (running as `postgres`) must write its socket + lock file into BASE —
// so BASE itself is postgres-owned. The password files inside stay
// root-owned 0600; only this script and the e2e scripts read them.
sh("chown", ["postgres:postgres", BASE]);
const dbPassword = readOrCreatePassword(PW_FILE, "database");
const adminPassword = readOrCreatePassword(ADMIN_PW_FILE, "admin");

if (!existsSync(join(PG_BIN, "initdb"))) {
  console.error(
    `[setup-e2e-postgres] PostgreSQL 16 binaries not found at ${PG_BIN}.\n` +
      "Install them first: sudo apt-get install -y postgresql-16",
  );
  process.exit(1);
}

// 1. Cluster (initdb once) + start (no-op if already running).
// PostgreSQL refuses to run as root: the cluster is owned by the
// `postgres` system user (created by the postgresql-16 package).
// The password files stay root-owned (chmod 600) — only this script
// and the e2e scripts read them; the server never needs them.
if (!existsSync(join(DATA, "PG_VERSION"))) {
  console.log("[setup-e2e-postgres] initdb new cluster (as postgres user)…");
  sh("mkdir", ["-p", DATA]);
  sh("chown", ["postgres:postgres", DATA]);
  sh("su", [
    "postgres", "-s", "/bin/bash", "-c",
    `${join(PG_BIN, "initdb")} -D ${DATA} -U postgres --auth=trust`,
  ]);
}
const running = spawnSync(join(PG_BIN, "pg_isready"), ["-h", BASE, "-p", String(PORT), "-U", "postgres"], {
  stdio: "pipe",
}).status === 0;
if (!running) {
  console.log("[setup-e2e-postgres] starting cluster (as postgres user)…");
  // The server log must exist and be postgres-owned (BASE is root-owned).
  const logFile = join(BASE, "server.log");
  if (!existsSync(logFile)) writeFileSync(logFile, "", { mode: 0o644 });
  sh("chown", ["postgres:postgres", logFile]);
  sh("su", [
    "postgres", "-s", "/bin/bash", "-c",
    // listen_addresses=127.0.0.1 (TCP for the e2e/pooler scripts) AND
    // the Unix socket in BASE (-k) for local psql-style access.
    `${join(PG_BIN, "pg_ctl")} -D ${DATA} -o "-k ${BASE} -p ${PORT} -c listen_addresses='127.0.0.1'" -l ${join(BASE, "server.log")} start`,
  ]);
} else {
  console.log("[setup-e2e-postgres] cluster already running.");
}

// 2. Role + database (idempotent).
const superClient = new Client({
  host: BASE,
  port: PORT,
  user: "postgres",
  database: "postgres",
});
await superClient.connect();
try {
  const roles = await superClient.query("select 1 from pg_roles where rolname = $1", [ROLE]);
  // CREATE/ALTER ROLE do not accept a bind parameter for the password —
  // it must be a literal. The password is generated base64url (no
  // quotes by construction); escape defensively anyway.
  const pwLiteral = `'${dbPassword.replace(/'/g, "''")}'`;
  if (roles.rows.length === 0) {
    await superClient.query(`create role ${ROLE} login password ${pwLiteral}`);
    console.log(`[setup-e2e-postgres] created role ${ROLE}.`);
  } else {
    await superClient.query(`alter role ${ROLE} with password ${pwLiteral}`);
  }
  const dbs = await superClient.query("select 1 from pg_database where datname = $1", [DB]);
  if (dbs.rows.length === 0) {
    await superClient.query(`create database ${DB} owner ${ROLE}`);
    console.log(`[setup-e2e-postgres] created database ${DB}.`);
  }
} finally {
  await superClient.end();
}

// 3. Migrations (the repo's own runner; applies only pending files).
console.log("[setup-e2e-postgres] applying migrations…");
sh("node", ["scripts/migrate.mjs"], {
  cwd: new URL("..", import.meta.url).pathname,
  env: {
    ...process.env,
    DATABASE_URL: `postgres://${ROLE}:${encodeURIComponent(dbPassword)}@127.0.0.1:${PORT}/${DB}`,
  },
});

// 4. Platform admin (upsert by email; real scrypt hash).
const { hashPassword } = await import("better-auth/crypto");
const client = new Client({
  host: "127.0.0.1",
  port: PORT,
  user: ROLE,
  password: dbPassword,
  database: DB,
});
await client.connect();
try {
  const existing = await client.query(
    `select u.id from "user" u join admin_roles ar on ar.user_id = u.id
      where u.email = $1 and ar.role = 'platform_admin'`,
    [E2E_ADMIN_EMAIL],
  );
  if (existing.rows.length === 1) {
    console.log(`[setup-e2e-postgres] admin ${E2E_ADMIN_EMAIL} already seeded.`);
  } else {
    const userId = randomUUID();
    const now = new Date().toISOString();
    const passwordHash = await hashPassword(adminPassword);
    await client.query(
      `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       values ($1, $2, $3, true, $4, $4)`,
      [userId, "E2E Built Admin", E2E_ADMIN_EMAIL, now],
    );
    await client.query(
      `insert into "account" (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
       values ($1, $2, 'credential', $3, $4, $5, $5)`,
      [randomUUID(), userId, userId, passwordHash, now],
    );
    await client.query(
      `insert into admin_roles (user_id, role, university) values ($1, 'platform_admin', null)`,
      [userId],
    );
    console.log(`[setup-e2e-postgres] seeded admin ${E2E_ADMIN_EMAIL}.`);
  }
} finally {
  await client.end();
}

console.log(
  `[setup-e2e-postgres] fixture ready: postgres://127.0.0.1:${PORT}/${DB} (password in ${PW_FILE}); admin password in ${ADMIN_PW_FILE}.`,
);
