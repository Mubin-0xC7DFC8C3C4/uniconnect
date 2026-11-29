# Environment detection — how "production" is decided (G4 + G5)

One shared predicate decides production for the whole server:
`isProductionEnvironment` in `src/lib/health.server.ts`. G4 (`src/lib/db.ts`)
and G5 (`src/lib/storage.server.ts`, `src/lib/email.server.ts`, `src/lib/health.server.ts`)
all call it — never a second, divergent `NODE_ENV` check.

## The predicate

Production is true when **either**:

1. `NODE_ENV=production` is set explicitly, **or**
2. `NODE_ENV` is **unset** and the code is running from a production build
   (`import.meta.env.PROD`, baked in by Vite at build time — the same
   guarded read `src/lib/demo-data.ts` already uses).

An **explicit** non-production `NODE_ENV` (e.g. `development`) is honoured
even in a production build: it is an operator's deliberate opt-out, not a
missing configuration. Local `vite preview` of a production build therefore
fail-closes unless the operator sets `NODE_ENV=development` (or a real
`DATABASE_URL` + real drivers) explicitly.

| `NODE_ENV` | Build | Result |
| --- | --- | --- |
| `production` | any | production |
| `development` / other explicit value | any | not production |
| unset | production bundle (`vite build`) | **production** (fail-closed backstop) |
| unset | `vite dev` / plain `node --test` | not production |

## G5 decision: wrangler `[vars]` AND the fail-closed backstop

**Primary mechanism (option 1): `NODE_ENV=production` as a plain var in
`wrangler.jsonc` `[vars]`.** This is the documented, correct mechanism for
this stack:

- Cloudflare docs ("Environment variables", read 2026-11-28): vars defined
  in `[vars]` are Worker bindings, and *"when you enable `nodejs_compat`
  and the `nodejs_compat_populate_process_env` compatibility flag (enabled
  by default for compatibility dates on or after 2025-04-01), environment
  variables are available via the global `process.env`"* — populated
  lazily on first access, text values exposed directly.
- This repo satisfies that: `compatibility_date` is `2026-11-15` and
  `compatibility_flags` includes `nodejs_compat`. The
  `nodejs_compat_populate_process_env` flag is **also set explicitly** in
  `wrangler.jsonc`, so the behaviour the whole server depends on
  (`process.env` reads of `DATABASE_URL`, `BETTER_AUTH_SECRET`,
  `GEMINI_API_KEY`, `R2_*`, `EMAIL_*`) never silently depends on the
  date-based default. This closes the "RISKY, UNVERIFIED" note in
  `docs/WORKERS_COMPATIBILITY.md` §6 as far as the flag is concerned —
  live staging proof is still outstanding (see below).
- `NODE_ENV` is a plain, non-secret var: it belongs in `[vars]`, never in
  secrets. No other place in the repo sets it (no `[vars]` before this
  change, no `.env`/`.dev.vars` files, no dashboard config in the repo).
- Nitro does not need to map anything: server code reads `process.env`
  directly (Nitro's own runtime config does the same), and the
  `cloudflare_module` preset preserves the Worker bindings.

**Backstop (option 2 behaviour, kept as defence in depth):** rule 2 above.
If the `[vars]` entry is ever dropped, renamed, or a deploy path bypasses
`wrangler.jsonc`, a production build with an unset `NODE_ENV` still
fail-closes instead of silently behaving as development. The two options
were not either/or in the end: the var is the explicit, auditable
mechanism; the backstop exists so a missing var can never re-open a
dev-only path.

## What the predicate gates

- **Database (G4):** `resolveDbSource` in `src/lib/db.ts` throws when
  `DATABASE_URL` is blank in production — the module cannot even load, so
  no DB-backed request is served on the throwaway in-memory PGLite DB.
  Local dev / tests (unset `DATABASE_URL`, not a production build) still
  get PGLite.
- **Storage:** `getStorage` refuses `STORAGE_DRIVER=local` in production.
- **Email:** `getEmail` refuses `EMAIL_PROVIDER=log` in production.
- **Health:** `checkHealth` reports `environment: "production"` and flags
  local storage / log-only email as `error` and PGLite + production as
  `degraded` — including when `NODE_ENV` is unset in a production build
  (the `prodBuild` signal is read at call time; no route change needed).

## Health caveat: the live endpoint fail-closes too

The pure `checkHealth` function still reports `degraded` for
`dbSource: "pglite"` + production (tested). But the **live**
`GET /api/health` route dynamically imports `@/lib/db` before probing,
and in a production build without `DATABASE_URL` that import throws —
so the endpoint itself returns a 500 instead of a `degraded` report.
That is fail-closed by design (a deploy with no database is broken and
loud), not a reporting gap: the `degraded` report is the signal for a
running app whose config is incomplete, while a missing `DATABASE_URL`
prevents the app from running at all.

## Verify after deploy (staging must prove this — NOT yet verified)

No deploy has happened, so none of this is live-proven. On staging:

1. `GET /api/health` returns `environment: "production"` and `status`
   `"ok"` (or `"degraded"` with a named missing service) — never
   `"development"`, and never a 500 from the `db.ts` import.
2. With `DATABASE_URL` deliberately unset on a staging deploy, the Worker
   fails to serve DB-backed routes with the `DATABASE_URL is not set`
   error (fail-closed proof) — then restore the variable.
3. Confirm `process.env` population end to end: the health report above
   proves `NODE_ENV` arrived; `DATABASE_URL` resolving proves the
   secrets path (the `nodejs_compat_populate_process_env` default +
   explicit flag).
