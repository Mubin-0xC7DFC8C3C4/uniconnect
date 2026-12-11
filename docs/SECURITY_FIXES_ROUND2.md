# Security fixes — Round 2 (Stream D, 2026-11-28)

Fixes login rate limiting (S-02), Neon pooling, and the remaining
`docs/SECURITY.md` items listed below. Nothing here weakens scrypt or
Better Auth password hashing; no commit, push, deploy, billing change,
or data deletion was performed. `docs/SECURITY.md` itself was **not**
edited (outside Stream D ownership) — the status changes below need the
coordinator to carry them into that file.

## 1. Login rate limiting — S-02 FIXED (application-level)

**The problem, restated with new evidence.** Better Auth 1.6.30 core has
no rate-limit option and no in-app hook for its own routes — and, on
inspection, this codebase had **no app-controlled sign-in entrypoint at
all**: the client (`authClient.signIn.email`, `src/pages/login-page.tsx`)
posts to same-origin `/api/auth/sign-in/email`, but no route file ever
mounted `auth.handler` (no `src/routes/api/auth/*` file, nothing in git
history, no entry in `src/routeTree.gen.ts`). So there was nowhere to put
a pre-check without first creating the mount.

**Mechanism implemented** — `src/routes/api/auth/$.ts` (new): the TanStack
Start file route that mounts `auth.handler`, with a pre-check for
`POST /api/auth/sign-in/email` only:

1. The request body is read from `request.clone().json()` (the original
   body stays intact for Better Auth) and the email extracted.
2. `checkLoginRateLimit(ip, email)` (`src/lib/rate-limit.server.ts:122`)
   checks the per-IP bucket (from `cf-connecting-ip` → `x-real-ip` →
   `x-forwarded-for`, via the existing `parseClientIp`) and the
   per-email bucket (lowercased/trimmed) **before** delegating.
3. Over the limit → `429` with JSON `{ error, code: "RATE_LIMITED" }`
   and a `Retry-After` header; the attempt never reaches Better Auth's
   scrypt verification. Under the limit → `auth.handler(request)`
   untouched. Every other Better Auth endpoint (sign-out, get-session,
   OAuth callbacks, sign-up) delegates untouched — the pre-check only
   matches `isSignInEmailPath()` (`rate-limit.server.ts:141`).
4. Server-only modules are dynamically imported inside the handlers, so
   `pg` and the preview secret never enter the client bundle (the same
   rule the server-function modules follow).

**Limits** (`src/lib/rate-limit.server.ts:104-113`) — per 15-minute window,
counting *all* sign-in attempts (success is unknowable before delegating):

| Bucket | Limit | Bounds |
| --- | --- | --- |
| per IP | 10 / 15 min | password spraying across many accounts from one source |
| per email | 5 / 15 min | guessing against one account from many sources |

A legitimate user mistyping a few times stays under both; a lockout
lasts at most 15 minutes. Same in-process, single-instance caveat as the
other limiters in that file (counters reset on restart, not shared
across isolates) — which is why the Cloudflare rule below is the real
backstop.

**Tests** — `src/lib/rate-limit.test.ts` (+8 tests, 16/16 pass):
repeated failed logins against one email from rotating IPs → 429 on the
6th; spraying many emails from one IP → 429 on the 11th; case/whitespace-
insensitive email bucket; missing IP still enforces the email bucket;
window expiry re-allows; legitimate sign-in under the limits passes;
path matcher only fires for `/api/auth/sign-in/email`.

**Still needs live verification (NOT claimed):** a staging deploy with a
real DB, then hammering `/api/auth/sign-in/email` from one IP (6th
attempt 429 `RATE_LIMITED`) and confirming a legitimate login still
succeeds. Note the mount itself is new: it also wires the previously
unmounted `/api/auth/*` surface (get-session, sign-out, OAuth callbacks)
that the client already assumed existed — verify those flows on staging
too (the delegation is a straight pass-through to `auth.handler`).

### Cloudflare rule to enable at deploy time (WAF / Rate Limiting)

Create in the Cloudflare dashboard → **Security → WAF → Rate limiting
rules** (on the Free plan this is the one included rate-limiting rule;
on Paid, same shape):

