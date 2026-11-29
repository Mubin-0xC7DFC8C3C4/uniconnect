# Tooling & dependency audit — Stream E, 2026-11-28

Scope: `~/workspace/uniconnect` only (repo `Mubin-0xC7DFC8C3C4/uniconnect`,
HEAD `1ae2b820`). No commit, push, deploy, or data deletion. No test was
weakened, deleted, or skipped. `src/`, `migrations/`, `wrangler.jsonc` were
not edited. Other streams were editing `src/` concurrently during this pass,
so typecheck/test counts below are snapshots of a moving tree; every
remaining failure is attributed to its owner.

## 1. npm audit

### 1.1 `npm audit` itself is blocked in this VM

`npm audit` (run twice) fails before reaching the registry:

```
npm error code ENOLOCK / audit endpoint returned an error
403 Forbidden - POST https://registry.npmjs.org/-/npm/v1/security/audits/quick
  - policy_denied, policy: 'zz_managed_internal_spaces_package_registries',
  rule: 'POST /-/npm/v1/security/audits/quick'
```

There was also no lockfile in the repo, which `npm audit` requires
(`ENOLOCK`). A lockfile was generated read-only with
`npm install --package-lock-only --ignore-scripts` (touched no
`node_modules`, no `package.json` change) and is kept as new file
`package-lock.json` — the repo previously had none. (It was deleted
mid-pass by unknown hands and regenerated from the unchanged installed
tree; see §6 item 6.)

### 1.2 Replacement audit: OSV (same advisory DB `npm audit` uses)

All 436 packages in the generated lockfile were queried against
`api.osv.dev/v1/querybatch` (script kept at `/tmp/osv-audit.mjs`,
results at `/tmp/osv-results.json`). Result before any fix:

| Advisory | CVSS 3.1 | Severity | Package | Fixed in |
|---|---|---|---|---|
| GHSA-965c-763c-88jm (CVE-2026-110862, CVE-2026-114607) — OAuth state usable as a Magic Link token | 9.1 | Critical | `better-auth@1.6.35` (direct prod dep) | 1.7.7 |
| GHSA-q84f-53jg-9ppm (CVE-2026-109346) — device-login approval hides client/permissions | 8.1 | High | `better-auth@1.6.35` | 1.7.0-rc.3 |
| GHSA-r4xp-prcw-77qf (CVE-2026-110864) — OAuth Proxy lets attacker sign in as another user | 7.4 | High | `better-auth@1.6.35` | 1.7.7 |
| GHSA-44jh-23m7-hpcf (CVE-2026-110861) — concurrent requests exceed PG rate limits | 3.7 | Low | `better-auth@1.6.35`, `@better-auth/drizzle-adapter@1.6.35`, `@better-auth/kysely-adapter@1.6.35` (transitive) | 1.7.7 / 1.7.0 |

Severity counts (distinct advisories): **1 Critical, 2 High, 1 Low, 0 Medium**.
No other package in the tree had any advisory.

### 1.3 Reachability in this app (all four: NOT reachable as configured)

Checked against `src/lib/auth/server.ts` (current working tree; Grok OAuth
was removed by another stream during this pass, see `docs/GROK_REMOVAL.md`):

- GHSA-965c needs the Magic Link plugin **and** a social/generic-OAuth
  provider. No `magicLink` plugin is configured. Not reachable.
- GHSA-r4xp needs the OAuth Proxy plugin. Not configured. Not reachable.
- GHSA-q84f needs the `deviceAuthorization()` plugin. Not configured.
  Not reachable.
- GHSA-44jh needs Better Auth rate limiting with **database** storage on
  PostgreSQL. No `rateLimit.storage: "database"` is set (default is
  in-memory); the app's own rate limiting lives in
  `src/lib/rate-limit.server.ts`. Not reachable.

So the pre-fix exposure was a latent auth-library risk (a future config
change could have activated any of the four), not a live exploit path.

