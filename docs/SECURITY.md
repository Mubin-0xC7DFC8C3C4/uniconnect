# UniConnect — Security Audit (Stream C, 2026-11-28)

Scope: **UniConnect only** (`Mubin-0xC7DFC8C3C4/uniconnect`, `main`, HEAD
`1ae2b820`). UniLink was not touched. No commit, push, merge, deploy, or
destructive DB operation was performed. No real student documents were used;
all tests use synthetic data. No security control was disabled to make a
test pass.

Method: read-only inspection of the auth, registration, verification,
storage, email, OTP, admin-review, route-guard and config surface listed in
the Stream C brief, plus targeted greps (secrets, `dangerouslySetInnerHTML`,
raw-SQL concatenation, server-side `fetch` targets, `VITE_*` exposure,
logging of secrets/PII). Fixes are minimal, reversible, and covered by
`src/lib/rate-limit.test.ts` and `src/lib/security.test.ts`.

**Concurrency note:** other streams were editing the same working copy
during this audit. The early upload-size gate in
`src/lib/registration/registration-inputs.ts` (`assertIdImageFileSize`,
`src/lib/workers-compat.ts:92`) landed from the Workers-compat stream
while this audit was running — it is credited here, not claimed as a
Stream C fix. The 9 `tsc` errors present at the end of this session are in
`src/lib/registration/document-recovery.test.ts` (8) and
`src/lib/storage.server.ts:311` (1), both files other streams modified
after this session's clean baseline (`tsc` exit 0); none is in a Stream C
file (see Verification).

## Findings

