# Neon connection pooling — Workers-compatible (Stream D, 2026-11-28)

## Decision

**The Workers runtime DB path (`src/lib/db.ts`, `getSql()` when
`DATABASE_URL` is set) now uses the `@neondatabase/serverless` HTTP driver
(`neon()`, v1.2.2, installed 2026-11-28), NOT `pg` over TCP.**

## Why the HTTP driver (and not the alternatives)

| Approach | Verdict | Reason |
| --- | --- | --- |
| `pg` Pool over TCP (previous code) | **Rejected** | `pg` opens up to `max` (default 10) sockets **per isolate**, and Workers isolates spin up per request burst. A traffic spike can exhaust Neon's connection limit from the edge while each isolate still thinks it is fine. The old code also set **no limits and no timeouts at all** (`new Pool({ connectionString })` — default `max: 10`, no `connectionTimeoutMillis`, no `statement_timeout`), so a hung query could hang the invocation. |
| `pg` + Hyperdrive | **Rejected for now** | Hyperdrive would keep `pg` semantics (transactions, `LISTEN`, session state) and pool at the edge, but it is a second moving part: a Hyperdrive binding in `wrangler.jsonc`, a `hyperdrive` connection string, and a paid-plan consideration for the pooling behaviour the app actually needs. The app's queries are all short, single-statement, indexed reads/writes plus explicit transactions (see below) — none of them needs a persistent connection. Hyperdrive remains the fallback if a future feature needs session state (advisory locks, `LISTEN`/`NOTIFY`, prepared-statement-heavy flows). |
| `@neondatabase/serverless` **HTTP driver** (`neon()`) | **Chosen** | Stateless HTTPS POST per query — **zero connections held**, so there is nothing per-isolate to exhaust and nothing to leak when an isolate freezes. One query = one subrequest (well inside the 50/invocation Free budget). No `nodejs_compat` TCP sockets, no pool warm-up: the first query in a cold isolate costs one HTTPS round-trip, not TCP+TLS+auth. Per-query timeout via `AbortSignal.timeout` (pg had none). The driver is dependency-light (no `ws` needed for the HTTP path) and its `.query(text, params, opts?)` + tagged-template API matches the existing `Sql` surface. |

## What changed in code

- `src/lib/db.ts` — `createNeonSql()` now builds `neon(databaseUrl)` and
  wraps it in the existing `toSql()` surface (tagged template + `.query()`),
  so **no caller changed**. Per query:
  - `fetchOptions: { signal: AbortSignal.timeout(NEON_QUERY_TIMEOUT_MS) }`
    with `NEON_QUERY_TIMEOUT_MS = 5_000` — a hung query fails after 5 s
    instead of hanging the invocation.
  - Rows pass through `normalizeNeonRow()` (see parity below).
  - Startup fails closed unless the URL is a **pooled endpoint** (see next
    section) — `assertPooledNeonEndpoint()` throws a plain-English error
    with no credentials in it.
- `package.json` — added `@neondatabase/serverless@^1.2.2` (installed
  cleanly; `npm install` exit 0; test suites below stayed green).
  (The `better-auth ^1.7.7` and `db:validate` lines in the same file are
  pre-existing working-copy changes from another stream, not this one.)
- The PGLite fallback path is untouched: with no `DATABASE_URL` the app
  still runs on embedded PGLite, and local tests still use it.

## Pooled-endpoint requirement (fail closed)

`DATABASE_URL` **must** be Neon's **pooled** connection string — host
`ep-…-pooler.<region>.aws.neon.tech` (Neon dashboard → Connection Details
→ "Pooled connection"). A loopback host (`localhost`, `127.0.0.1`) is
exempt (local-dev Postgres). Any other host throws at startup:

> `DATABASE_URL host … is not a Neon pooled endpoint — use the pooled
> connection string (host …-pooler.…), or a loopback host for local dev`

Why fail closed instead of merely warning: the HTTP driver itself would
work against a direct endpoint, but the app still has **two remaining
`pg` pools** (below) that open direct TCP connections per isolate. A
non-pooled URL would silently keep the connection-exhaustion risk this
switch is meant to remove, while looking migrated. The pooled endpoint
(`PgBouncer`, transaction mode) is what bounds those pools too.

## Result parity (pg/PGLite → Neon HTTP)

The HTTP API returns JSON, so result shapes differ in two places; both
are normalised or already handled:

- `timestamptz` arrives as an ISO string where pg/PGLite returned a
  `Date`. `normalizeNeonRow()` converts ISO-timestamp strings back to
  `Date`. Plain `date` columns (`YYYY-MM-DD`, no `T`) stay strings —
  matching the old pg `OID_DATE` identity parser. (Callers already accept
  `Date | string` anyway: `isOtpLive`, `rowToStatus`.)