### 1.4 Fix applied: `better-auth` 1.6.35 → 1.7.7 (minor bump, verified)

`package.json`: `"better-auth": "~1.6.30"` → `"^1.7.7"` (one line).
`package-lock.json`: 9 packages changed, all in the better-auth family
`1.6.35 → 1.7.7` (`better-auth`, `@better-auth/core`,
`@better-auth/drizzle-adapter`, `@better-auth/kysely-adapter`,
`@better-auth/memory-adapter`, `@better-auth/mongo-adapter`,
`@better-auth/prisma-adapter`, `@better-auth/telemetry`) plus the transitive
patch bump `@better-fetch/fetch 1.3.1 → 1.3.2`. Nothing else changed.

This is a **minor** bump, not patch-level: the pinned `~1.6.30` range
blocked every fix version, and all four advisories share the same fix
release, so there was no patch-level route. It was applied (rather than
left as a follow-up) because the full verification below stayed green and
no reachable path existed to regress. Re-audit after the upgrade:
**0 vulnerable packages, 0 advisories.**

Verification after the upgrade (same commands as §4):

- OSV re-audit: 0 findings.
- `npx tsc --noEmit` / `--ignoreDeprecations 5.0`: no better-auth errors
  (only the two unrelated concurrent-stream errors in §4).
- `src` test suite: 359/360 (only failure is the Neon driver test in §4,
  unrelated to auth).
- `npm run build:dev` (vite + Nitro): exit 0.

Follow-ups: none for the audit itself. Note the `~1.6.30` pin is gone; if
the owner wants to stay on the 1.6 line for any reason, that is a deliberate
decision to re-accept the four advisories above.

## 2. Typecheck — `ignoreDeprecations: "6.0"` (fixed)

`tsconfig.json:25` shipped `"ignoreDeprecations": "6.0"` from the initial
scaffold commit (`66de10b`). TypeScript 5.9.3 (installed, `^5.7.0` range)
accepts only `"5.0"`, so plain `npx tsc --noEmit` failed with a single
error TS5103. Nothing in the repo depends on the `"6.0"` value (only the
docs reference the `5.0` CLI override). Fixed by changing the value to
`"5.0"` — plain `tsc` and `tsc --ignoreDeprecations 5.0` now produce
byte-identical output (see §4). No deprecation warnings are triggered by
the codebase under `"5.0"`.

## 3. `scripts/**/*.test.mjs` — 16 pre-existing failures

Baseline at start of pass: 204 tests, 188 pass, 16 fail. After this pass:
**196 pass, 8 fail.** The 8 fixed and the 8 remaining are different
groups with different causes; no test was deleted, skipped, or weakened.

### 3.1 Fixed (8): grok-pwa OG injector tests — ambient-workspace leak

Root cause: the 8 tests called `injectGrokPwaHead` / `createHeadInjector`
without a `cwd`, so `normalizeHeadContext` snapshotted the **real repo**
(`src/lib/og/site.json` has `title: "UniConnect"`,
`description: "The student campus."`, and `public/og.jpg` exists).
`resolveOgTitle` prefers `site.title` over the document `<title>`, and
`applyCustomCardFromFs` stamps `card: "custom"` from the on-disk
`public/og.jpg` — so every assertion about document titles and the
`og.grok.me` placeholder card failed. The passing tests in the same file
already isolate with a temp `cwd`; the 8 failing ones did not.

Fix (all in `scripts/grok-pwa-plugin.test.mjs`, assertions unchanged —
only a hermetic temp `cwd` is passed, same pattern as the passing tests):

| Test | Lines (after edit) | Change |
|---|---|---|
| platform chrome overwrites share-card metas and always sets og:title | ~105 | `cwd: mkdtempSync(...)` |
| published grok.me slug is still a title fallback | ~252 | `cwd` added |
| emits og:image for a public host and prefers a custom card | ~312 | `cwd` on both calls |
| placeholder og:image appends site.color when it is 6-digit hex | ~333 | `cwd` on all three calls |
| document title entities are not double-escaped on og:title | ~356 | `cwd` added (call had no ctx) |
| injects into documents with no head element | ~372 | `cwd` added |
| streaming injector matches `</HEAD>` case-insensitively | ~379 | `cwd` on `createHeadInjector` |
| uses the app name in the injected title tag | ~439 | `cwd` added |