| ID | Issue | Severity | Location | Status |
|----|-------|----------|----------|--------|
| S-01 | No rate limiting on registration — one client could mass-create accounts, each burning a scrypt password hash + up to 10 MB of ID-image storage | High | `src/lib/registration/registration.functions.ts:107` | **FIXED** — per-IP 5/hr + per-email 3/hr via new `src/lib/rate-limit.server.ts`, checked before any expensive work |
| S-02 | No rate limiting on login — Better Auth `/api/auth/sign-in/email` has no rate-limit option in Better Auth 1.6.30 core (verified by grepping the installed `node_modules/better-auth/dist` — no rate-limit support in core; only the email-otp/magic-link plugins mention it) | High | `src/lib/auth/server.ts` (whole `betterAuth({...})` config) | **FIXED 2026-11-28 (Stream D)** — this codebase had no app-controlled sign-in entrypoint at all (no route ever mounted `auth.handler`), so a new `src/routes/api/auth/$.ts` mounts it with a pre-check first: 10/IP/15 min + 5/email/15 min via the shared limiter, over-limit → 429 `RATE_LIMITED` with `Retry-After`, never reaching scrypt (tests: rotating-IP attack → 429 on 6th, IP spray → 429 on 11th). Cloudflare WAF rule documented in `docs/SECURITY_FIXES_ROUND2.md` §1 (10 req/min per IP on the sign-in path, Block 10 min). Not live-proven — needs staging + a real-DB hammer test; the mount also wires the previously unmounted `/api/auth/*` surface, verify those on staging too |
| S-03 | Password-reset per-IP limit was dead code — `checkRateLimits` (`password-reset.server.ts:144`) enforces 20 req/IP/hr, but no caller ever passed `ip`, so the check always skipped | Medium | `src/lib/auth/password-reset.functions.ts:50` (was: `requestReset(data.email)` with no `ip`) | **FIXED** — handler now passes the client IP (`getClientIp()`). The per-email 60 s cooldown + DB-backed 5 codes/email/hr already worked |
| S-04 | OTP verify endpoint had no per-IP limit — each attempt burns a scrypt verification, gated only by the per-code 5-attempt cap; an attacker could cycle codes (60 s cooldown) for unbounded CPU burn | Medium | `src/lib/auth/password-reset.functions.ts:79` | **FIXED** — per-IP 20/hr via the shared limiter, checked before `verifyAndReset`. Per-code 5-attempt cap unchanged |
| S-05 | Verification-status lookup had no rate limit — token is 256-bit so guessing is infeasible, but unlimited lookups are free DB load | Low | `src/lib/registration/registration.functions.ts:218` | **FIXED** — per-IP 60/hr via the shared limiter |
| S-06 | Public state-changing POSTs lacked the codebase's own CSRF check — `assertSameSiteRequest` (`src/lib/auth/isolation.server.ts:34`) was enforced only via `authMiddleware`; `submitRegistration`, `requestPasswordReset`, `verifyAndResetPassword` bypassed it, so a third-party page could trigger registrations / reset mail from a victim's browser | Low–Medium | `src/lib/registration/registration.functions.ts:107`, `src/lib/auth/password-reset.functions.ts:50,79` | **FIXED** — `assertSameSiteRequest()` now runs first in all three handlers (same proven mechanism as `authMiddleware`). Same-origin clients and non-browser callers (no `Sec-Fetch-Site`) are unaffected, matching existing behaviour |
| S-07 | Oversized ID uploads were fully buffered before the 5 MB check — handler called `arrayBuffer()` on both files, then `validateIdImage` rejected them; a multi-hundred-MB upload would sit in Worker memory first | Medium | `src/lib/registration/registration.functions.ts:107` (handler) | **FIXED BY ANOTHER STREAM during this session** — `parseRegistrationFormData` now calls `assertIdImageFileSize` (`src/lib/registration/registration-inputs.ts:77-78`, `src/lib/workers-compat.ts:92`), rejecting on `File.size` before any read. Stream C added regression tests for it in `src/lib/security.test.ts` and verified the gate |
| S-08 | Shared live-preview OAuth client secret is baked into source and committed to a public repo | Medium | `src/lib/auth/preview.ts:20` (`PREVIEW_CLIENT_SECRET`), consumed at `src/lib/auth/server.ts:82` | **REMOVED FROM CODE 2026-11-28 (Stream B) — ROTATION STILL NEEDS THE OWNER** — `src/lib/auth/preview.ts` and `src/lib/auth/providers.ts` deleted, `genericOAuth` plugin + all broker wiring removed from `server.ts`, `SignInButtons` removed, `/auth/popup` now 410s; grep proves zero Grok references remain in `src/` (see `docs/GROK_REMOVAL.md`). The value is STILL in git history (initial commit `66de10b`, 2026-11-16) and STILL VALID until the Grok broker team regenerates it — removal from HEAD does not purge history. Owner must ask the Grok platform team to regenerate `GROK_PREVIEW_CLIENT_SECRET` and check broker logs for anomalous use since 2026-11-16. Attacker capability is bounded (sandbox-preview callbacks only), but the secret must be treated as compromised until rotated |
| S-09 | Demo password committed in source and shipped in the client bundle | Low | `src/data/demo.ts:28` (`DEMO_PASSWORD=[former value removed]`) | **FIXED 2026-11-28 (Stream D)** — `DEMO_PASSWORD` export deleted from `src/data/demo.ts:28` (grep: no importer anywhere); header comment records the deletion |
| S-10 | No security headers / CSP anywhere — no `Content-Security-Policy`, `Strict-Transport-Security`, `X-Frame-Options` / `frame-ancestors`, or `Referrer-Policy` in `__root.tsx`, `vite.config.ts`, or `server/middleware/grok-pwa.ts` | Low–Medium | `src/routes/__root.tsx`, `vite.config.ts`, `server/middleware/grok-pwa.ts` | **FIXED (in-app layer) 2026-11-28 (Stream D)** — new `server/middleware/security-headers.ts` (HSTS, nosniff, Referrer-Policy, Permissions-Policy, CSP with `frame-ancestors 'self' https://*.grok-sandbox.com`); build verified, middleware present in the built bundle. `'unsafe-inline'` retained for script/style because the theme boot script is inline — nonce CSP is a follow-up for the `__root.tsx` owner. X-Frame-Options/CORP/COOP deliberately omitted (would break the preview iframe / OAuth popup). `wrangler.jsonc` has no headers mechanism for Workers |
| S-11 | Session lifetime is not pinned in config — only `session.cookieCache.maxAge: 300` is set (`server.ts:211`); the session expiry itself is the Better Auth framework default | Info | `src/lib/auth/server.ts:211` | **FIXED 2026-11-28 (Stream B)** — `server.ts` now pins `session: { expiresIn: 7 days, updateAge: 1 day, cookieCache: { enabled: true, maxAge: 300 } }` (7-day sessions, sliding refresh at most once a day). No remember-me is configured; logout and password-reset session revocation work (see Verified OK) |
| S-12 | No maximum password length — registration (`step2Schema`) and reset (`normalizeVerifyResetInput`) enforce min 8 only; an extremely long password is accepted into scrypt + transport | Low | `src/lib/registration/register.server.ts` (`step2Schema`), `src/lib/registration/registration-inputs.ts` (`normalizeVerifyResetInput`) | **FIXED 2026-11-28 (Stream D + coordinator)** — 128-char cap (`MAX_PASSWORD_LENGTH`, `registration-inputs.ts:42`) enforced in `parseRegistrationFormData` and `normalizeVerifyResetInput`, and mirrored in `register.server.ts` `step2Schema` (`.max(128)`) and `verifyAndReset` (`PASSWORD_TOO_LONG` 400, checked before the code is consumed). Min 8 stays. Tests: schema accepts 128 / rejects 129; reset rejects 129 chars with `PASSWORD_TOO_LONG` before any DB work |
| S-13 | Resubmit page posts to a route that does not exist — `POST /api/registration/resubmit` returns 404 (no Nitro route; `resubmit.server.ts` says "no route exists yet") | Low (availability, not a vuln) | `src/pages/register-page.tsx:49` | **FIXED 2026-11-28 (previous round coordinator + this round)** — the dead `POST /api/registration/resubmit` fetch was removed; resubmission now goes through the `submitResubmission` server-function wrapper (`register-page.tsx:154–177`), and `registration-api.ts` passes through the real post-attempt `status` + `verification` |
| S-14 | `getConnectorReadiness` is an unauthenticated POST with no CSRF check | Low | `src/lib/app-data/readiness.ts:5` | **FIXED 2026-11-28 (Stream D)** — `assertSameSiteRequest()` now runs first in `getConnectorReadiness` (`readiness.ts:14–15`); wiring pin test in `security.test.ts` (handler needs a Start request context, so no direct `node --test` invocation — same as S-06) |
| S-15 | Moderator with a NULL university would be unscoped — `scopeWhere` / decide / claim / audit-log checks all skip scoping when `admin.university` is falsy | Low | `src/lib/admin/review.server.ts:289` (`scopeWhere`), decide/claim/audit checks | **RESOLVED WITH EVIDENCE 2026-11-28 (Stream D)** — migration `0002_registration.sql:144-147` CHECK constraint verified: `(role='platform_admin' AND university IS NULL) OR (role='university_moderator' AND university IS NOT NULL)`. Not exploitable via the app; no code change. Optional defence-in-depth (fail-closed hardening in `requireAdmin`) recorded as a follow-up, not implemented. **SUPERSEDED 2026-12-10 — the `university_moderator` role was removed entirely (migration 0034): `scopeWhere` and every moderator scope branch were deleted, `isAdminRole` admits `platform_admin` only, and the 0034 CHECK admits no other role value. The S-15 scenario can no longer occur.** |
| S-16 | OTP attempt-count TOCTOU — two concurrent wrong guesses can both read `attempts = 4` and both pass before incrementing, allowing a 6th guess against one code | Low | `src/lib/auth/password-reset.server.ts` (`evaluateOtpAttempt` + `attempts = attempts + 1`) | **FIXED 2026-11-28 (Stream D)** — `incrementOtpAttemptAtomic()` (`otp.server.ts:92`): `UPDATE … WHERE attempts < max_attempts RETURNING attempts`; 0 rows → consume + 403, never a 6th guess. Wired in `password-reset.server.ts:359`; consumes made idempotent. Tests: `otp.server.test.ts` +2, `password-reset.test.ts` +2 (fake now models `RETURNING`) |
| S-17 | Status-token consumption is not atomic with the read — concurrent polls on a terminal decision could both be served before `consumed_at` is set | Low | `src/lib/registration/verification-status.server.ts` (terminal-delivery consume) | **RESOLVED WITH EVIDENCE 2026-11-28 (Stream D)** — consume already guarded (`verification-status.server.ts:273–277`, `WHERE … AND consumed_at IS NULL`); the residual race only delivers the terminal decision twice to the *same* applicant's browser (single-application token, no cross-applicant leak). Fully atomic consume would need `SELECT … FOR UPDATE` in that file — recorded as a follow-up, not implemented |
| S-18 | Dependency vulnerabilities could not be checked offline — `npm audit` needs the network and was not run; `package.json` versions are all current major lines as of 2026-11-28 (better-auth `~1.6.30`, zod `^4.4.0`, vite `^8.2.0`, react `^19.2.0`, jose `6.2.9`, pg `^8.16.3`) with nothing obviously ancient | Info | `package.json` | **CHECKED 2026-11-28 (Stream E)** — `npm audit` is policy-blocked in this VM (403 `policy_denied`); audited the lockfile against OSV instead: 4 advisories, all in `better-auth@1.6.35` (1 Critical GHSA-965c CVSS 9.1, 2 High, 1 Low), none reachable as configured (no magicLink / OAuth Proxy / device-authorization plugins, no database-backed rate limiting). Fixed by bumping `better-auth` 1.6.35 → 1.7.7; OSV re-audit **0 vulnerabilities**. Full record in `docs/TOOLING_AUDIT.md` |

