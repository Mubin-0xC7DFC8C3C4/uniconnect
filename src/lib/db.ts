import { pendingMigrations } from "../../scripts/migration-plan.mjs";
import {
  isProductionEnvironment,
  type EnvLike,
  type ProductionDetectionOptions,
} from "./health.server.ts";

/** Which database backend is active. */
export type DbSource = "postgres" | "pglite";

// An empty/whitespace DATABASE_URL (an easy misconfig in deploy UIs) must mean
// "unset" — otherwise production would silently run on the PGLite fallback.
const rawDatabaseUrl =
  typeof process !== "undefined" ? process.env.DATABASE_URL : undefined;
const databaseUrl =
  rawDatabaseUrl && rawDatabaseUrl.trim() ? rawDatabaseUrl : undefined;

/**
 * Pure backend selection: real **Postgres** (Supabase) when a non-blank
 * `DATABASE_URL` is configured, otherwise the local embedded **PGLite**
 * fallback — EXCEPT in production, where a missing `DATABASE_URL` FAILS
 * CLOSED (G4) instead of silently running on a throwaway in-memory DB: it
 * throws, so a misconfigured deploy refuses to serve DB-backed requests
 * rather than accepting registrations into a database that evaporates
 * with the isolate. "Production" is the shared `isProductionEnvironment`
 * predicate (`NODE_ENV=production`, or an unset `NODE_ENV` in a
 * production build — see `docs/ENVIRONMENT_DETECTION.md`), so this
 * agrees with the storage/email refusals.
 *
 * Pure (and unit-tested in `db.fail-closed.test.ts`) so the selection
 * logic does not depend on the module-level env snapshot — the test
 * cannot set `process.env` before this module is imported, so it tests
 * this function instead of `dbSource`. `env` defaults to the live
 * `process.env`; `opts.prodBuild` is a test override for the
 * production-build signal (production code never passes it).
 */
export function resolveDbSource(
  rawUrl: string | undefined,
  env: EnvLike = typeof process !== "undefined" ? process.env : {},
  opts: ProductionDetectionOptions = {},
): DbSource {
  if (rawUrl && rawUrl.trim()) return "postgres";
  if (isProductionEnvironment(env, opts)) {
    throw new Error(
      "DATABASE_URL is not set — refusing to run on the in-memory PGLite fallback in production. " +
        "Set DATABASE_URL to the Supabase pooled connection string.",
    );
  }
  return "pglite";
}

/**
 * Active backend: real **Postgres** (Supabase) when `DATABASE_URL` is set
 * (deployed / configured sandbox), otherwise a local embedded **PGLite**
 * (Postgres compiled to WASM) so the app has a working database even with
 * nothing configured — the live preview included. Swap in Postgres later
 * by just setting `DATABASE_URL`; no code changes.
 *
 * FAIL-CLOSED (G4): in a production build with `DATABASE_URL` unset this
 * THROWS at import time (via `resolveDbSource`) — the module cannot load,
 * so no DB-backed request is ever served on the fallback. Local dev and
 * tests (no `DATABASE_URL`, not a production build) still get PGLite.
 */
export const dbSource: DbSource = resolveDbSource(rawDatabaseUrl);

// ── Postgres (Supabase) connection validation ──────────────────────────
// 2026-11-29 (Option 3): the Neon HTTP driver is gone. The app runs on
// Node (Render), so the database is a plain `pg` Pool over TCP — no
// Neon-only HTTP API, and no `-pooler.` host requirement. All Supabase
// endpoints are accepted by validation; the DEPLOY value is the
// SESSION POOLER (`aws-<region>.pooler.supabase.com`, port 5432,
// session mode — see render.yaml for why: Render is IPv4-only and
// Supabase Direct is IPv6-only on Free, so Direct is forbidden for
// this service; the Transaction pooler, 6543, is not used unless
// independently proven). Validation is scheme/host/database only: a
// malformed URL fails closed with a message that never contains
// credentials (host only). A loopback host is a local-dev Postgres
// (no SSL). Everything else gets TLS (see `createPostgresSql` —
// Supavisor's certificate chain does not verify against the default
// CA store, so verification is off but the wire is still encrypted).

/**
 * Per-query timeout for Postgres queries (ms). Enforced server-side via
 * the pool's `statement_timeout` — a hung query fails after 5 s instead
 * of hanging the request. 5 s is generous for the app's small indexed
 * queries and far below any client timeout.
 */
export const PG_QUERY_TIMEOUT_MS = 5_000;