Production behaviour is unchanged: the Nitro middleware
(`server/middleware/grok-pwa.ts`) always passes an explicit baked site, so
the snapshot path only affects direct calls. Reordering
`resolveOgTitle` so the document title outranks `site.title` was
considered and rejected — that would change every deployed page's share
title and contradicts the baked-identity design; it is a product decision,
not a tooling fix.

### 3.2 Remaining (8): pre-existing, out of scope — documented, not fixed

**Group A — Grok-platform skill docs that were never in this repo (4).**
`scripts/brand-check.test.mjs:308,346,365` and
`scripts/write-atomic.test.mjs:167` read `.grok/skills/og/SKILL.md` and
`.grok/skills/og/references/*`. `.grok/` does not exist in the checkout
and was never tracked (`git log --all -- .grok/` is empty); those are
Grok-platform skill files that live outside the repo. The tests pin the
skill prose (marker path, staleness bound, `brand-check`/`write-atomic`
hand-over command lines) to the CLI parsers. Inventing that content to
satisfy the tests would be fabrication, and an empty `references/` dir
would only make the write-atomic test fail differently (it asserts
≥3 hand-overs). No genuine repo-side fix exists. Does not block
production: nothing in the deployed app reads `.grok/skills/`.

**Group B — "the template ships auth off" no longer applies (4).**
`scripts/with-app-env.test.mjs:62,76,116` and
`scripts/check-auth-invariant.test.mjs:93` expect the repo to ship
`.grok/app-env.json` containing `{"VITE_AUTH_ENABLED":"false"}`. That
file never existed in the repo (platform-injected in the template), and
this app deliberately runs with auth **on** (`src/lib/auth/server.ts`,
email/password enabled; the deployer sets `VITE_AUTH_ENABLED=true`).
Creating the file to satisfy the tests would turn auth **off** for
`npm run dev` / `build` / `preview` (all route through
`scripts/with-app-env.mjs`) — a regression of the app's core behaviour.
The tests assert a pristine-template default this repo has intentionally
outgrown. Does not block production: the deployed build uses the
provider's env, not this file (see `scripts/with-app-env.mjs` header).

If the owner wants these 8 green, the decision is theirs: either restore
the template fixtures (Group B would need an explicit auth-off-then-on
story) or retire the template-guard tests — neither is a unilateral
tooling call.

## 4. ESLint — config added, runs, findings reported

There was no `eslint.config.*`; ESLint 9.39.5 exited 2. Added
`eslint.config.mjs` (flat config): `@eslint/js` + `typescript-eslint`
recommended, `react-hooks` recommended-latest, `react-refresh`
(warn-only for route modules), node globals for `scripts/` + `server/`,
browser globals for `src/`, `eslint-config-prettier` last. Formatting is
deliberately **not** enforced by ESLint (`npm run format` owns prettier);
type-aware typescript-eslint rules are off (they need a clean typecheck).