## What was fixed (files changed)

| File | Change |
|------|--------|
| `src/lib/rate-limit.server.ts` **(new)** | In-process sliding-window limiter: `checkRateLimit(key, {limit, windowMs}, nowMs?)`, `RateLimitError` (429 + `RATE_LIMITED` + `retryAfterSeconds`), presets (`REGISTRATION_IP_LIMIT` 5/hr, `REGISTRATION_EMAIL_LIMIT` 3/hr, `STATUS_TOKEN_IP_LIMIT` 60/hr, `OTP_VERIFY_IP_LIMIT` 20/hr), `parseClientIp` (pure) + `getClientIp()` (`cf-connecting-ip` → `x-real-ip` → first `x-forwarded-for`, `null` when absent). Single-instance by design — documented in the module header; matches the existing `RATE_LIMIT_NOTE` precedent in `password-reset.server.ts` |
| `src/lib/rate-limit.test.ts` **(new)** | 10 tests: allow-then-429, window expiry, per-key independence, `retryAfterSeconds` countdown, IP parsing incl. `cf-connecting-ip` preference, IPv4-port stripping, IPv6, invalid → `null`, `getClientIp()` → `null` outside a request |
| `src/lib/security.test.ts` **(new)** | 5 tests: oversized front/back rejected pre-buffering, empty-file parse behaviour pinned (server-side `validateIdImage` is the backstop), valid-file regression, 5 MB constant, `RateLimitError` 429/`RATE_LIMITED` contract shape |
| `src/lib/registration/registration.functions.ts` | `submitRegistration`: `assertSameSiteRequest()` + per-IP/per-email rate limits before any expensive work; `getVerificationStatusByToken`: per-IP rate limit before the DB lookup. Limiter rejections return the `{ok:false, code:"RATE_LIMITED", status:429}` union via existing `toFailure` |
| `src/lib/auth/password-reset.functions.ts` | `requestPasswordReset`: `assertSameSiteRequest()` + client IP now passed to `requestReset` (activates the previously dead per-IP limit); `verifyAndResetPassword`: `assertSameSiteRequest()` + per-IP 20/hr limit before scrypt verification |
| `src/lib/registration/registration-inputs.ts` | Header comment only (documents the size gate that landed from the Workers-compat stream); no behavioural change by Stream C |
| `docs/SECURITY.md` **(new)** | This file |