export type PostgresConnectionValidation = {
  /** Host the URL points at (never logged with credentials — host only). */
  host: string;
  /** Database name from the URL path. */
  database: string;
  /** True when the host looks like a pooler (`…pooler…` in the hostname). */
  pooled: boolean;
  /** True when the host is loopback (local-dev Postgres, exempt from TLS). */
  local: boolean;
};

/** Loopback hosts: a local Postgres for dev is exempt from TLS. */
function isLoopbackHost(host: string): boolean {
  return (
    host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1"
  );
}

/**
 * Build the `pg` connection options for a validated `DATABASE_URL`.
 *
 * Load-bearing detail: `pg` merges a connection string OVER explicit
 * Pool config (`Object.assign({}, config, parse(connectionString))` in
 * `pg/lib/connection-parameters.js`), so a `sslmode=require` in the
 * URL would silently discard an explicit `ssl` option — and in the
 * installed pg version `sslmode=require` means verify-full, which
 * fails against Supabase's pooler certificate chain. The `sslmode`
 * parameter is therefore stripped from the URL here and TLS is set
 * explicitly: none for loopback hosts, encrypted-but-unverified
 * (`rejectUnauthorized: false`) for everything else. The wire is
 * still encrypted; only server-identity verification is skipped.
 * Returns `{ connectionString, ssl? }` to spread into `new Pool(...)`.
 */
export function pgConnectionOptions(connectionString: string): {
  connectionString: string;
  ssl?: { rejectUnauthorized: false };
} {
  const validation = validatePostgresConnectionString(connectionString);
  let cleaned = connectionString;
  try {
    const url = new URL(connectionString);
    url.searchParams.delete("sslmode");
    cleaned = url.toString();
  } catch {
    // Validation already threw for a malformed URL; unreachable.
  }
  return validation.local
    ? { connectionString: cleaned }
    : { connectionString: cleaned, ssl: { rejectUnauthorized: false } };
}

/**
 * Parse + validate a `DATABASE_URL` for the Postgres path. Returns the
 * host / database / pooled-ness, or throws a plain-English error (no
 * credentials in the message — only the host). Pure and unit-tested
 * (`db.test.ts`).
 */
export function validatePostgresConnectionString(
  connectionString: string,
): PostgresConnectionValidation {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error(
      "DATABASE_URL is not a valid URL — expected postgres://user:password@host/database",
    );
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error(
      `DATABASE_URL must use the postgres:// scheme (got ${url.protocol})`,
    );
  }
  const host = url.hostname;
  if (!host) throw new Error("DATABASE_URL has no host");
  const database = url.pathname.replace(/^\//, "");
  if (!database) throw new Error("DATABASE_URL has no database name");
  return {
    host,
    database,
    pooled: host.includes("pooler"),
    local: isLoopbackHost(host),
  };
}

/**
 * Minimal shared SQL surface, satisfied by both Postgres and PGLite. Both the
 * tagged-template and `.query()` forms resolve to an array of row objects:
 *
 *   const sql = await getSql();
 *   const rows = await sql`select * from todos where id = ${id}`; // parameterized
 *   const rows2 = await sql.query("select * from todos where id = $1", [id]);
 */
export interface Sql {
  <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]>;
  query<T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<T[]>;
}

/**
 * Init state lives on globalThis as promises: dev HMR creates new instances of
 * this module, and two instances racing module-level state would open a second
 * pool or run two concurrent PGLite migration passes (whose duplicate
 * `_migrations` insert rejects — and would get memoized, poisoning every later
 * `getSql()`). A failed init clears its slot so the next call retries.
 */
const globalRef = globalThis as typeof globalThis & {
  __pgSqlPromise__?: Promise<Sql>;
  __pgliteInstance__?: Promise<import("@electric-sql/pglite").PGlite>;
  __pgliteMigrateChain__?: Promise<void>;
};

/**
 * Result-type parity: Postgres sends every value as text plus a type OID — the
 * JS value is the DRIVER's parsing choice, and pg and PGLite disagree (pg:
 * int8 -> string, date -> local-midnight Date; PGLite: int8 -> BigInt, which
 * JSON.stringify rejects, date -> UTC Date). Normalize both so preview and
 * production return identical, JSON-safe shapes:
 *   int8/bigint (incl. count(*)) -> number (past 2^53 loses precision — cast
 *                                   `::text` if you ever need huge integers)
 *   date                         -> 'YYYY-MM-DD' string
 *   interval                     -> Postgres interval text
 * numeric already comes back as a string on both (arbitrary precision).
 */