Result of `npx eslint .` (latest run): **110 problems (67 errors,
43 warnings)**. Breakdown: 66 × `@typescript-eslint/no-unused-vars`
(errors, mostly unused imports in `src/`, including pre-existing
demo/admin components and other streams' in-flight files),
40 × `no-console` (warnings, all in `src/` — the config warns rather than
errors there), 3 × `react-refresh/only-export-components` (warnings),
1 × `no-empty` (error, in `src/`). **Zero findings in `scripts/` or
config files after the fix below.**

Fixed (my owned file): `scripts/browser-smoke.mjs:121` referenced
`document` inside a `page.evaluate()` callback — that code runs in the
browser under Playwright, not Node. Added a `/* global document */`
comment at the top of the file explaining the scope. No rule was disabled
wholesale and no `src/` finding was touched (`src/` is outside this
stream's ownership and is being edited concurrently); the `src/` unused
imports are straightforward deletions for the owning streams, listed in
`/tmp/eslint2.log`.

## 5. Final verification picture (2026-11-28, this pass)

| Command | Result |
|---|---|
| `npx tsc --noEmit` (plain) | exit 2 — **2 errors**, both in new untracked `src/` files from concurrent streams (below); TS5103 gone |
| `./node_modules/.bin/tsc --noEmit --ignoreDeprecations 5.0` | exit 2 — byte-identical output to plain `tsc` |
| `node scripts/validate-migrations.mjs` | exit 1 — 1 check failed (migration copy drift, below); all DB checks pass |
| `node --experimental-strip-types --test 'src/**/*.test.ts'` | 360 tests, **359 pass, 1 fail** (Neon driver test, below) |
| `node --test 'scripts/**/*.test.mjs'` (part 1 of `npm test`) | 204 tests, **196 pass, 8 fail** (the documented Group A+B) |
| `npm test` | exit 1 — part 1 fails, so the `&&` short-circuits and **part 2 (src tests) never runs** |
| `npm run build:dev` | **exit 0** (vite + Nitro build; only pre-existing rolldown/wrangler warnings) |
| OSV re-audit (post-fix) | **0 vulnerabilities** |

## 6. Left unresolved — not mine to fix (concurrent streams' in-flight work)

1. `src/lib/registration/verification-runner.server.ts:179` — TS2352
   (`Error` → `{ code: unknown }` cast). New untracked file from another
   stream.
2. `src/routes/api/auth/$.ts:74` — TS2345 (`"/api/auth/$"` not assignable
   to `keyof FileRoutesByPath`). New untracked file from another stream.
   (An earlier `authConfigured` TS2305 from the Grok-removal stream was
   fixed by that stream during this pass.)
3. `src/lib/db.test.ts:147` — "uses the Neon path when DATABASE_URL is
   set": expected `'neon'`, got `'pglite'`; log also shows
   `[db] PGLite bootstrap failed: TypeError: (intermediate value).glob is
   not a function` at `src/lib/db.ts:280`. Neon-pooling work in flight in
   another stream; unrelated to the better-auth upgrade.
4. `node scripts/validate-migrations.mjs` — check
   "migrations/auth/0001_auth.sql is byte-identical to
   migrations/0001_auth.sql" fails: the copies differ by one comment word
   (`migrations/auth/0001_auth.sql:9` says "Vercel build",
   `migrations/0001_auth.sql:9` says "Workers build"). A stream renamed
   the deployment target in the copy only. Fix is a one-word sync in
   `migrations/` — outside this stream's ownership, and the direction
   (Workers is the current target) needs owner/stream confirmation.
5. ESLint `src/` findings (§4): 110 problems (67 errors, 43 warnings) —
   66 unused imports/vars, 40 `no-console` warnings, 3 react-refresh
   warnings, 1 `no-empty` — for the owning streams; no rule was weakened
   to hide them.
6. `package-lock.json` was deleted mid-pass by unknown hands: it existed
   at 05:53 UTC (another agent's `npm audit --omit dev` run at 05:53:09
   got past lockfile loading to the 403) and was gone by ~05:57, with no
   matching `.gitignore` change and no npm command in this stream that
   deletes it. It was regenerated from the unchanged installed tree
   (`npm install --package-lock-only --ignore-scripts`, better-auth
   still 1.7.7) and re-audited to 0 vulnerabilities. If it disappears
   again, the parent should ask which stream is removing it and why.

## 7. Files changed by this stream

- `package.json` — `better-auth ~1.6.30` → `^1.7.7` (1 line; audit fix).
- `package-lock.json` — **new file** (generated for the audit; 9 package
  version changes from the upgrade, §1.4).
- `tsconfig.json` — `ignoreDeprecations "6.0"` → `"5.0"` (§2).
- `scripts/grok-pwa-plugin.test.mjs` — hermetic temp `cwd` in 8 tests (§3.1).
- `scripts/browser-smoke.mjs` — `/* global document */` comment (§4).
- `eslint.config.mjs` — new (§4).
- `docs/TOOLING_AUDIT.md` — this file.

## 8. Coordinator addendum (2026-11-28, integration)

- `db.test.ts` failure fixed: the "uses the Neon path when DATABASE_URL
  is set" test asserted the module-level `dbSource` const, which is
  snapshotted from `process.env` at import time and can never pass in a
  run without `DATABASE_URL` set. The selection logic is now the pure
  exported `resolveDbSource()` (`src/lib/db.ts`), tested directly;
  `db.test.ts` is 13/13 with no env var set. `db.ts` also no longer
  rethrows PGLite bootstrap failures from its eager-start block (log
  only; `getSql()` still surfaces real errors on demand).
- `import.meta.glob` guard, corrected twice: the first coordinator guard
  read the glob into a variable, which Vite's module runner rejects at
  dev startup ("statically replaced during file transformation") — the
  dev server failed to start, caught by the coordinator's own live
  dev-server check. The guard is now a try/catch around the direct
  `import.meta.glob(...)` call (the only form Vite accepts); dev server
  starts, `/api/health` answers live (see §9).
- `src/routes/api/health.test.ts` moved to `src/lib/health-route.test.ts`
  (TanStack Start warned it "does not export a Route" for a test file
  sitting in `routes/`; imports re-pointed, tests pass).
- `grok-removal.test.ts` added to the `npm test` part-2 list
  (`package.json`); part 2 is 72/72 pass.
- ESLint: `_`-prefixed bindings are now ignored by
  `@typescript-eslint/no-unused-vars` (`varsIgnorePattern` /
  `argsIgnorePattern: "^_"` in `eslint.config.mjs`) — the codebase's
  marker for intentionally-unused (omit-via-destructure in
  `registration-api.ts`, unused interface params in
  `storage.server.ts`). Genuine unused imports were deleted instead
  (`results-page.tsx` `Link`; `review.server.ts` duplicate
  `ReviewDecision` import). Remaining: **91 problems (48 errors,
  43 warnings)** — all 48 errors are unused imports in pre-existing
  scaffold UI files (`src/components/admin/*`, `src/lib/shell/nav.ts`)
  untouched by this mission; recorded as a follow-up, not fixed by
  churning 12 UI files at integration time. Reproduce with
  `npx eslint .`.
- Final numbers (coordinator re-run, 2026-11-28 ~06:20 UTC): plain
  `npx tsc --noEmit` exit 0; `tsc --ignoreDeprecations 5.0` exit 0;
  `node scripts/validate-migrations.mjs` all checks passed; full `src`
  suite **375/375 pass**; `scripts/` suite 196/204 (8 remaining are the
  documented Group A+B template-guard failures, §3.2); `npm test`
  still exits 1 because part 1 fails and `&&` short-circuits part 2;
  `vite build` exit 0. `package-lock.json` is present (no further
  deletion observed after Stream E regenerated it).

## 9. Live dev-server check (coordinator, 2026-11-28)

`vite dev` on 127.0.0.1:8901 (with `node_modules/.bin` on `PATH` —
the `with-app-env` wrapper fails with `spawn vite ENOENT` without it,
a pre-existing quirk): `GET /api/health` → HTTP 503,
`status: "degraded"` (correct: dev env, nothing configured),
database `verified: true` via live `select 1`, all other checks
`verified: false`, no secrets in the body. `POST
/api/auth/sign-in/email` with wrong credentials → HTTP 403 (not 404):
the new auth-route mount is live — the request reached the handler
and was refused (auth is off in dev). Server stopped afterwards;
build artefacts removed.