No other files were edited. In particular: no change to Better Auth
password-hashing parameters, no change to session-cookie configuration, no
change to the admin-review or verification decision logic.

## Verified OK (checked, no finding)

- **Auth bypass / authorization:** every authenticated server function goes
  through `authMiddleware` (`src/lib/auth/middleware.ts:28` — verified
  session id via `requireUserId`, never a client-supplied id) or
  `getSessionGate`; all nine admin endpoints use it plus `requireAdmin`
  (`src/lib/admin/review.server.ts:120`), which reads the role from
  `admin_roles` in the DB and admits `platform_admin` only (the
  `university_moderator` role was removed 2026-12-10, migration 0034;
  moderator scoping no longer exists because the role does not).
  No endpoint trusts client-supplied `userId`,
  `role`, or `applicationId` — registration creates its own ids,
  resubmission scopes `previousRequestId` to the session user, status
  lookup is by token hash only. Route guards (`src/routes/_app.tsx`,
  `src/routes/admin/index.tsx`) re-check the server gate on every navigation;
  `pending_review` / `rejected` / `suspended` cannot reach `/_app` pages.
- **Session security:** `__Host-` session cookies, `Secure`, `SameSite=Lax`,
  `HttpOnly` (`src/lib/auth/server.ts`, `advanced` block); bearer token
  lives in `sessionStorage` (preview only). Password reset deletes all
  `session` rows for the user; sign-out deletes the session server-side.
  Dev-mode shared user fails closed whenever `DATABASE_URL` is set
  (`src/lib/auth/verify.server.ts`, `session.server.ts`).