const OID_INT8 = 20;
const OID_DATE = 1082;
const OID_INTERVAL = 1186;
const identity = (v: string) => v;

type Run = <T>(text: string, params: unknown[]) => Promise<T[]>;

/** Wrap a query runner in the tagged-template + `.query()` `Sql` surface. */
function toSql(run: Run): Sql {
  const sql = (async <T = Record<string, unknown>>(
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<T[]> => {
    // Rebuild with $1, $2, … placeholders so values stay parameterized.
    let text = strings[0];
    for (let i = 0; i < values.length; i += 1) text += `$${i + 1}${strings[i + 1]}`;
    return run<T>(text, values);
  }) as unknown as Sql;
  sql.query = <T = Record<string, unknown>>(text: string, params: unknown[] = []) =>
    run<T>(text, params);
  return sql;
}

function createPostgresSql(): Promise<Sql> {
  globalRef.__pgSqlPromise__ ??= (async () => {
    // Plain `pg` Pool over TCP (Supabase). Render runs long-lived Node,
    // so — unlike Workers isolates — a small bounded pool is sound: at
    // most 2 connections here (the Better Auth pool and the registration
    // transaction pool are each bounded the same way, so one instance
    // holds at most 6 connections — far inside Supabase's free-tier
    // connection limits). 5 s to wait for a free
    // connection, idle clients closed after 10 s, 5 s statement timeout.
    //
    // TLS comes from `pgConnectionOptions` (see above): the `sslmode`
    // in a pasted Supabase URL is stripped because `pg` lets the URL
    // override explicit Pool config, and `sslmode=require` means
    // verify-full in the installed pg version.
    const { Pool } = await import("pg");
    const pool = new Pool({
      ...pgConnectionOptions(databaseUrl as string),
      max: 2,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 10_000,
      statement_timeout: PG_QUERY_TIMEOUT_MS,
    });
    // Row shapes follow `pg` defaults, matching the PGLite parsers
    // below: timestamptz -> Date, numeric -> string, int4 -> number.
    // No column in migrations 0001–0005 is int8/bigint or plain date,
    // and every count(*) in the app is cast ::int, so no caller depends
    // on the old Neon HTTP row shapes (int8 as JSON number, ISO strings).
    return toSql(async <T>(text: string, params: unknown[]) => {
      const result = await pool.query(text, params);
      return result.rows as T[];
    });
  })().catch((err) => {
    globalRef.__pgSqlPromise__ = undefined;
    throw err;
  });
  return globalRef.__pgSqlPromise__;
}

async function createPgliteSql(): Promise<Sql> {
  // Embedded Postgres, imported on demand so it never loads on the Postgres path.
  // One in-memory instance per process, shared across HMR module instances, so
  // data survives source edits (it resets on dev-server restart).
  globalRef.__pgliteInstance__ ??= (async () => {
    const { PGlite } = await import("@electric-sql/pglite");
    const pg = new PGlite({
      parsers: {
        [OID_INT8]: Number,
        [OID_DATE]: identity,
        [OID_INTERVAL]: identity,
      },
    });
    await pg.waitReady;
    await pg.exec(
      "create table if not exists _migrations (name text primary key, applied_at timestamptz not null default now())",
    );
    return pg;
  })().catch((err) => {
    globalRef.__pgliteInstance__ = undefined;
    throw err;
  });
  const pg = await globalRef.__pgliteInstance__;

  // Apply migrations/ (the single schema source) so preview matches production.
  // SQL is inlined by the bundler via import.meta.glob (no runtime fs); applied
  // files are tracked in _migrations. The glob does not descend, so the
  // dormant source copy under migrations/auth/ stays out — the live auth
  // schema is the copy at migrations/0001_auth.sql, which does apply.
  // Runs once per module instance
  // — so an HMR reload after adding a migration file applies it live — with
  // passes serialized on a global chain so concurrent callers never
  // double-apply.
  const migrate = async (): Promise<void> => {
    // `import.meta.glob` is a Vite-only API: it exists in the dev server
    // and the Vite build, but NOT in a plain Node runtime (e.g.
    // `node --test`), where calling it throws "import.meta.glob is not
    // a function". The call MUST stay a direct `import.meta.glob(...)`
    // expression — Vite's module runner statically replaces it during
    // transformation, and reading it into a variable first (e.g.
    // `const globFn = import.meta.glob`) breaks dev startup with
    // "import.meta.glob is statically replaced during file
    // transformation" (coordinator regression, fixed 2026-11-28). So
    // the plain-Node fallback is a try/catch around the direct call,
    // not a feature check. When the glob is unavailable, schema
    // application is skipped — plain-Node callers never need a migrated
    // PGLite (tests use fakes; `scripts/validate-migrations.mjs`
    // applies migrations itself), and production uses Postgres with
    // `db:migrate`.
    let migrations: Record<string, string>;
    try {
      migrations = import.meta.glob("/migrations/*.sql", {
        query: "?raw",
        import: "default",
        eager: true,
      }) as Record<string, string>;
    } catch {
      return;
    }
    const doneRows = await pg.query<{ name: string }>(
      "select name from _migrations",
    );
    const done = doneRows.rows.map((r) => r.name);
    for (const { name, path } of pendingMigrations(Object.keys(migrations), done)) {
      // Apply + record atomically (parity with scripts/migrate.mjs) so a failed
      // statement can't leave a file half-applied but untracked.
      await pg.transaction(async (tx) => {
        await tx.exec(migrations[path]);
        await tx.query("insert into _migrations (name) values ($1)", [name]);
      });
    }
  };
  const pass = (globalRef.__pgliteMigrateChain__ ?? Promise.resolve())
    .catch(() => undefined) // an earlier failed pass must not wedge the chain
    .then(migrate);
  globalRef.__pgliteMigrateChain__ = pass;
  await pass;

  return toSql(async <T>(text: string, params: unknown[]) => {
    const result = await pg.query<T>(text, params);
    return result.rows;
  });
}

let sqlPromise: Promise<Sql> | null = null;

async function createSql(): Promise<Sql> {
  if (typeof window !== "undefined") {
    throw new Error(
      "@/lib/db is server-only — call getSql() from a createServerFn handler " +
        "or a server route loader, never from client code.",
    );
  }
  return dbSource === "postgres" ? createPostgresSql() : createPgliteSql();
}

/**
 * Get the shared, **server-only** SQL client. Postgres when `DATABASE_URL`
 * is set, otherwise the local PGLite fallback. Memoized — safe to call
 * per request.
 *
 * Schema comes from `migrations/*.sql`, auto-applied before the first query on
 * both backends — define tables there, never inline in server functions.
 */
export function getSql(): Promise<Sql> {
  sqlPromise ??= createSql().catch((err) => {
    sqlPromise = null; // don't memoize failures — let the next call retry
    throw err;
  });
  return sqlPromise;
}

/**
 * The shared PGLite instance (preview only), with `migrations/*.sql` applied.
 * Lets Better Auth persist to the SAME embedded DB as app data in preview (via a
 * Kysely dialect). Throws when `DATABASE_URL` is set (that path uses Postgres).
 */
export async function getPglite(): Promise<import("@electric-sql/pglite").PGlite> {
  if (dbSource !== "pglite") {
    throw new Error("getPglite() is only available on the PGLite fallback (no DATABASE_URL)");
  }
  await getSql();
  const pg = await globalRef.__pgliteInstance__;
  if (!pg) throw new Error("PGLite instance failed to initialize");
  return pg;
}

/**
 * Finish DB bootstrap before the server handles traffic.
 *
 * - **PGLite** (preview / no `DATABASE_URL`): open the in-memory DB and apply
 *   `migrations/*.sql`. Idempotent — concurrent callers share one promise.
 * - **Postgres**: no-op (pool is created lazily on first query).
 *
 * Vite `configureServer` awaits this at dev startup; production imports of this
 * module kick it off immediately (see bottom of file).
 */
export function ensureDbReady(): Promise<void> {
  if (dbSource !== "pglite") return Promise.resolve();
  return getSql().then(() => undefined);
}

// Server-only eager start: kick PGLite bootstrap as soon as this module loads in
// Node. Client bundles never hit this path (`getSql` throws in the browser).
const globalBoot = globalThis as typeof globalThis & {
  __pgBootstrapPromise__?: Promise<void>;
};
if (typeof window === "undefined" && dbSource === "pglite") {
  // Best-effort eager start only: log a bootstrap failure, never rethrow.
  // Rethrowing here created an unhandled rejection in `node --test`
  // (the PGLite path is best-effort in tests); callers that need the DB
  // still get the real error from `getSql()`, which does not memoize
  // failures.
  globalBoot.__pgBootstrapPromise__ ??= ensureDbReady().catch((err) => {
    globalBoot.__pgBootstrapPromise__ = undefined;
    console.error("[db] PGLite bootstrap failed:", err);
  });
}