- `int8`/`bigint` → `Number` (matching the old pg `OID_INT8` parser);
  `numeric` stays a string on both drivers. `count(*)::int` casts used
  in queries return `int4` → JSON number on both.
- One documented trade-off: a text column that merely *looks like* an
  ISO timestamp would be converted to a `Date`. No text column in the
  schema holds ISO timestamps, so this is the parity-correct choice;
  it is pinned by a test (`src/lib/db.test.ts`).

## What is NOT changed (follow-ups for the owning streams)

Two `pg` pools remain. The G6 pass (2026-11-28) now enforces the pooled-
endpoint requirement on both of them — `assertPooledNeonEndpoint` runs
before `new Pool(...)` in `src/lib/auth/server.ts` (`resolveAuthDatabase`)
and before pool memoisation/reuse in `src/lib/registration/register.server.ts`
(`resolveTransactionDatabaseUrl`, called first by `withTransaction`), so a
non-pooled `DATABASE_URL` fails closed on those paths too (loopback exempt,
as in the HTTP path). What has NOT changed is the transport: both pools
still open direct TCP connections per isolate, with no limits/timeouts.
Migration was considered and rejected with reasons (see below); the
remaining follow-ups are pool limits/timeouts and, if ever wanted, the
WebSocket-pool migration — each needs staging verification.

1. **`src/lib/auth/server.ts`** — Better Auth's database: `pg` `Pool`,
   no limits, no timeouts (assertion now enforced, see above). Migration
   to the HTTP driver is not possible — Better Auth needs a pg-compatible
   `Pool`/Kysely dialect and `neon()` has no pool/client API it can use.
   Candidate follow-ups: `Pool` from `@neondatabase/serverless` (pg-
   compatible pool over WebSocket, still holds connections, unverified
   here) with staging proof, or keep `pg` with hardened limits
   (`max: 2`, `connectionTimeoutMillis: 5_000`,
   `idleTimeoutMillis: 10_000`, `options: "-c statement_timeout=5000"`).
2. **`src/lib/registration/register.server.ts` — `withTransaction()`** —
   its own memoised `pg` Pool (`new Pool({ connectionString })`, no
   limits/timeouts) used for `BEGIN`/`COMMIT` transactions (assertion
   now enforced, see above). The Neon HTTP driver's
   `sql.transaction([...])` is **non-interactive** (one HTTP call
   with a query list) and cannot run the existing `BEGIN`-style callback
   transactions, so this pool cannot be swapped to `neon()` directly. The
   sound options are (a) `Pool` from `@neondatabase/serverless` (same
   `pg` API, WebSocket transport), or (b) keep `pg` with the hardened
   limits above. Either way it is a separate change for that file's owner.
   Note: `db.ts`'s HTTP switch does **not** break transactions — they
   never went through `getSql()`.

Also note: `process.env.DATABASE_URL` is read at module load. In Workers
with `nodejs_compat` this resolves from the Worker's vars/secrets — **verify
at staging** that the deployed Worker actually sees `DATABASE_URL`.
Since the G4 pass, a missing value in production no longer silently falls
back to PGLite: `resolveDbSource` throws at import/startup, so a
misconfigured production deploy fails closed (the health route returns a
500 from the import throw rather than a `degraded` report). The health
check's `dbSource: pglite` + production `degraded` flag still applies in
dev/test, where the PGLite path is legitimate.

## Tests

- `src/lib/db.test.ts` (new, 13 tests): pooled/direct/loopback URL
  validation, fail-closed assertion, no credentials in error messages,
  row normalisation, timeout constant, `dbSource === "neon"`.
- Run with a **synthetic** pooled URL (nothing here ever connects):
  `DATABASE_URL='postgresql://user:pass@ep-test-123-pooler.us-east-2.aws.neon.tech/uniconnect?sslmode=require'
  node --experimental-strip-types --test src/lib/db.test.ts` → **13/13 pass**.
- Health check still flags `dbSource: pglite` + production as `degraded`
  (`src/lib/health.test.ts` — existing test, re-run green; see
  `docs/SECURITY_FIXES_ROUND2.md` for the full verification list).

## Still needs live verification (NOT claimed)

- A real Neon pooled `DATABASE_URL` + staging deploy, then: health
  reports `dbSource: neon`, status `ok`; registration → status lookup →
  admin review round-trip against the live DB; a burst of concurrent
  requests shows no connection errors in Neon (connection count stays
  flat — the HTTP driver opens none).
- The two remaining `pg` pools (above) under the same burst.
- `statement_timeout` behaviour for a slow query (the 5 s abort is
  client-side; a server-side `statement_timeout` on the pooled endpoint
  is the complementary guard, set in the Neon dashboard or via the
  pool options above).