- **CSRF:** `assertSameSiteRequest` (`Sec-Fetch-Site` sibling isolation)
  on all authenticated endpoints via `authMiddleware`; now also on the
  three public POSTs (S-06). Better Auth's `trustedOrigins` covers
  credentialed auth POSTs.
- **XSS:** the only `dangerouslySetInnerHTML` is the static
  `THEME_BOOT_SCRIPT` constant (`src/routes/__root.tsx:41`,
  `src/lib/theme.ts` — no user input). All user content is rendered
  through React (escaped); error messages shown on login/register pages
  come from server-authored strings.
- **SQL injection:** no string-concatenated SQL found — all queries are
  `$1`-parameterised or go through `db.ts`'s tagged-template-to-`$n`
  rewriter; `scopeWhere` builds only fixed fragments with numbered
  parameters. No raw-query path exists.
- **OTP abuse:** 10-min TTL, scrypt hash + random salt, constant-time
  compare, 5 attempts/code, 60 s resend cooldown, 5 codes/email/hr
  (DB-backed), consumed on use + siblings invalidated, generic
  responses (`password-reset.server.ts`, `otp.server.ts:14`).
- **Password security:** Better Auth `hashPassword` (scrypt) for
  registration + reset; min 8 chars; no plaintext storage or logging.
- **Secret exposure:** no API keys, tokens, or private keys in source
  as of 2026-11-28 — S-08 (preview client) was removed from code and
  S-09 (demo password) deleted; the S-08 value remains in git history
  until the broker rotates it. Server-only
  vars (`DATABASE_URL`, `BETTER_AUTH_SECRET`, `GEMINI_API_KEY`,
  `RESEND_API_KEY`, `BREVO_API_KEY`, R2 creds) are read only in
  `.server.ts` modules; the only `VITE_*` values in client code are
  feature flags (`VITE_AUTH_ENABLED`, `VITE_DEMO_DATA`,
  `VITE_STUN_URLS`). `.env.example` holds placeholders only; no `.env`
  file is committed (`git ls-files` shows only `.env.example`);
  `.gitignore` covers `.env*` and `.data/` (local ID images).