- **Rule name:** `uniconnect-login-rate-limit`
- **If incoming requests match:** Custom expression
  `(http.request.uri.path eq "/api/auth/sign-in/email" and http.request.method eq "POST")`
- **Characteristics:** IP (per-visitor IP; Cloudflare's own IP, not the
  spoofable `X-Forwarded-For`)
- **Period / requests:** 10 requests per 1 minute
- **Mitigation action:** Block for 10 minutes (or Managed Challenge if
  the owner prefers a challenge over a hard block)
- **Place after / alongside:** the app-level limiter above — the two are
  independent layers; either one alone stops a naive brute-force run.

Alternative if Rate Limiting rules are unavailable on the plan: a WAF
**custom rule** with the same expression and action Block, plus the
app-level limiter as the only rate-based layer. Either way, do not rely
on the in-process limiter alone in production.

### Cloudflare rule to enable at deploy time — registration (server functions)

Registration has **no REST route**: `submitRegistration` is a TanStack
Start server function, so every registration POST (and every other
server-function POST — resubmit, document recovery, admin writes) goes
to the framework's server-function endpoint. Verified against the
installed framework (not assumed): the default server-function base is
`/_serverFn` (`base: z.string().optional().default("/_serverFn")` in
`node_modules/@tanstack/start-plugin-core/dist/esm/schema.js`), and this
repo configures no custom `serverFns.base` (no `src/start.*` /
`app.config.*` sets one). The per-function id after the prefix is
build-derived, so a narrower per-function rule would be fragile across
builds — the prefix rule below is the deploy-time backstop, and the
app-level limits stay the primary per-endpoint control.

Create in the Cloudflare dashboard → **Security → WAF → Rate limiting
rules** (a second rule alongside the login one above):

- **Rule name:** `uniconnect-registration-rate-limit`
- **If incoming requests match:** Custom expression
  `(http.request.uri.path starts_with "/_serverFn/" and http.request.method eq "POST")`
- **Characteristics:** IP (per-visitor IP; Cloudflare's own IP, not the
  spoofable `X-Forwarded-For`)
- **Period / requests:** 10 requests per 1 minute
- **Mitigation action:** Block for 10 minutes (or Managed Challenge if
  the owner prefers a challenge over a hard block)
- **Place after / alongside:** the app-level limiters — the two are
  independent layers; either one alone stops a naive flood.

Scope notes (read before enabling):

- The rule covers **all** server-function POSTs, not registration alone:
  legitimate interactive use is a handful of POSTs per minute per IP
  (one registration is a single POST; status polling and queue reads
  are GETs and are unaffected), so 10/min stays far above real use
  while bounding floods. Admin writes (decide, suspend) share the
  prefix and are likewise far below the limit in normal use.
- The per-email registration cap (3/hr, `REGISTRATION_EMAIL_LIMIT`)
  cannot be expressed in Cloudflare: rate-limiting rules cannot inspect
  a multipart body, so the app-level limiter remains the only
  per-email control — the Cloudflare rule is the per-IP backstop
  against the per-isolate bypass (SEC-32), not a replacement.
- **Still needs live verification (NOT claimed):** no Cloudflare
  account is connected in this environment. At deploy time, confirm
  the built app still serves server functions under `/_serverFn/`
  (re-check the framework default after any TanStack Start upgrade or
  `serverFns.base` change), then hammer the registration endpoint
  from one IP and confirm the 11th POST in a minute is blocked while
  a legitimate registration from another IP succeeds.

## 2. Neon pooling — IMPLEMENTED (Workers-compatible)

Full write-up: **`docs/NEON_POOLING.md`**. Summary:

- **Choice:** `@neondatabase/serverless` HTTP driver (`neon()`, v1.2.2,
  installed cleanly 2026-11-28) for the `getSql()` Neon path in
  `src/lib/db.ts`. Justification: stateless HTTPS per query, **zero
  connections held** — the old `pg` Pool opened up to 10 sockets per
  Workers isolate with no limits and no timeouts. Hyperdrive was
  rejected for now (a second moving part for connection semantics the
  app's short indexed queries do not need); it remains the fallback if
  a future feature needs session state.
- **Limits/timeouts:** per-query 5 s abort (`NEON_QUERY_TIMEOUT_MS`,
  `src/lib/db.ts:31`) via a fresh `AbortSignal.timeout` per call;
  **pooled-endpoint requirement enforced fail-closed**
  (`assertPooledNeonEndpoint`, `src/lib/db.ts:96` — host must contain
  `-pooler.`, loopback exempt); row parity restored by
  `normalizeNeonRow` (`src/lib/db.ts:125` — ISO timestamps back to
  `Date`, `bigint` → `Number`).
- **PGLite path untouched** for local dev/tests; health check still
  flags `dbSource: pglite` + production as `degraded` (existing test
  re-run green).
- **Tests:** `src/lib/db.test.ts` (new, 13/13 pass, synthetic URL only).
- **Still needs live verification:** real pooled `DATABASE_URL` +
  staging deploy; health `dbSource: neon`; registration → review
  round-trip; connection count flat under burst. **Not claimed.**
- **Not changed (follow-ups):** the two remaining `pg` pools —
  `src/lib/auth/server.ts` (READ ONLY; Better Auth pool) and
  `withTransaction()` in `src/lib/registration/register.server.ts`
  (pg Pool; the Neon HTTP `transaction()` is non-interactive so it
  cannot be swapped directly) — exact changes documented in
  `docs/NEON_POOLING.md` for their owners.

## 3. Security / config items

| Item | Status | Evidence |
| --- | --- | --- |
| **S-09** demo password | **FIXED** | `src/data/demo.ts:28` — `DEMO_PASSWORD` export deleted. Grep confirms no importer anywhere (only `demo.ts` itself + the `docs/SECURITY.md` row, which this stream may not edit). Header comment updated to record the deletion. `DEMO_EMAIL` kept (seed profile contact value only, not a credential). |
| **S-12** no max password length | **FIXED** (at every app-owned entrypoint) | `src/lib/registration/registration-inputs.ts:42` — `MAX_PASSWORD_LENGTH = 128` (min 8 stays); `assertPasswordLength()` (`:49`) enforced in `parseRegistrationFormData` (`:94-95`, registration validator — runs client AND server) and `normalizeVerifyResetInput` (`:234`, reset validator). Tests in `registration-inputs.test.ts` (+5). Residual: `register.server.ts` `step2Schema` and `password-reset.server.ts` `verifyAndReset` still enforce min-8 only — the cap holds end-to-end because the function-layer validators run on the server before either handler; mirroring the cap into those schemas is a defence-in-depth follow-up for the owning stream. |
| **S-10** no security headers / CSP | **FIXED** (in-app layer) | New `server/middleware/security-headers.ts` — auto-registered Nitro middleware (same mechanism as `grok-pwa.ts`, built output only). Sets on every response: HSTS, `nosniff`, `Referrer-Policy`, `Permissions-Policy`, and a CSP (`default-src 'self'`, `frame-ancestors 'self' https://*.grok-sandbox.com`, `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`). `'unsafe-inline'` is retained for script/style because the theme boot script is inline (`src/routes/__root.tsx:41`, `THEME_BOOT_SCRIPT`) — a nonce-based CSP is the documented follow-up for the `__root.tsx` owner. Deliberately NOT set: `X-Frame-Options` (CSP supersedes it; `SAMEORIGIN` would break the preview iframe) and CORP/COOP (would break preview framing / the OAuth popup). `wrangler.jsonc` has no headers mechanism for Workers (that is a Pages `_headers` feature), so the middleware + Cloudflare Transform Rules are the two layers; nothing valid could be added to `wrangler.jsonc`. Build verified (see §6). |
| **S-14** `getConnectorReadiness` POST, no CSRF | **FIXED** | `src/lib/app-data/readiness.ts:14-15` — `assertSameSiteRequest()` now runs first in the handler (same proven mechanism as `authMiddleware` / S-06). Returns only a boolean, so nothing sensitive was ever exposed. Test: wiring pin in `src/lib/security.test.ts` (handler needs a Start request context, so no `node --test` can invoke it — same reason no handler-level CSRF test exists for S-06); live-browser pass is a staging check. |
| **S-16** OTP attempt-count TOCTOU | **FIXED** | `src/lib/otp.server.ts:92` — new `incrementOtpAttemptAtomic()`: `UPDATE otp_codes SET attempts = attempts + 1 WHERE id = $1 AND attempts < max_attempts RETURNING attempts` (`:98-99`). `src/lib/auth/password-reset.server.ts:359` uses it in the mismatch branch: 0 rows → the code was exhausted concurrently → consume + 403 `OTP_ATTEMPTS_EXCEEDED`, never a 6th guess. Consume updates also gained `AND consumed_at IS NULL` (idempotent). Tests: `otp.server.test.ts` (+2, helper contract) and `password-reset.test.ts` (+2, atomic-SQL assertion + concurrent-exhaustion simulation); the fake DB now models `RETURNING` semantics. |
| **S-17** status-token consume not atomic | **RESOLVED WITH EVIDENCE — no code change** | The consume already has a conditional guard: `src/lib/registration/verification-status.server.ts:273-277` — `UPDATE verification_status_tokens SET consumed_at = now() WHERE token_hash = $1 AND consumed_at IS NULL`. Only the first concurrent UPDATE affects the row. The residual race is real but bounded: the read and the consume are two statements, so two concurrent polls on a terminal decision can both fetch the status before either consume lands and both be served. Impact: the terminal decision is delivered **twice to the same applicant's browser** — the token is single-application and the leaked value is only that application's own status; no cross-applicant leak is possible, and after the first consume all later polls 404. A fully atomic consume would need `SELECT … FOR UPDATE` inside a transaction in `verification-status.server.ts`, which is outside this stream's owned files (the token-consume code lives in `registration/`, not `verification/`), so this is recorded here for the owning stream rather than edited. |
| **S-15** moderator NULL university | **RESOLVED WITH EVIDENCE — no code change** | Verified: `migrations/0002_registration.sql:144-147` enforces `check ((role = 'platform_admin' and university is null) or (role = 'university_moderator' and university is not null))` on `admin_roles` (table defined `:138`). A moderator row with a NULL university cannot exist via the app's DB. The proposed fail-closed hardening in `requireAdmin` (reject a moderator row with null university) remains a defence-in-depth follow-up for the admin stream — not exploitable as-is. **SUPERSEDED 2026-12-10 — the `university_moderator` role was removed entirely (migration 0034): the scope branches and the role value are gone, so the S-15 scenario can no longer occur.** |
| **S-11** session lifetime not pinned | **DEFERRED — needs `server.ts` owner** | Pinning `session.expiresIn` / `updateAge` requires editing `src/lib/auth/server.ts`, which is READ ONLY for this stream (frozen pre-wired config). No value is proposed silently: the owner should rule on the session lifetime (current: Better Auth default, 7 days per S-02's note) before any stream pins it. |
| **S-13** resubmit route 404 | **RESOLVED WITH EVIDENCE** | The dead `POST /api/registration/resubmit` is gone from the flow: `src/pages/register-page.tsx:154-177` now posts multipart to the `submitResubmission` server function, and `src/lib/registration-api.ts:406` wraps it. No `/api/registration` reference remains in the register page. (Live resubmission still needs staging proof like everything else.) |
| **S-18** dependency vulnerabilities | **NOT VERIFIED — environment-blocked** | `npm audit` cannot run in this sandbox: the registry proxy forbids the audit endpoint (`403 Forbidden - POST …/npm/v1/security/audits/quick … policy_denied`), even though `npm ping` / `npm install` work. Run `npm audit` (or a CVE scan) from a networked environment before go-live. `package.json` versions are unchanged by this stream except the added `@neondatabase/serverless@^1.2.2`. |
| **S-08** preview OAuth client secret | **DEFERRED — owner decision pending** | Unchanged by this stream. Removing the baked-in fallback breaks live-preview sign-in and needs broker-side rotation (see `docs/SECURITY.md` S-08). |

## 4. Migration header fixes (comment-only)

- `migrations/0001_auth.sql:9` — "apply to Neon during the Vercel
  build" → "apply to Neon during the Workers build". No statement touched.
  The identical one-line fix was mirrored into
  `migrations/auth/0001_auth.sql:9`: the validator requires the dormant
  source copy to stay byte-identical to the live copy, and the first run
  after the one-sided edit failed exactly that check (see §7).
- `migrations/0004_verification_status_tokens.sql:1` — "(0003, Stream A)"
  → "(0004, Stream A)". No statement touched.
- Validation: `node scripts/validate-migrations.mjs` → **all checks
  passed** (see §7).

## 5. Recovery wrappers (follow-up from last round)

Six wrappers added to `src/lib/registration-api.ts` (the verification
page previously imported the server functions directly from
`@/lib/registration/document-recovery.functions` — that file is not
edited, and the page is not edited here; the wrappers are ready for the
page to adopt):

- `getRecoveryStateByToken(statusToken)` / `getMyRecoveryState()` →
  `RecoveryStateResult`
- `recoverDocumentsByToken(form)` / `recoverMyDocuments(form)` →
  `RecoverDocumentsResult`
- `retryVerificationByToken(statusToken)` / `retryMyVerification()` →
  `RetryVerificationResult`

Same thin-client shape as every other call in that file: `{ ok: true,
…payload }` returns unwrapped, `{ ok: false, … }` becomes `ApiError`,
transport failures become `ApiError(0, "NETWORK_ERROR")`.

## 6. Retention — 90 days after the final verification decision (PROPOSED)

Recorded in `docs/BACKUP_RECOVERY.md` §6 (new "Retention policy — ID
images" subsection, owner decision still pending):

> **ID card images (`id_documents` rows + R2 bytes) are kept for 90 days
> after the FINAL verification decision, then purged.** The clock starts
> at the request's `decided_at` for a terminal status (`approved`,
> `rejected`, `auto_verified`). `verification_failed` and still-open
> requests are **never** purged. The purge is manual-only: it runs only
> when an operator explicitly calls `purgeExpiredIdImages`
> (`src/lib/storage.server.ts`) after the owner approves the window.
> What survives: the decision, decision reason, admin review rows, and
> audit rows — the decision trail is never deleted with the images.

**Manual-only confirmation (grep evidence, 2026-11-28):**

```text
$ grep -rn "purgeExpiredIdImages" --exclude-dir=node_modules .
scripts/backup-restore-runbook.mjs:78   (doc reference)
src/lib/storage.server.test.ts:15,265,285,318   (tests only)
src/lib/storage.server.ts:468,482,560   (doc comment + definition)
docs/FREE_TIER_AND_DEPLOYMENT.md:226   (doc reference)
docs/BACKUP_RECOVERY.md:237,241,262   (doc reference)
```

No caller outside the tests; no cron, no scheduled job, no `waitUntil`
drain, no import-time trigger, and no `triggers` in `wrangler.jsonc`
wires it up. **No purge has ever run. No deletion was executed by this
stream, and no automatic deletion was implemented.**

## 7. Verification (commands + results — all re-run after every edit)

```text
$ node --experimental-strip-types --test src/lib/rate-limit.test.ts \
    src/lib/otp.server.test.ts src/lib/auth/password-reset.test.ts \
    src/lib/registration/registration-inputs.test.ts \
    src/lib/security.test.ts src/lib/health.test.ts \
    src/lib/demo-data.test.ts src/lib/app-data/app-data.test.ts \
    src/lib/app-data/readiness-schedule.test.ts
  tests 104, pass 104, fail 0

$ DATABASE_URL='postgresql://user:pass@ep-test-123-pooler.us-east-2.aws.neon.tech/uniconnect?sslmode=require' \
  node --experimental-strip-types --test src/lib/db.test.ts
  tests 13, pass 13, fail 0

$ ./node_modules/.bin/tsc --noEmit --ignoreDeprecations 5.0
  exit 2, 1 error — all in src/lib/registration/verification-runner.server.ts:179,
  a file owned by another stream (pre-existing, untouched by this stream).
  Zero errors in any Stream D file, including the new src/routes/api/auth/$.ts.

$ node scripts/validate-migrations.mjs
  all checks passed (exit 0). Note: the first run FAILED one check —
  "migrations/auth/0001_auth.sql is byte-identical to migrations/0001_auth.sql" —
  because the 0001 header fix initially landed in only the live copy; the
  identical one-line comment fix was mirrored into migrations/auth/0001_auth.sql
  (same comment-only change, byte-identity restored) and the re-run passed.

$ node scripts/with-app-env.mjs vite build   (PATH incl. node_modules/.bin)
  exit 0, built in ~2 s; regenerated src/routeTree.gen.ts (now includes
  /api/auth/$ and the other stream's /api/health). The built server bundle
  contains the login limiter chunk (rate-limit.server-*.mjs), the auth
  route, and the CSP middleware (content-security-policy in index.mjs).
  Build artefacts (.output/, .wrangler/, package-lock.json) were removed
  afterwards — the tree holds only the intended source changes.
```

Health check still flags `dbSource: pglite` + production as `degraded`
(existing test in `src/lib/health.test.ts`, included in the 104 above).

## 8. Files changed

- `src/lib/rate-limit.server.ts` — login presets, `checkLoginRateLimit`,
  `isSignInEmailPath`, `extractLoginEmail` (S-02)
- `src/routes/api/auth/$.ts` — **new** Better Auth mount + login pre-check (S-02)
- `src/lib/rate-limit.test.ts` — +8 login-limiter tests
- `src/lib/db.ts` — Neon HTTP driver, pooled-endpoint assertion, 5 s
  per-query timeout, row normalisation (Neon pooling)
- `src/lib/db.test.ts` — **new**, 13 tests
- `package.json` — added `@neondatabase/serverless@^1.2.2` only (the
  `better-auth ^1.7.7` / `db:validate` lines are pre-existing
  working-copy changes from another stream)
- `src/data/demo.ts` — `DEMO_PASSWORD` deleted (S-09)
- `src/lib/registration/registration-inputs.ts` — 128-char password cap
  (S-12); `src/lib/registration/registration-inputs.test.ts` — +5 tests
- `src/lib/otp.server.ts` — `incrementOtpAttemptAtomic` (S-16);
  `src/lib/otp.server.test.ts` — +2 tests
- `src/lib/auth/password-reset.server.ts` — atomic increment call-site +
  idempotent consumes (S-16); `src/lib/auth/password-reset.test.ts` —
  fake models `RETURNING`, +2 tests
- `src/lib/app-data/readiness.ts` — CSRF check (S-14);
  `src/lib/security.test.ts` — wiring pin
- `server/middleware/security-headers.ts` — **new** security headers (S-10)
- `migrations/0001_auth.sql`, `migrations/0004_verification_status_tokens.sql`
  — comment-only header fixes; `migrations/auth/0001_auth.sql` — the
  identical one-line comment fix, required to keep the validator's
  byte-identity invariant between the two copies
- `src/lib/registration-api.ts` — six recovery wrappers
- `src/routeTree.gen.ts` — regenerated by `vite build` (now includes
  `/api/auth/$`); generated file, kept so the new route typechecks
- `docs/BACKUP_RECOVERY.md` — retention policy subsection (Task 4)
- `docs/NEON_POOLING.md` — **new**
- `docs/SECURITY_FIXES_ROUND2.md` — **new** (this file)

## 9. Left unresolved (with reason)

- **S-02 live proof** — the limiter is unit-tested, but no live DB /
  staging deploy exists to hammer the real endpoint; the Cloudflare
  rule above is documented, not enabled (needs the dashboard + the
  owner's plan).
- **Neon live proof** — no real `DATABASE_URL`, no staging deploy; the
  HTTP driver switch is code-complete and unit-tested, not live-proven.
  The two remaining `pg` pools (`server.ts`, `withTransaction`) still
  need their owners' follow-ups.
- **S-11** — needs the `server.ts` owner + an owner ruling on session
  lifetime values.
- **S-17 atomic consume** — documented with evidence; the fully atomic
  (`SELECT … FOR UPDATE`) change belongs to the `verification-status`
  owner.
- **S-18** — `npm audit` is policy-blocked in this sandbox; run it
  networked before go-live.
- **S-08** — owner decision + broker-side rotation still pending.
- **S-10 follow-up** — nonce-based CSP (needs the `__root.tsx` owner).
- **S-12 follow-up** — mirror the 128-char cap into
  `register.server.ts` `step2Schema` / `password-reset.server.ts`
  (defence in depth; the cap already holds end-to-end via the
  function-layer validators).
- **S-14 / S-06 live-browser CSRF pass** — same-origin succeeds,
  cross-site POST fails 403; needs the deployed app.
- **No commit / push / deploy** was performed, per instructions.