- **File upload:** magic-byte sniffing (JPEG/PNG/WebP) + 5 MB cap +
  front≠back in both `register.server.ts` (`validateIdImage`) and
  `storage.server.ts` (`validateIdImage`); no SVG/HTML accepted;
  content-type is re-derived from bytes on read; storage keys are built
  from server-generated UUIDs and guarded by `assertSafeStorageKey`
  (`storage.server.ts:110`) + a resolve-inside-root check (local driver).
- **SSRF:** every server-side `fetch` uses a constant or
  allow-list-derived URL — Gemini (`generativelanguage.googleapis.com`),
  Resend, Brevo, R2 (`<accountId>.r2.cloudflarestorage.com`, account id
  from env), gate JWKS (fixed `gate.grok.me` /
  `gate.app-builder-testing.com` hosts; `x-forwarded-host` only selects
  between those fixed hosts). No user input reaches a fetch URL; Gemini
  receives only server-fetched image bytes, never client URLs.
- **Logging / error disclosure:** no password, OTP, token, key, or image
  bytes are logged (Gemini logs SHA-256 prefixes only; the log-only
  email adapter logs recipient + subject only). Domain errors return
  stable codes; unexpected failures propagate as generic 500s.
- **Storage security:** R2 is private (SigV4, no public URLs); signed
  URLs expire in 15 min (`ID_IMAGE_URL_TTL_SECONDS = 900`) and are
  minted only after the admin check + `ID_IMAGE_VIEWED` audit row; the
  local driver returns no URLs by design and is refused in production.
- **DB security:** single `DATABASE_URL` from env, no hardcoded
  credentials; PGLite fallback only when no `DATABASE_URL` is set;
  registration + verification decisions run in transactions with
  unique-index backstops.

## Verification

- Baseline (before any Stream C edit): `./node_modules/.bin/tsc --noEmit
  --ignoreDeprecations 5.0` → **exit 0, no errors**.
- New tests: `node --experimental-strip-types --test
  src/lib/rate-limit.test.ts src/lib/security.test.ts` → **15/15 pass**.
- Affected existing suites: `node --experimental-strip-types --test
  src/lib/registration/registration-inputs.test.ts
  src/lib/auth/password-reset.test.ts src/lib/otp.server.test.ts
  src/lib/registration/register.test.ts` → **38/38 pass**.
- After all Stream C edits: `tsc --noEmit --ignoreDeprecations 5.0` →
  **9 errors, all pre-existing relative to Stream C and in files other
  streams modified concurrently**: 8 in
  `src/lib/registration/document-recovery.test.ts` (undefined names
  `otherDb`, `generateRecoveryStateForTest`, implicit-`any` `args`,
  missing `runVerification` on a type) and 1 in
  `src/lib/storage.server.ts:311` (`fetchWithTimeout` called with a `URL`
  where a `string` is expected). **Zero errors in any Stream C file.**
- Build artefacts: none produced (no build was run); `/tmp/tsc-streamc.txt`
  holds the full `tsc` output and is ephemeral.

## Blockers / needs live staging (IMPLEMENTED BUT NOT VERIFIED)

- The rate limiter is in-process and single-instance: it cannot be
  live-proven without a deployed instance under real traffic (restart
  resets counters; a second instance would not share them). Staging
  check: hammer `submitRegistration` from one IP and confirm the 6th
  attempt in an hour returns 429 `RATE_LIMITED`; confirm a normal
  registration still succeeds.
- The CSRF check on the three public POSTs needs a live browser pass:
  submit registration / request reset / verify reset from the deployed
  app (same-origin) must succeed; a cross-site form POST must fail.
- S-02 (login rate limiting) is fixed in-app (see table) — still needs
  the Cloudflare WAF rule enabled at deploy time plus a staging hammer
  test.
- S-08 (preview client secret): removed from code; broker-side rotation
  still needs the owner to ask the Grok platform team (see table and
  `docs/GROK_REMOVAL.md`). S-09 (demo password) is deleted.
- No live Neon DB, Gemini call, email delivery, or R2 run was available
  to this stream; nothing above claims live verification.
