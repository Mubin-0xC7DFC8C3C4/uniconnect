# UniConnect — Production Readiness Audit (full repository)

**Date:** 2026-11-28
**HEAD:** `1ae2b8205c34326fb6b2ece2bbb97e4e016348b4` (uncommitted working tree; nothing was committed, pushed, deployed, or merged for this audit)
**Working tree at audit end:** 130 `git status` lines (41 modified, 76 untracked, 13 deleted)
**Scope:** the complete working repository — tracked files (166), untracked files (76 entries), configuration, schema, migrations, server functions, routes, storage, AI, email, tests, and deployment config. The previously reviewed Supabase Storage integration was re-verified independently (no integration defect found) and was NOT restarted.
**Method:** five parallel read-only audit streams (inventory/registration/DB; auth/security; student features/admin; storage/Gemini/email; free-tier/config/tooling), then five parallel remediation streams, then a sequential registration email-OTP build, then independent final verification by the coordinator (all numbers in §6 are the coordinator's own runs unless labelled otherwise).
**Budget constraint:** strictly **$0/month**. No paid subscription, card, billing activation, or paid API was introduced. No deployment, cloud change, secret, or data deletion was performed.

> **Supersession note (2026-12-10, moderator removal):** this audit is a
> historical record and is NOT rewritten. The `university_moderator`
> role it describes (SEC-12, §1 table row "Admin verification review",
> §4 "moderator ⇒ university NOT NULL (CHECK)") was removed entirely
> by migration `0034_moderator_removal.sql` (2026-12-10, Master
> Specification v1.1.2: exactly one platform Administrator): the role
> value, all moderator scope branches, and the moderator grant SQL are
> gone; `admin_roles` admits `platform_admin` only. SEC-12's scenario
> can no longer occur. Nothing else in this audit is changed by that
> removal.

---

## 1. Executive summary

### Overall status: NOT production-ready. Safe for a controlled staging deployment only after the prerequisites in §9 are met. NOT safe for public production deployment.

**What is actually functional (in code, locally verified only):** the registration → ID upload → Gemini verification → admin review → activation core, including duplicate prevention, OTP password reset, status-token + session recovery, resubmission, the Supabase Storage adapter, the durable email outbox, login rate limiting, and — built in this audit — a registration email-OTP flow. The single most dangerous defect found (a live Better Auth sign-up endpoint that bypassed registration entirely) is fixed in code and proven fixed against the built output (404). Fabricated student/admin data has been removed from the product: academic pages and 9 demo admin tabs are gone or honest empty states, and no real user is ever shown the seed student's identity again.

**What is not functional:** every student feature beyond registration/verification/status (dashboard data, courses, notices, events, results, routine, academics, notifications, settings integrations) has no backend — the honest empty states now say so. Feed, posts, messaging, user search, and issue reporting do not exist at all. There is no admin suspend/ban/role-management operation, no scheduled outbox drain proven live, and no live verification of anything: no Neon database, Gemini call, email delivery, Supabase call, or deploy has ever happened.

**Major risks:**
1. **Workers Free cannot serve authentication.** Scrypt alone costs ~67 ms (OTP) / ~112 ms (Better Auth) of CPU against a 10 ms Free budget (re-measured this audit). Registration, login, and password reset will fail with Error 1102 on Free. Workers Paid ($5/mo) is required for auth; it is NOT activated and must not be activated without the owner's explicit confirmation.
2. **Nothing is live-proven.** Every flow is verified only against fake DB/storage/email harnesses and local PGLite. The first staging deploy can still fail in ways code review cannot see (Neon pooling from a Worker isolate, `waitUntil` attachment, Supabase signed-URL expiry, Gemini quota, inbox delivery).
3. **Configuration is entirely unprovisioned.** No Worker secret is set here (`DATABASE_URL`, `BETTER_AUTH_SECRET`, `GEMINI_API_KEY`, `SUPABASE_SECRET_KEY`, email key), no admin account exists, and the review queue will 403 for everyone until the manual admin bootstrap runs.
4. **Residual security gaps remain** (see §3): registration email/student-ID enumeration, non-atomic status-token consume, no nonce CSP (`unsafe-inline` remains), per-isolate in-process rate limits with no platform backstop, and no suspended-status check in student server functions.

**Whether deployment is currently safe:** a controlled staging deployment (synthetic data only, owner-operated, behind no public announcement) is safe **after** the §9 prerequisites are done (secrets set, Workers Paid confirmed by the owner, admin bootstrap, one synthetic end-to-end pass). A public production deployment is **not** safe: it needs live staging proof, the Workers Paid decision, and the remaining P2 items in §8 closed or explicitly accepted.

---

## 2. Feature readiness matrix

Status key: (1) fully functional + persistent backend · (2) partially functional · (3) frontend-only · (4) mock/demo · (5) broken · (6) not implemented. "Live" means proven against a real provider — nothing in this repo is live-proven.

| Feature | Frontend | Backend | Persistence | Security | Test coverage | Status |
|---|---|---|---|---|---|---|
| Registration (multi-step, validation, 2 ID images, duplicates) | Real | Real (`register.server.ts`) | Neon (migrations unapplied) | Fixed this audit (sign-up bypass, race, enumeration open) | Unit + fake-DB | **(2)** — not live-verified |
| Registration email OTP (G1, built this audit) | Real (verification-page card) | Real (`signup-otp.*`) | Neon `otp_codes` | Hashed, atomic attempts, cooldowns | 25 unit tests | **(2)** — not live-verified |
| Login / logout / session | Real | Real (Better Auth) | Neon `session` | Fixed (cache off, HttpOnly, rate limits) | Unit + pins | **(2)** — not live-verified |
| Password-reset OTP | Real | Real | Neon `otp_codes` | Hashed, atomic, sessions revoked | Unit | **(2)** — not live-verified |
| Verification status / resubmit / document recovery | Real | Real | Neon | Token + session, rate-limited | Unit | **(2)** — not live-verified |
| Student ID image view (own) | Real | Real (signed URL, 900 s) | Supabase (unproven live) | Ownership in SQL, audit, no-store | Unit | **(2)** — not live-verified |
| Admin verification review (queue/detail/image/approve/reject/claim) | Real | Real (decision CTE) | Neon | `requireAdmin` + moderator scope + rate limits (added) | Validators + new server tests | **(2)** — not live-verified |
| Admin audit-log viewer | Real (added this audit) | Real (`getAuditLogImpl`) | Neon `audit_logs` | Admin-only | None (endpoint exists) | **(2)** — not live-verified |
| Admin outbox drain ("Send queued emails") | Real | Real | Neon `email_outbox` | Admin-only | Worker unit tests | **(2)** — not live-verified |
| Email outbox (approval/rejection mail) | — | Real (durable, backoff, reaper) | Neon | — | Unit | **(2)** — no cron; live-unverified |
| Health endpoint (`GET /api/health`) | — | Real (DB probe) | — | Public, no rate limit | Unit | **(2)** — returns 500 (fail-closed) with no `DATABASE_URL` |
| Dashboard (CGPA, notices, reminders) | Real layout | None — demo data | localStorage only | Shows seed identity — **fixed** (never again) | None | **(4)** mock/demo |
| Profile view / edit | Real | None | localStorage only (honestly labelled) | Photo is a local data URL | None | **(3)** frontend-only |
| Academics / Results / Routine | Real layout | None | None (hardcoded data **removed** this audit) | Fabricated record **removed** | None | **(6)** not implemented (honest empty state) |
| Courses / Notices / Events / Notifications (student) | Real layout | None — demo data | localStorage only | Honest labels mostly; RSVP toast fixed | None | **(4)** mock/demo |
| Settings (theme, prefs) | Real | None (correct — local) | localStorage | Fake integrations **removed** | None | **(3)** frontend-only |
| Admin overview | Real | None — demo counts | localStorage | Copy corrected to sample data | None | **(4)** mock/demo |
| Admin student/courses/notices/events/etc. management | **Removed** this audit | None existed | — | — | — | **(6)** not implemented |
| Admin backup / export / import | **Removed** this audit | None existed | — | Was a localStorage dump labelled "Database Export" | — | **(6)** not implemented |
| Admin complaints | **Removed** this audit | None existed | — | Queue could never hold a real complaint | — | **(6)** not implemented |
| Admin settings / role management / suspend | None | None (manual SQL only) | — | — | None | **(6)** not implemented |
| Feed / posts / comments / reactions | Absent | None; no tables | — | — | None | **(6)** not implemented |
| Messaging / chat | Absent | None | — | — | None | **(6)** not implemented |
| User search | Absent (searches demo data only) | None | — | — | None | **(6)** not implemented |
| Issue reporting (student submit) | Absent (store fn is dead code) | None; no table | — | — | None | **(6)** not implemented |

**No Neon tables exist for any academic data.** Tables are only: `user, session, account, verification` (0001) + `student_profiles, verification_requests, id_documents, otp_codes, admin_reviews, admin_roles, audit_logs` (0002) + `email_outbox` (0003) + `verification_status_tokens` (0004) + 2 indexes (0005).

---

## 3. Security findings

Severities: P0 critical · P1 major · P2 moderate · P3 minor. "Evidence" is file:line in the working tree at audit end.

### Fixed in this audit

| ID | Sev | Component | Issue | Fix implemented |
|---|---|---|---|---|
| SEC-01 | P0 | Better Auth mount (`auth/server.ts:274`, `routes/api/auth/$.ts`) | Native `POST /api/auth/sign-up/email` was live (no `disableSignUp`): anyone could create a user + session with no ID card or verification, and squat a victim's email so their real registration 409'd forever. | `disableSignUp: true` + mount 404s `/sign-up/*` before `auth.handler`. **Live-proven against the built output: 404 `{"error":"Not found"}`.** |
| SEC-02 | P1 | Gate identity plugin (`auth/server.ts:251`, `gate-identity.server.ts`) | Gate token asserting a victim's email could implicitly link to that account (trusted provider + `requireLocalEmailVerified: false`). | Preview-only gating (`isWorkspacePreview()`), `trustedProviders: []`, `requireLocalEmailVerified: true`, **plus `disableImplicitLinking: true`** (coordinator follow-up, verified in better-auth 1.7.7 `link-account.mjs:139`). |
| SEC-03 | P1 | Session lifecycle | No session revocation on reject/suspend; student server functions never checked profile status. | **Partial:** sessions now deleted in the decision CTE on reject. No suspend operation exists (none invented); student functions still do not check `suspended` — see SEC-34. |
| SEC-04 | P1 | Session cache (`auth/server.ts:270`) | Signed `session_data` cookie cache kept revoked sessions valid up to 5 min. | `cookieCache: { enabled: false }` — every `/get-session` now reads the DB. |
| SEC-05 | P1 | Email verification (G1) | `emailVerified` permanently false; anyone could register with someone else's email. | Registration email-OTP flow built (see §7): OTP issue/verify/resend, auto-verify blocked while unverified, admin approval ungated (human decision). `requireEmailVerification` deliberately NOT flipped. |
| SEC-06 | P1 | Verification recording (`verify-id.server.ts`) | A slow/stale Gemini attempt could overwrite a human admin decision (no status guard; up to 120 s window). | `SELECT … FOR UPDATE` + proceed only for `pending_review`/`manual_review`/`verification_failed`, else `ALREADY_DECIDED`. |
| SEC-07 | P1 | Registration race (`register.server.ts`) | Concurrent duplicate student IDs → raw 500 (profile insert outside the try/catch). | try/catch extended; 23505 → 409 `STUDENT_ID_TAKEN`. |
| SEC-08 | P1 | Demo gating (`app-shell.tsx`, `dashboard-page.tsx`) | Seed identity fallback ("Tahmid Anwar Mubin / 232-115-310") fired for every real user in production (blank profile). | Seed literals deleted; blank profiles show "Student" / no ID line. Regression test added. |
| SEC-09 | P1 | Fabricated academics (`academics/results/routine` pages) | Hardcoded attendance/GPA presented as a real transcript; a false 71% triggered a fake "below 75% exam eligibility" warning; a fabricated "official-record" JSON download existed. | Hardcoded datasets, verdicts, and the download removed; honest empty states. |
| SEC-10 | P1 | Admin demo tabs | 10 of 11 admin tabs were localStorage CRUD with production-sounding success toasts ("Student record updated", "Database restored successfully"). | All 9 demo tabs deleted (courses, students, routine, results, events, notices, notifications, complaints, backup). Admin is Overview + Applications only. |
| SEC-11 | P1 | Dev-mode admin bypass (`session-gate.ts:48`) | `devMode` alone allowed the admin area for anyone when auth was off and no `DATABASE_URL` was set. | Admin area now requires explicit `VITE_DEV_ADMIN=true` AND devMode; otherwise redirects to `/login`. |
| SEC-12 | P1 | Moderator scope (`review.server.ts`) | A `university_moderator` with NULL university was treated as unscoped (every scope check conditioned on truthy university). | `requireAdmin` throws for moderator + null university (DB CHECK remains first line). |
| SEC-13 | P1 | Migration safety (`scripts/migrate.mjs`) | `DATABASE_URL` unset → silent exit 0; `npm run deploy` could succeed against an empty schema. | Fail-closed exit 1 unless `--allow-skip` / `MIGRATE_SKIP=1`; runbook + checklist corrected (`DATABASE_URL` must be in the BUILD environment). |
| SEC-14 | P2 | Admin rate limiting | No rate limit on any review function (bulk signed-URL minting, audit spam). | `checkRateLimit` on 8 of 9 handlers (60/IP/hr + per-admin-user on image/decide; 300/hr reads). |
| SEC-15 | P2 | Status-token revocation | `revokeVerificationStatusTokens` was dead code; admin decisions never revoked tokens. | Called in the decision path after the decision commits (separate best-effort statement; token also consumed on terminal delivery). |
| SEC-16 | P2 | Audit-before-serve | `ID_IMAGE_VIEWED[_BY_OWNER]` was written before the image could be minted — failed serves logged as views. | Audit written only after successful mint/fetch (student + admin paths). |
| SEC-17 | P2 | Storage-key disclosure | Upload/state responses returned internal `storageKey`s to the browser. | Dropped from registration + recovery upload responses and from `RecoveryStateResult` (public summary type; internal retries keep keys server-side). |
| SEC-18 | P2 | Status token storage | 7-day bearer-equivalent token in `localStorage` (XSS-exfiltratable; authorized re-uploads + retries). | Moved to `sessionStorage`, cleared on terminal delivery. (httpOnly-cookie move remains future work.) |
| SEC-19 | P2 | Reset-email failure | Provider failure after OTP commit → raw 500 + a live, never-delivered code burning the hourly cap. | Send wrapped; on failure the code is invalidated + 503 `EMAIL_SEND_FAILED`. |
| SEC-20 | P2 | Storage orphans | Storage PUTs ran inside the DB transaction; rollback left orphaned ID images invisible to the retention purge. | Both objects uploaded BEFORE the transaction; best-effort delete on failure; `hashPassword` moved out of the transaction. Orphan sweep remains a runbook item (no auto-run until retention is approved). |
| SEC-21 | P2 | Cache-Control on stored objects | Signed-URL image fetches could sit in browser caches after the 900 s URL expired (no cache directive on upload). | `cache-control: no-store, private` sent on upload in both adapters (staging must still verify the GET returns it). |
| SEC-22 | P2 | Gemini errors | No retry/backoff; 429/401/500 identical; key sent as `?key=` URL parameter; 120 s timeout held the registration request. | Retry 429/5xx only (2 retries, `Retry-After` honored); `GeminiConfigError` for 400/401 (no retry); key via `x-goog-api-key` header; timeout 120 s → 30 s. |
| SEC-23 | P2 | Recovery upload gate | Recovery re-upload lacked the pre-buffering 5 MiB size gate the other parsers have. | `assertIdImageFileSize` added for both files in `parseRecoveryFormData`. |
| SEC-24 | P2 | Outbox drain | No scheduled drain; delivery depended on `waitUntil` (live-unverified) + health-triggered opportunism + manual action. | Cron task implemented in code (`tasks/outbox-drain.ts`, `*/10 * * * *` in `vite.config.ts`, explicit registration because Nitro `scanDirs` is only `server/`). Build-time proof obtained (generated wrangler output contains the cron trigger). Live firing unverified. |
| SEC-25 | P3 | Auth hardening (several) | Loopback in `trustedOrigins` with a deployed URL; `HttpOnly` implicit; change-password/update-user unmetered; JWKS fetch without timeout + double fetch; CSRF check passed header-less requests; login IP spoofable via `x-forwarded-for`. | Loopback only when `BETTER_AUTH_URL` unset; `httpOnly: true` explicit; change-password/update-user IP-metered (10/15 min); JWKS `AbortSignal.timeout(5_000)` + single fetch per call; `Origin`/`Referer` enforced when present; production ignores forwarded headers (only `cf-connecting-ip` trusted). |
| SEC-26 | P3 | Health checks | Presence-only: email reported "configured" with no base URL (render then throws on every row); `VITE_AUTH_ENABLED` meant three different things across layers. | Email check fails when both base URLs are unset; health now uses the same `!== "false"` = on interpretation as client/server. |
| SEC-27 | P3 | Misc (fixed) | OTP code space never reached 999999; reset cooldown recorded before the provider check; `uploadIdDocuments` plain INSERT; `attemptVerification` swallowed DB errors as "unavailable"; recovery guard reused a pre-transaction snapshot; `.dev.vars`/`.output`/`.wrangler` not gitignored; `R2_FETCH_TIMEOUT_MS` name reused for Supabase; stale docblocks; divergent `NODE_ENV` read. | All fixed (see §7). |
| SEC-28 | P3 | Gemini disclosure | No user-facing disclosure that ID photos go to Google Gemini. | One line added to the registration upload step. |

### Verified clean (re-checked, not assumed)

SQL injection (all queries parameterized; dynamic SQL is fixed text + numbered placeholders); IDOR on id-bearing endpoints (every server function takes `userId` from the session, never from input; student image view enforces `vr.user_id` AND `d.user_id`); CSRF on public POSTs (all run `assertSameSiteRequest` directly or via `authMiddleware`; Better Auth mount uses its own origin check); OTP reset (scrypt + salt, `timingSafeEqual`, atomic attempts, consume + sibling invalidation + session deletion, anti-enumeration); file upload (magic bytes, 5 MiB, same-image SHA-256 rejection, server-generated keys, `assertSafeStorageKey` on every adapter method); SSRF (no server-side fetch of user-supplied URLs; Gemini receives base64 from stored bytes only); secrets (no hardcoded secrets in `src/`/`server/`; Grok broker removal verified — `genericOAuth` absent, `preview.ts`/`providers.ts` deleted, `/auth/popup` 410); fail-closed production detection (secret/`DATABASE_URL`/PGLite all throw in production without config); Supabase integration (adapter read line-by-line against the official Storage API reference — **no integration defect found**; `apikey`-only auth, `sb_secret_` format guard, fail-closed factory).

### NOT fixed / remaining risks

| ID | Sev | Component | Issue | Remaining risk / what is needed |
|---|---|---|---|---|
| SEC-29 | P2 | Registration enumeration | Distinct 409s (`EMAIL_TAKEN` vs `STUDENT_ID_TAKEN`) let anyone probe whether an email / MU student ID is registered (rate limits slow but do not prevent targeted probing). | Return a single generic duplicate response (or defer to an out-of-band email notice). Not implemented in this audit — client copy depends on the distinct codes. |
| SEC-30 | P2 | Status-token consume | Terminal consume is non-atomic (SELECT then separate UPDATE); two concurrent terminal reads can both pass. | Single atomic `UPDATE … WHERE token_hash=$1 AND consumed_at IS NULL … RETURNING`, or `SELECT … FOR UPDATE`. |
| SEC-31 | P2 | CSP | `script-src 'self' 'unsafe-inline'` remains. A nonce implementation was attempted and deliberately NOT half-done: the served document has three inline scripts (theme boot + two TanStack Router bootstrap scripts) and a theme-only nonce would break hydration. | Needs: middleware mints nonce → `router.options.ssr.nonce` in `src/router.tsx` → theme script renders with the nonce → CSP `nonce-…` → prod build + serve + real-browser hydration check. |
| SEC-32 | P2 | Rate limiting (platform) | All limits are in-process per-isolate (`Map`); Workers isolates are numerous and short-lived, so IP buckets barely aggregate. Per-email DB-backed caps survive. | Cloudflare WAF / Rate Limiting rule for `/api/auth/sign-in/email` + registration at deploy time (documented, not verified live — no account connected). |
| SEC-33 | P1 | Suspended-status check | Student server functions never read `student_profiles.status`; a suspended user keeps calling student APIs until session expiry. **Current exploitability is low** — no code path sets `suspended` (no admin suspend operation exists). | Add a live status check (`requireActiveStudent`-style, suspended → 403) to student server functions AND build the admin suspend operation together; do not add the check alone without the operation that sets the status. |
| SEC-34 | P2 | Upload size gate | The 5 MiB gate runs after the framework parses the full multipart body, so a multi-hundred-MB upload is already in Worker memory. Comment corrected; no platform fix exists in-repo. | Platform-level body limit (Cloudflare WAF / Workers `Content-Length` check in a file-route handler) at deploy time. |
| SEC-35 | P3 | Misc (open) | Phone uniqueness undecided (no constraint, no check); HIBP breached-password check not implemented; `activated_at` not cleared on reject (owner decision pending); `requested_resubmission` enum value unused; `getSessionGate`/`getConnectorReadiness`/`getHealth` have no rate limit; HSTS without `preload`. | Owner decisions / follow-up batch. None blocks staging. |
| SEC-36 | P2 | Test-suite gate | `npm test` still exits 1 (8 pre-existing `.grok`-fixture failures — see §6). The suite is red as a gate, so real future failures hide in the noise. | Owner decision: retire the 8 template-guard tests or restore the fixtures. Do NOT invent `.grok/skills/og/` content. |

---

## 4. Database findings

- **Schema (13 tables, 5 migrations):** 0001 auth (4 Better Auth tables) · 0002 registration (`student_profiles, verification_requests, id_documents, otp_codes, admin_reviews, admin_roles, audit_logs`) · 0003 outbox (`email_outbox`) · 0004 status tokens (`verification_status_tokens`) · **0005 (new this audit)** two indexes: `verification_requests(user_id, submitted_at desc)` (the hot status/recovery path was a sequential scan — the partial unique index could not serve decided rows) and `"user_email_lower_idx (lower(email))"` (the `lower(email)` lookups could not use the plain unique index). Migration validation passes; validator re-applies twice.
- **Constraints verified:** case-insensitive unique student ID (`upper(btrim(student_id))`); one open verification request per user (partial unique); one front document per request; unique `storage_key`; moderator ⇒ university NOT NULL (CHECK); OTP purpose CHECK includes `signup_email` (now actually used by the G1 flow).
- **Consistency:** every table/column the code queries exists; the duplicate-verified-ID guard is consistent across `decideAndRecordVerification`, resubmit, and recovery (all check `status='active' AND user_id <> $self` in a transaction).
- **Connection management:** `getSql()` uses the Neon HTTP driver (zero connections held, 5 s per-query timeout, pooled-endpoint enforced fail-closed). Two `pg` pools remain (Better Auth + registration transaction — required: Better Auth needs a pg-compatible pool; the transaction needs interactive transactions the HTTP driver cannot run). **Both are now bounded** (added in final verification, 2026-11-28; previously they used node-postgres defaults — max 10 per isolate, no timeouts): `max: 2, connectionTimeoutMillis: 5_000, idleTimeoutMillis: 10_000, statement_timeout: 5000` in `auth/server.ts:resolveAuthDatabase` and `register.server.ts:withTransaction`, each pinned by a test (`server.test.ts`, `register-pooled.test.ts`). PgBouncer on the pooled endpoint remains the global bound; the HTTP-driver migration would eliminate the pools entirely.
- **Migration safety:** each file applies in its own transaction with `_migrations` recording; the validator enforces the byte-identical `migrations/auth/0001_auth.sql` copy. The deployment-time gap is fixed in code (fail-closed `migrate.mjs`) but **no migration has ever run against a real Neon database** — the first staging migration is itself an unverified step.
- **Retention:** the 90-day ID-image retention policy is PROPOSED ONLY (owner has not approved it). `purgeExpiredIdImages` has no callers outside tests; no automatic deletion runs. Orphaned objects from partial failures are now cleaned up best-effort at failure time, but an orphan sweep is still a runbook item, not an automated job. `otp_codes` has no expiry cleanup (expired rows accumulate; no purge job).

---

## 5. Free-tier architecture findings

### Honest $0 verdict: NO — this application cannot serve its authentication flows on Workers Free.

Re-measured this audit (local Node v24.22.1, 1.5-shared-CPU VM — **not** Worker CPU, so these are order-of-magnitude indicators, not exact Worker timings):

| Operation | Measured CPU (local) | Workers Free budget | Verdict |
|---|---|---|---|
| OTP scrypt (n=16384, r=8, p=1) | **66.5 ms** (n=5, range 54–82) | 10 ms | 6.6× over |
| Better Auth scrypt (n=16384, r=16, p=1) | **112.2 ms** (n=5, range 109–141) | 10 ms | 11.2× over |
| Gemini `JSON.stringify` of 2×5 MiB base64 bodies | **43.5 ms** | 10 ms | 4.4× over |
| Registration flow (scrypt + image handling) | ~145 ms | 10 ms | over |
| Login flow | ~111 ms | 10 ms | over |
| Password-reset verify | ~165 ms | 10 ms | over |

Every auth flow pays at least one scrypt, so **registration, login, and password reset will fail with Error 1102 (`exceededCpu`) on Workers Free**. Weakening scrypt is not an option (owner decision; it would not fix the budget anyway — OTP scrypt alone would still be ~15 ms). The required fix is **Workers Paid ($5/mo)**, which is NOT activated and must not be activated without the owner's explicit confirmation. Full confirmation record: `docs/WORKERS_PAID_CONFIRMATION.md` (Paid Standard: $5.00/mo minimum, 10M req/mo included, 30M CPU-ms/mo included, 30 s default CPU per request, 5 min max opt-in).

**What does NOT break on Free:** static assets are free and unlimited (build produced 69 public assets, 10,652,743 bytes, `/assets/*` immutable for 1 year); the server bundle is 5,182,096 bytes (~4.94 MiB vs the 64 MiB limit); no `.wasm`; scrypt uses the Node `crypto` build, not the pure-JS noble fallback; memory ~37 MiB per verification fits the 128 MB isolate alone (two concurrent verifications + baseline approach the limit — treat as a soft concurrency risk); subrequest worst case is **~35/50**, not ~10 as the old docs claimed (route session/admin lookups + a 10-email drain + decision path) — the docs now say 35.

**No silent paid dependency in code:** `wrangler.jsonc` has no `[limits]`, routes, custom domain, triggers, cron, queues, KV, or D1. The only cron is the free Cron Trigger (`*/10 * * * *` outbox drain, implemented this audit).

**Other free tiers (carried from prior research, not re-measured this audit):** Neon Free — 100 CU-hours/mo, 1 GB storage, 5 GB egress (suitable at launch scale); Supabase Free — **project quotas not confirmed** (owner must confirm storage/egress limits in the Supabase dashboard; the project `uniconnect-storage` exists and responds); Gemini Free — per-model limits are only visible in AI Studio and were not verified; Resend Free — 3,000 emails/mo, 100/day hard cap, verified domain required for non-account-holder recipients; Brevo Free — 300 emails/day, branding on emails. None of these was verified live in this audit.

---

## 6. Exact verification results

All commands run by the coordinator from `~/workspace/uniconnect` on 2026-11-28, after all remediation streams landed. No result is carried from a stream's self-report without a coordinator re-run.

### 6.1 Full source test suite — PASS (twice, then once more after the final follow-up fix)

```
node --experimental-strip-types --test 'src/**/*.test.ts'
ℹ tests 630 · suites 160 · pass 630 · fail 0        (run 1)
ℹ tests 630 · suites 160 · pass 630 · fail 0        (run 2 — flake check)
ℹ tests 631 · suites 161 · pass 631 · fail 0        (run 3 — after the pg pool-limits fix added 1 test)
```

Run 2 was a deliberate repeat: during the parallel remediation streams, one mid-flight full run showed 4 transient failures (2 `first-registration-verification` + 2 `gate-identity`, all order-dependent, passing in isolation). Both post-merge runs are clean 630/630, so the transient failures did not reproduce in the final tree. They are attributed to concurrent stream edits mid-flight, not to a regression.

### 6.2 `npm test` — FAILS (scripts part only; the 8 known failures)

```
npm test
ℹ tests 204 · pass 196 · fail 8          (scripts part — exit 1)
ℹ tests 630 · pass 630 · fail 0          (src part — runs now; previously short-circuited)
npm test exit: 1
```

The 8 failures are **pre-existing template-guard tests**, unchanged by any remediation stream. They read `.grok/` fixtures that do not exist in this repository (`git log --all --.grok/` is empty) or assert the template default `VITE_AUTH_ENABLED='false'` (which this app intentionally outgrew). Exact names (from `docs/TOOLING_AUDIT.md` §3.2):

- `brand-check` ×3 (`.grok/skills/og/SKILL.md` and `references/*` missing)
- `check-auth-invariant` ×1 (expects `.grok/app-env.json` with `{"VITE_AUTH_ENABLED":"false"}`)
- `with-app-env` ×3 (same `.grok/app-env.json` expectation)
- `write-atomic` ×1 (`.grok/skills/og/` fixture)

Fixing them by inventing `.grok/` content would be fabrication; creating `.grok/app-env.json` would turn auth off — a regression. This is an **owner decision**: retire the tests or restore the fixtures (SEC-36).

### 6.3 TypeScript — PASS

```
npx tsc --noEmit
exit 0
```

Plain `npx tsc` (no `ignoreDeprecations` override) now works — `tsconfig.json` was fixed to `"ignoreDeprecations": "5.0"` in an earlier pass.

### 6.4 ESLint — 0 errors, 49 warnings (was 48 errors / 45 warnings)

```
npx eslint .
✖ 49 problems (0 errors, 49 warnings) — exit 0
  no-console: 46 · react-refresh/only-export-components: 3
```

The 48 errors were all `@typescript-eslint/no-unused-vars` in 12 pre-existing scaffold admin UI files. They vanished because the 9 demo admin components were deleted (44 errors), the rewritten header/overview removed 2, and `nav.ts` removed 2. The remaining 49 warnings are deliberate server-side logging (`no-console`) and 3 pre-existing `react-refresh` warnings — warn-only by config, not failures. One additional error introduced by the G1 stream (`signup-otp.test.ts:592` unused `emailVerified` parameter) was found by the coordinator's full lint run and fixed in the test only (removed the unused parameter and updated its 3 call sites; 25/25 tests still pass).

### 6.5 Migrations — PASS

```
node scripts/validate-migrations.mjs
[validate-migrations] all checks passed.   (5 migrations, 13 tables, re-applies twice)
```

### 6.6 Production build — vite PASS, `npm run build` exit 1 (intended)

```
npx vite build        → exit 0 (build in ~2.5 s; one cosmetic Nitro warning: "Wrangler config assets is overridden and will be ignored")
npm run build         → exit 1 — ONLY because the chained db:migrate now refuses without DATABASE_URL:
  [migrate] DATABASE_URL is not set — refusing to skip migrations. Set DATABASE_URL in the BUILD
  environment (a Worker secret is not visible at build time), or pass --allow-skip / MIGRATE_SKIP=1
```

This is the intended fail-closed behaviour (SEC-13). `npm run build` will exit 0 once `DATABASE_URL` is present in the build environment.

### 6.7 Bundle leak scan — CLEAN (client bundle)

```
grep -r for: sb_secret_ · SUPABASE_SECRET_KEY · supabase · bvpejiepcxbmapgjyoyu · SUPABASE_URL · SUPABASE_STORAGE_BUCKET
  .output/public  → 0 matches on all 6 patterns
  .output/server  → 5 matches, all explained (see below); no key-shaped value
```

The 5 server-bundle matches are the env var **name** `SUPABASE_SECRET_KEY` (presence list + `env.SUPABASE_SECRET_KEY` read) and the `sb_secret_` **prefix** in the format guard (`startsWith("sb_secret_")`), its error message, and code comments. A key-shaped-value grep (`sb_secret_` + 10+ alphanumerics) returned empty — **no secret value is present in either bundle**. Build artefacts (`.output/`, `.wrangler/`) were removed after each build; `git status` returned to its pre-build state.

### 6.8 Live smoke test of the built output (coordinator, local Node, built Worker module)

```
POST /api/auth/sign-up/email  → 404 {"error":"Not found"}        (P0 fix proven against the built output)
GET  /                        → 200, CSP header present (script-src 'self' 'unsafe-inline')
GET  /api/health              → 500 (fail-closed: no DATABASE_URL → the PGLite guard throws at import,
                                      before the route can return its designed 503 degraded)
```

The 500 is the documented fail-closed design (G4): a production build without `DATABASE_URL` refuses to run rather than reporting `degraded`.

### 6.9 Dependency audit — 0 vulnerabilities (OSV); `npm audit` blocked

```
npm audit   → 403 Forbidden — POST https://registry.npmjs.org/-/npm/v1/security/audits/quick
              policy_denied, policy: 'zz_managed_internal_spaces_package_registries'  (VM block; NOT a clean result)
OSV (api.osv.dev/v1/querybatch, same DB npm audit uses) → 437 packages queried, 0 vulnerable, 0 advisories
```

Lockfile is present (lockfileVersion 3, 438 packages), installed tree matches (230 top-level packages, 0 missing/mismatches; `better-auth 1.7.7` = lockfile; `zod 4.6.7`).

### 6.10 Verification limits (honest)

- No Neon DB, Gemini call, email delivery, Supabase call, or deploy was possible — `SUPABASE_SECRET_KEY` and all other secrets are unset here. All provider behaviour is verified against fake/stub harnesses and local PGLite.
- Worker CPU/memory on a real deployment is unproven (local Node timings are indicators only).
- `waitUntil` attachment on Workers is unproven live; the outbox cron has never fired.
- Firefox/Safari were not tested; the popup flow was verified in headless Chrome only (earlier pass).
- `npm run build` exit 1 is the migrate refusal, not a build failure — but a build that includes the migrate step has never succeeded end-to-end (it cannot until `DATABASE_URL` is set).

---

## 7. Implemented changes (this audit)

### Wave 1 — five parallel remediation streams

**R-A — Auth/security core.** Files: `src/lib/auth/server.ts`, `gate-identity.server.ts`, `isolation.server.ts`, `rate-limit.server.ts`, `routes/api/auth/$.ts`; new tests `auth-mount.test.ts`, `server.test.ts`, `gate-identity.test.ts`, `rate-limit.test.ts`, `document-recovery-guards.test.ts`. Fixed SEC-01, SEC-02 (partial), SEC-04, SEC-25. Deliberately NOT done: nonce CSP (escape hatch — see SEC-31); `getSessionGate` CSRF was added later by the coordinator (see below).

**R-B — Registration/verification/DB.** Files: `src/lib/registration/*`, `src/lib/verification/*`, `src/lib/auth/password-reset.server.ts` + functions, new `migrations/0005_indexes.sql`, `scripts/migrate.mjs`, `.gitignore`, runbook + checklist migration sections, `verification-page.tsx` + `register-page.tsx` (disclosure + partial-state only). Fixed SEC-06, SEC-07, SEC-13, SEC-18, SEC-19, SEC-20, SEC-22 (timeout), SEC-23, SEC-27 (part). Residual noted by the stream: `RecoveryStateResult` still exposed `storageKey` — fixed by the coordinator (below).

**R-C — Admin/review.** Files: `src/lib/admin/review.server.ts`, `review.functions.ts`, new `src/lib/admin/review-decisions.ts` (`isValidAdminScope()`), new `review.server.test.ts` (22 tests), `src/lib/auth/session-gate.ts`, `session.server.ts`, `admin-review.tsx`, `admin-review-detail.tsx`. Fixed SEC-12, SEC-14, SEC-15, SEC-16, SEC-11, SEC-03 (partial). Deliberately NOT done: `activated_at` cleared on reject (owner decision pending); no admin "request resubmission" decision; `requested_resubmission` enum left as-is.

**R-D — Storage/Gemini/email.** Files: `src/lib/storage.server.ts` + tests, `src/lib/workers-compat.ts` + test, `src/lib/verification/gemini.server.ts` + test, `src/lib/health.server.ts` + test, `src/lib/email.server.ts` + test, `src/lib/email-outbox.server.ts` + test, `src/lib/email-worker.server.ts` + test, `vite.config.ts`, new `tasks/outbox-drain.ts`. Fixed SEC-21, SEC-22 (retry/header/timeout), SEC-24, SEC-26. Two evidence-forced deviations: Nitro `scanDirs` is only `server/`, so the task is registered explicitly in `vite.config.ts` (absolute path); a `*/` inside a block comment broke the build, so the cron literal was removed from comments.

**R-E — Demo-UI honesty + config/docs/lint/test scripts.** Files: `app-shell.tsx`, `dashboard-page.tsx`, `academics-page.tsx` (full rewrite), `results-page.tsx` (full rewrite), `routine-page.tsx` (full rewrite), `events-page.tsx`, `admin-header.tsx`, `admin-overview.tsx`, **deleted** 9 demo admin components (`admin-{courses,notices,students,routine,results,events,complaints,notifications,backup}.tsx`), `routes/admin.tsx`, `shell/nav.ts`, `demo.ts` (seed emails only), `app-data/client.server.ts`, **deleted** `src/lib/multiplayer/` (zero importers), new `seed-identity-removal.test.ts`, new `scripts/run-tests.mjs`, `package.json` (test scripts only), `.env.example`, `docs/WORKERS_COMPATIBILITY.md`, `docs/FREE_TIER_AND_DEPLOYMENT.md`, `docs/CLOUD_MIGRATION_STATUS.md`. Fixed SEC-08, SEC-09, SEC-10, SEC-27 (part), SEC-36 (test runner, not the 8 failures). ESLint went from 48 errors to 1 in this stream's scope.

### Wave 2 — G1 registration email-OTP (single stream)

New: `src/lib/registration/signup-otp.server.ts` (issue/verify/resend + token/session resolution; 60 s/email cooldown, 5/email/hr DB-backed cap, 20/IP/hr; send-failure invalidates the row + 503 `EMAIL_SEND_FAILED`), `signup-otp.functions.ts` (4 wrappers), `signup-otp.test.ts` (25 tests). Edited: `registration.functions.ts` (auto-issue after `registerStudent` succeeds — best-effort, registration never fails on email failure), `verify-id.server.ts` (auto-verify blocked while `emailVerified === false`, reason `email_not_verified`), `verification-status.server.ts` + `admin/review.server.ts` (`emailVerified` on both status shapes), `admin-review-detail.tsx` (badge, display only), `verification-page.tsx` (email-verification card with 6-digit input + Verify + Resend), `registration-api.ts` (thin-client wrappers + `emailVerified` passthrough). Fixed SEC-05.

**Behaviour change to note:** an applicant who registered before this lands (or whose OTP email never arrived) now routes to `manual_review` with reason `email_not_verified` instead of auto-verifying, even with a perfect ID match. They can verify from `/verification` at any time; the admin queue still owns those applications.

### Coordinator final-verification follow-ups (3 small fixes, all tested)

1. `accountLinking.disableImplicitLinking: true` in `src/lib/auth/server.ts` (closes the R-A residual) + source-pin test in `src/lib/auth/server.test.ts`.
2. `getSessionGate` CSRF check in `src/lib/auth/session.functions.ts` (dynamic import of `isolation.server` + `assertSameSiteRequest()`) + new `src/lib/auth/session-functions.test.ts`.
3. `RecoveryStateResult` storage-key leak: new public type `RecoveryDocumentSummary` (`{side, uploadedAt}`, no key) in `document-recovery.server.ts`; the internal type keeps the key (needed to re-read images); `targetToResult` strips keys at the boundary; the test at `document-recovery.test.ts:366` was updated to assert the key is ABSENT (an intended secure-contract change, not a weakening).
4. ESLint error found by the full lint run: unused `emailVerified` parameter in `signup-otp.test.ts:592` — removed the parameter and updated its 3 call sites (test-only change).
5. **pg pool limits** (a Stream 5 P1 finding no remediation stream had closed): both remaining `pg` pools used node-postgres defaults (max 10/isolate, no timeouts). Added `max: 2, connectionTimeoutMillis: 5_000, idleTimeoutMillis: 10_000, statement_timeout: 5000` to `resolveAuthDatabase` (`src/lib/auth/server.ts`) and the transaction pool (`src/lib/registration/register.server.ts:withTransaction`); updated the `server.test.ts` exact-string pin and added a new pin test in `register-pooled.test.ts`. Verified: `tsc` exit 0, targeted tests 20/20 pass, ESLint 0 errors on the changed files.

### Complete changed-file inventory (at audit end)

- **41 modified, 13 deleted, 76 untracked** (130 status lines). Deleted: 9 demo admin components, `src/lib/auth/preview.ts`, `src/lib/auth/providers.ts` (Grok), `src/lib/multiplayer/index.ts`, `src/lib/multiplayer/p2p.ts`.
- Tracked diff: 54 files, 1624 insertions, 8415 deletions (the large deletion count is the removed demo/multiplayer code).
- No file was committed, pushed, deployed, or merged. HEAD is unchanged (`1ae2b820`).

---

## 8. Remaining blockers

### Code (can be fixed in-repo, needs owner go-ahead as a batch)
- SEC-29 registration enumeration (distinct 409s) — generic duplicate response needed.
- SEC-30 non-atomic status-token consume — single atomic UPDATE.
- SEC-31 nonce CSP — 5-step plan in §3; needs a real-browser hydration check.
- SEC-33 suspended-status check in student functions + admin suspend operation (build together).
- SEC-34 upload size gate — platform-level body limit at deploy.
- SEC-36 the 8 `.grok`-fixture test failures — retire tests or restore fixtures (owner decision).
- `otp_codes` expiry cleanup — no purge job; needs owner approval before any deletion.
- G2/G3 backends — student profile/features and non-review admin operations have no database-backed implementation (honest empty states and deleted tabs are the safe interim state, not a completion).

### External configuration (owner action; see §10 for step-by-step Bangla instructions)
- Cloudflare account connection to Muse — `not_connected`; every Cloudflare step must be done manually or the connection completed.
- Workers Paid $5/mo — confirmed from Cloudflare docs, **not activated**; owner must confirm before any billing change.
- Neon `DATABASE_URL` — owner states the secret is configured in Cloudflare; **not independently verified**.
- Supabase `SUPABASE_SECRET_KEY` — owner has not yet set it as a Cloudflare Worker secret.
- Gemini `GEMINI_API_KEY` — not configured (owner confirmed 2026-11-28).
- Email provider + verified sender — no key, no sender, no email ever delivered.
- `BETTER_AUTH_SECRET` / `BETTER_AUTH_URL` — not set.
- Admin bootstrap — no `admin_roles` row; the review queue will 403 for everyone until seeded.
- Grok broker rotation — the exposed preview secret is still live in the broker's environment (removal from code does not rotate it); owner must contact the Grok team.

### Cloud verification (cannot be done in-repo)
- No live Neon migration run; no live Supabase upload/view/delete round-trip; no live Gemini call; no live email (OTP or approval); no live `waitUntil` attachment; no cron firing; no deploy; no second-device public-URL test.
- Stale docs: `docs/DEPLOYMENT_CHECKLIST.md` §5/§7 were corrected once already in the G4–G9 pass; `docs/WORKERS_COMPATIBILITY.md` and `docs/FREE_TIER_AND_DEPLOYMENT.md` were rewritten this audit — re-check them against the numbers in §6 before the next deployment attempt.

### University data
- No real MU student ID samples beyond the 4 reference images the owner supplied (sensitive PII — kept out of the repo, used only for the generic layout description in the Gemini prompt).
- No department/batch catalogue, no real course/routine/results data — the student pages are empty states until the university provides data or an admin data-entry path is built (G2/G3 scope).

### Provider / security decisions still open
- 90-day ID-image retention: proposed only; no automatic deletion until the owner approves.
- Approval/rejection email content: templates exist; exact wording needs confirmation before live sending.
- Git-history rewrite for the Grok preview secret + former demo password (rotation alone is the standard response; a rewrite is disruptive and breaks clones).
- Async verification queue vs synchronous Gemini call (30 s timeout now; queue still an owner design decision).
- Phone uniqueness (no requirement found — owner decision point).

---

## 9. Manual checklist (before any staging deployment)

- [ ] Cloudflare account connected to Muse (or owner does the dashboard steps manually — §10)
- [ ] Workers Paid confirmed by the owner; Spend Management limit ($10–$20) + email alerts set
- [ ] `DATABASE_URL` (Neon pooled) set as a Worker secret; confirm it contains `-pooler.`
- [ ] `BETTER_AUTH_SECRET` + `BETTER_AUTH_URL` set; `VITE_AUTH_ENABLED=true`, `VITE_DEMO_DATA=false` at build time
- [ ] `SUPABASE_SECRET_KEY` set as a Cloudflare encrypted Worker secret (never in chat/repo); bucket `student-id-images` verified private, 5 MB, JPEG/PNG/WebP, zero RLS policies
- [ ] `GEMINI_API_KEY` set; per-model free limits checked in AI Studio
- [ ] Email provider chosen (Resend first, Brevo alternative); `EMAIL_PROVIDER` + `EMAIL_FROM` + API key set; sender verified; one test email received in the owner's inbox
- [ ] Commit + push decision made by the owner (tree is uncommitted — 130 status lines); deploy from the working copy only if the owner explicitly accepts the reproducibility risk
- [ ] `npm run build` run with `DATABASE_URL` in the build environment (migrations must land)
- [ ] Admin bootstrap SQL run (admin registers first, then the `admin_roles` row is inserted out of band)
- [ ] Staged live verification in order: `GET /api/health` → synthetic registration → Gemini on a synthetic card → admin approve + inbox email → second-device login → rejection + resubmit → forgot-password OTP → registration email OTP → negative tests (wrong OTP, expired token, cross-student image URL, direct sign-up 404)
- [ ] Cron firing confirmed (outbox drain every 10 min) and `waitUntil` attachment confirmed in Worker logs
- [ ] Grok broker rotation requested from the Grok team
- [ ] No real student ID card is ever uploaded to Gemini or Supabase for testing (synthetic images only)

---

## 10. EXTERNAL ACCESS AND MANUAL VERIFICATION REQUIRED

> নিচের সব নির্দেশনা সহজ বাংলায় লেখা। কোনো পাসওয়ার্ড, কী (key) বা সিক্রেট আমাকে চ্যাটে বা ফাইলে পাঠাবেন না — সব সিক্রেট সরাসরি সংশ্লিষ্ট ওয়েবসাইটের ড্যাশবোর্ডে বসান। প্রতিটি সেবার জন্য প্রথমে বলা আছে: ড্যাশবোর্ড না খুলে আমরা কী যাচাই করতে পেরেছি, কী বাকি আছে, অ্যাক্সেস দরকার কি না, এবং এটি ব্লকার নাকি ঐচ্ছিক।

### ১০.১ Cloudflare — Workers (ব্লকার — ডেপ্লয় না হলে কিছুই লাইভ হবে না)

**ড্যাশবোর্ড ছাড়া যাচাই করা হয়েছে:** কোডে `wrangler.jsonc` ঠিক আছে (নাম `uniconnect`, Supabase সেটিং, `NODE_ENV=production`)। ড্রাই-রান (dry-run) দিয়ে প্রমাণিত যে কনফিগটি বৈধ এবং বান্ডল তৈরি হয়। Cloudflare-এ Muse-এর সংযোগ এখনো হয়নি (`not_connected`)।

**যাচাই বাকি:** আপনার অ্যাকাউন্টে `uniconnect` নামের Worker আছে কি না, সেখানে কোনো সিক্রেট বসানো আছে কি না, এবং Workers Paid চালু আছে কি না — এগুলো দেখা যায়নি।

**অ্যাক্সেস কি দরকার:** হ্যাঁ, ডেপ্লয়ের জন্য দরকার। সবচেয়ে কম অনুমতি: আপনার Cloudflare অ্যাকাউন্টে Muse-কে সংযোগ দেওয়া (শুধু পড়ার অনুমতি নয় — ডেপ্লয় ও সিক্রেট বসাতে লেখার অনুমতি লাগবে, সেটা যখন প্রয়োজন হবে তখন আলাদা করে অনুমোদন চাওয়া হবে)। আপনি নিজে ড্যাশবোর্ডে কাজ করলেও হবে।

**ধাপে ধাপে (আপনি নিজে করলে):**
১. ব্রাউজারে যান: dash.cloudflare.com — লগইন করুন।
২. বাম দিকে "Workers & Pages" ক্লিক করুন।
৩. তালিকায় `uniconnect` খুঁজুন। না থাকলে জানাবেন — নতুন Worker বানাবেন না, আগে আমাকে জানান।
৪. Worker-টি খুলে "Settings" → "Variables" এ যান। সেখানে প্রতিটি সিক্রেট ("Add" → "Encrypt" নির্বাচন করে) বসান: `DATABASE_URL`, `BETTER_AUTH_SECRET`, `GEMINI_API_KEY`, `SUPABASE_SECRET_KEY`, ইমেইলের API কী। সাধারণ (plain) ভেরিয়েবল হিসেবে বসান: `BETTER_AUTH_URL`, `EMAIL_PROVIDER`, `EMAIL_FROM`, `STORAGE_DRIVER=supabase`।
৫. Workers Paid: "Workers & Pages" → "Plans" → "Workers Paid" — এখানে গিয়ে দেখুন। **আগে থেকে কোনো পেমেন্ট চালু করবেন না।** শুধু প্ল্যানের নাম ও মাসিক খরচ দেখে আমাকে জানান, তারপর আপনি অনুমোদন দিলে চালু করা হবে। অনুমান: মাসে ৫ ডলার।
৬. "Billing" → "Spend Management" থেকে ১০–২০ ডলারের খরচের সীমা (limit) ও ইমেইল অ্যালার্ট বসান — যাতে খরচ বাড়লে নিজে থেকে থেমে যায়।

**$০-এ নিরাপদ কি না:** সংযোগ দেওয়া ফ্রি। Workers Paid চালু না করা পর্যন্ত কোনো খরচ নেই; Paid চালু করলে মাসে অন্তত ৫ ডলার।

**ছাত্রদের তথ্য/ক্রেডেনশিয়াল ঝুঁকি:** সিক্রেটগুলো Cloudflare-এর এনক্রিপ্টেড (তালাবদ্ধ) জায়গায় থাকে; কেউ চ্যাট বা কোডে দেখতে পায় না। Worker-এর লগে কোনো পাসওয়ার্ড বা ছবি লেখা হয় না।

**ব্লকার নাকি ঐচ্ছিক:** **ব্লকার।** Cloudflare ছাড়া ওয়েবসাইট লাইভ হবে না।

### ১০.২ Neon — ডাটাবেস (ব্লকার — ডাটাবেস ছাড়া লগইন/রেজিস্ট্রেশন চলবে না)

**ড্যাশবোর্ড ছাড়া যাচাই করা হয়েছে:** ডাটাবেসের সব টেবিল ও মাইগ্রেশন ফাইল কোডে ঠিক আছে এবং স্থানীয়ভাবে (PGLite) যাচাই করা হয়েছে। Neon-এর HTTP ড্রাইভার ব্যবহার করা হয়েছে, তাই Worker থেকে সংযোগ খরচ কম।

**যাচাই বাকি:** Neon প্রজেক্টটি আসলেই আছে কি না, `DATABASE_URL` সিক্রেটটি ঠিকঠাক বসানো হয়েছে কি না, এবং মাইগ্রেশনগুলো আসল ডাটাবেসে চলেছে কি না — দেখা যায়নি। আপনি বলেছেন `DATABASE_URL` Cloudflare-এ বসানো হয়েছে; সেটা এখান থেকে যাচাই করা যায়নি।

**অ্যাক্সেস কি দরকার:** হ্যাঁ, একবার যাচাইয়ের জন্য। সবচেয়ে কম অনুমতি: Neon কনসোলে শুধু প্রজেক্টটি দেখা ও সংযোগের তথ্য (connection string) দেখা। ডাটাবেস মুছে ফেলা বা বদলানোর অনুমতি দরকার নেই।

**ধাপে ধাপে (আপনি নিজে যাচাই করলে):**
১. ব্রাউজারে যান: console.neon.tech — লগইন করুন।
২. আপনার প্রজেক্টটি খুলুন। "Dashboard" এ দেখুন প্রজেক্টটি চালু (Active) কি না।
৩. বাম দিকে "Connection Details" বা "Connect" ক্লিক করুন। "Pooled connection" নির্বাচন করুন (নামে `-pooler.` থাকতে হবে)।
৪. সংযোগের লেখাটি (connection string) কপি করুন — এটি শুধু আপনার কাছে রাখুন, আমাকে পাঠাবেন না।
৫. Cloudflare-এ গিয়ে Worker-এর সিক্রেট হিসেবে `DATABASE_URL` নামে সেটি বসান (১০.১-এর ধাপ ৪ দেখুন)। বসানো হয়ে গেলে শুধু "বসানো হয়েছে" বললেই হবে।

**$০-এ নিরাপদ কি না:** Neon Free — কোনো কার্ড লাগে না; মাসে ১০০ CU-ঘণ্টা ও ১ GB স্টোরেজ ফ্রি। শুরুতে এটাই যথেষ্ট।

**ছাত্রদের তথ্য/ক্রেডেনশিয়াল ঝুঁকি:** সংযোগের লেখায় ডাটাবেসের পাসওয়ার্ড থাকে — এটি কাউকে পাঠাবেন না, শুধু Cloudflare-এর সিক্রেট জায়গায় বসান।

**ব্লকার নাকি ঐচ্ছিক:** **ব্লকার।** ডাটাবেস ছাড়া রেজিস্ট্রেশন, লগইন, যাচাই — কিছুই চলবে না।

### ১০.৩ Supabase — ছাত্রদের আইডি কার্ডের ছবি (ব্লকার — ছবি ছাড়া যাচাই হবে না)

**ড্যাশবোর্ড ছাড়া যাচাই করা হয়েছে:** আপনার প্রজেক্টটি (`uniconnect-storage`) ইন্টারনেটে সাড়া দিচ্ছে — প্রজেক্টটি আছে। কোডে Supabase-এর সংযোগ ঠিকভাবে লেখা হয়েছে (নতুন `sb_secret_` কী, `apikey` হেডারে পাঠানো হয়, কখনো ব্রাউজারে যায় না)।

**যাচাই বাকি:** বাকেটটি (`student-id-images`) আসলেই আছে কি না, প্রাইভেট কি না, ৫ MB সীমা ও JPEG/PNG/WebP সেটিং ঠিক আছে কি না, এবং কোনো খোলা (permissive) নীতি (policy) আছে কি না — দেখা যায়নি। `SUPABASE_SECRET_KEY` এখনো Cloudflare-এ বসানো হয়নি।

**অ্যাক্সেস কি দরকার:** হ্যাঁ, একবার যাচাইয়ের জন্য। সবচেয়ে কম অনুমতি: Supabase ড্যাশবোর্ডে প্রজেক্ট ও Storage বাকেট দেখা। কোনো নীতি বদলানো বা বাকেট মোছার অনুমতি দরকার নেই।

**ধাপে ধাপে (আপনি নিজে যাচাই করলে):**
১. ব্রাউজারে যান: supabase.com/dashboard — লগইন করে `uniconnect-storage` প্রজেক্টটি খুলুন।
২. বাম দিকে "Storage" ক্লিক করুন। `student-id-images` বাকেটটি দেখা যাচ্ছে কি না দেখুন। না থাকলে জানাবেন — বানাবেন না, আগে আমাকে জানান।
৩. বাকেটটি খুলে দেখুন: "Public" বন্ধ (off) আছে কি না — অবশ্যই বন্ধ থাকতে হবে (ছবি কেউ সরাসরি দেখতে পারবে না)।
৪. "Policies" ট্যাবে যান — সেখানে কোনো নীতি (policy) থাকা উচিত নয়। থাকলে আমাকে জানান, মুছবেন না।
৫. বাম দিকে "Settings" → "API" এ যান। "Secret API keys" অংশে নতুন কীটি (`sb_secret_` দিয়ে শুরু) দেখুন। সেটি কপি করে Cloudflare-এ `SUPABASE_SECRET_KEY` নামে সিক্রেট হিসেবে বসান (১০.১-এর ধাপ ৪ দেখুন)। পুরনো `service_role` (JWT) কী ব্যবহার করবেন না।

**$০-এ নিরাপদ কি না:** Supabase Free প্রজেক্ট — ফ্রি। তবে স্টোরেজ ও ডাউনলোডের সীমা ড্যাশবোর্ডে দেখে নিতে হবে (এই অডিটে যাচাই করা হয়নি)।

**ছাত্রদের তথ্য/ক্রেডেনশিয়াল ঝুঁকি:** বাকেট প্রাইভেট থাকলে ছবি কেউ সরাসরি দেখতে পারে না; শুধু লগইন করা ছাত্র (নিজের ছবি) ও অ্যাডমিন দেখতে পারে। সিক্রেট কীটি কাউকে পাঠাবেন না।

**ব্লকার নাকি ঐচ্ছিক:** **ব্লকার।** ছবি সংরক্ষণ ছাড়া আইডি যাচাই হবে না।

### ১০.৪ Gemini — আইডি কার্ড যাচাইয়ের AI (ব্লকার — AI ছাড়া স্বয়ংক্রিয় যাচাই হবে না)

**ড্যাশবোর্ড ছাড়া যাচাই করা হয়েছে:** কোডে Gemini-এর কল ঠিকভাবে লেখা হয়েছে (মডেল `gemini-2.5-flash`, উত্তর যাচাই করা হয়, অনিশ্চিত হলে মানুষের কাছে পাঠানো হয়, কখনো নিজে থেকে বাতিল করে না)।

**যাচাই বাকি:** API কী বানানো হয়নি (আপনি নিজেই জানিয়েছেন)। ফ্রি সীমা (দিনে কতবার কল করা যাবে) AI Studio-তে দেখা যায়নি।

**অ্যাক্সেস কি দরকার:** হ্যাঁ, কী বানাতে হবে। সবচেয়ে কম অনুমতি: Google AI Studio-তে একটি API কী বানানো (শুধু Gemini API-এর জন্য সীমাবদ্ধ করে)।

**ধাপে ধাপে (আপনি নিজে করলে):**
১. ব্রাউজারে যান: aistudio.google.com — আপনার Google অ্যাকাউন্টে লগইন করুন।
২. উপরে বা বাম দিকে "Get API key" / "API keys" ক্লিক করুন।
৩. "Create API key" চাপুন। নতুন কীটি তৈরি হলে সেটি কপি করুন — এটি শুধু আপনার কাছে রাখুন, আমাকে পাঠাবেন না।
৪. একই পাতায় কীটির পাশে "Restrict" বা সেটিং থেকে শুধু "Gemini API"-এর জন্য সীমাবদ্ধ করুন (যদি অপশন থাকে)।
৫. Cloudflare-এ গিয়ে `GEMINI_API_KEY` নামে সিক্রেট হিসেবে বসান (১০.১-এর ধাপ ৪ দেখুন)।
৬. AI Studio-র "Rate limits" পাতায় গিয়ে `gemini-2.5-flash` মডেলের দিনের সীমা দেখে আমাকে জানান।

**$০-এ নিরাপদ কি না:** Gemini Free — কোনো কার্ড লাগে না; সীমা ছাড়ালে কল বন্ধ হয়ে যায় (বিল আসে না), তবে তখন যাচাই মানুষের কাছে যাবে (অ্যাপ ভাঙবে না)।

**ছাত্রদের তথ্য/ক্রেডেনশিয়াল ঝুঁকি:** ছাত্রদের আইডি কার্ডের ছবি Google-এর Gemini-তে পাঠানো হয় — ফ্রি সংস্করণে Google সেই তথ্য তাদের পণ্য উন্নত করতে ব্যবহার করতে পারে। এটি রেজিস্ট্রেশন পাতায় লেখা আছে। আসল ছাত্রের ছবি দিয়ে পরীক্ষা করা যাবে না — শুধু নকল (synthetic) ছবি ব্যবহার করতে হবে।

**ব্লকার নাকি ঐচ্ছিক:** **ব্লকার** (স্বয়ংক্রিয় যাচাইয়ের জন্য)। কী না থাকলে সব আবেদন মানুষের (অ্যাডমিনের) কাছে যাবে — অ্যাপ চলবে, তবে স্বয়ংক্রিয় যাচাই হবে না।

### ১০.৫ ইমেইল — OTP ও অ্যাডমিনের সিদ্ধান্তের মেইল (ব্লকার — ইমেইল ছাড়া OTP যাবে না)

**ড্যাশবোর্ড ছাড়া যাচাই করা হয়েছে:** কোডে ইমেইল পাঠানো ঠিকভাবে লেখা হয়েছে (Resend ও Brevo — দুটোই HTTPS দিয়ে পাঠায়; OTP সরাসরি পাঠানো হয়, অ্যাডমিনের মেইল টেকসই আউটবক্সে থাকে)।

**যাচাই বাকি:** কোনো ইমেইল সেবায় অ্যাকাউন্ট আছে কি না, পাঠানোর ঠিকানা (sender) যাচাই করা হয়েছে কি না, API কী বসানো হয়েছে কি না, এবং ইনবক্সে মেইল আসে কি না — কিছুই যাচাই করা যায়নি। আজ পর্যন্ত কোনো OTP মেইল পাঠানো হয়নি।

**অ্যাক্সেস কি দরকার:** হ্যাঁ, একবার সেটআপের জন্য। সবচেয়ে কম অনুমতি: Resend (প্রথম পছন্দ) বা Brevo-তে অ্যাকাউন্ট খুলে একটি API কী বানানো।

**ধাপে ধাপে — Resend (প্রথম পছন্দ):**
১. ব্রাউজারে যান: resend.com — অ্যাকাউন্ট খুলুন (ফ্রি)।
২. "Domains" এ গিয়ে আপনার ডোমেইন যোগ করুন ও যাচাই করুন (ভেরিফাইড ডোমেইন না থাকলে অন্য কারো কাছে মেইল যাবে না)।
৩. "API Keys" এ গিয়ে "Create API Key" চাপুন — শুধু "Sending access" নির্বাচন করুন। কীটি একবারই দেখাবে — কপি করে রাখুন, আমাকে পাঠাবেন না।
৪. Cloudflare-এ সিক্রেট হিসেবে `RESEND_API_KEY` বসান এবং সাধারণ ভেরিয়েবল হিসেবে `EMAIL_PROVIDER=resend` ও `EMAIL_FROM` (আপনার ভেরিফাইড ঠিকানা, যেমন `noreply@আপনার-ডোমেইন`) বসান।

**ধাপে ধাপে — Brevo (বিকল্প):**
১. ব্রাউজারে যান: app.brevo.com — অ্যাকাউন্ট খুলুন (ফ্রি)।
২. "Settings" → "Senders" এ গিয়ে পাঠানোর ঠিকানা যোগ করুন ও যাচাই করুন।
৩. "Settings" → "API Keys" এ গিয়ে একটি কী বানান। কপি করে রাখুন।
৪. Cloudflare-এ সিক্রেট হিসেবে `BREVO_API_KEY` বসান এবং `EMAIL_PROVIDER=brevo` ও `EMAIL_FROM` বসান।

**$০-এ নিরাপদ কি না:** Resend Free — মাসে ৩,০০০টি মেইল, দিনে সর্বোচ্চ ১০০টি। Brevo Free — দিনে ৩০০টি মেইল। দুটোতেই কার্ড লাগে না। সীমা ছাড়ালে মেইল বন্ধ হয়ে যায় (বিল আসে না)।

**ছাত্রদের তথ্য/ক্রেডেনশিয়াল ঝুঁকি:** মেইলে শুধু OTP কোড ও সিদ্ধান্তের খবর যায় — কোনো পাসওয়ার্ড বা ছবি যায় না। API কীটি কাউকে পাঠাবেন না।

**ব্লকার নাকি ঐচ্ছিক:** **ব্লকার।** ইমেইল ছাড়া OTP যাবে না, তাই পাসওয়ার্ড ভুলে গেলে উদ্ধার ও রেজিস্ট্রেশনের ইমেইল যাচাই চলবে না।

### ১০.৬ অন্যান্য — অ্যাডমিন অ্যাকাউন্ট, Grok, ডোমেইন

**অ্যাডমিন অ্যাকাউন্ট (ব্লকার):** কোডে অ্যাডমিন বানানোর কোনো বোতাম নেই — ইচ্ছাকৃতভাবে, নিরাপত্তার জন্য। ধাপ: (১) প্রথমে সাধারণভাবে রেজিস্ট্রেশন করে লগইন করুন; (২) Neon ডাটাবেসে গিয়ে `admin_roles` টেবিলে আপনার ইউজার আইডি দিয়ে একটি লাইন যোগ করুন (SQL-টি `docs/BACKUP_RECOVERY.md`-এর ৫ নম্বর অংশে লেখা আছে)। এটা না করলে কেউই অ্যাডমিন পাতায় ঢুকতে পারবে না (সবাই 403 পাবে)। ডাটাবেসে সরাসরি লেখার অনুমতি শুধু আপনার থাকবে।

**Grok (গুরুত্বপূর্ণ, ডেপ্লয়ের ব্লকার নয়):** পুরনো Grok লগইনের একটি গোপন কী (client secret) গিটহাবে প্রকাশ হয়ে গেছে। কোড থেকে সরানো হয়েছে, কিন্তু Grok-এর নিজের সার্ভারে সেটি এখনো চালু আছে — সেটি শুধু Grok-এর টিমই বদলাতে পারে। আপনাকে Grok-এর সাপোর্টে লিখতে হবে: "আমাদের `grok_preview` ক্লায়েন্টের সিক্রেট ২০২৬-১১-১৬ থেকে পাবলিক রিপোতে ছিল, দয়া করে সেটি বাতিল করে নতুনটি বসান এবং লগে অস্বাভাবিক ব্যবহার ছিল কি না দেখুন।" এটি না করলে আপনার লাইভ সাইটের কোনো ক্ষতি হবে না (সেই পথটি কোড থেকে সরানো হয়েছে), তবে পুরনো প্রিভিউতে কেউ এটি ব্যবহার করতে পারে।

**কাস্টম ডোমেইন (ঐচ্ছিক):** ডোমেইন না কিনলে সাইটটি `*.workers.dev` ঠিকানায় চলবে — তাতে কাজ চলবে। ডোমেইন কিনতে চাইলে পরে করা যাবে; তখন `BETTER_AUTH_URL` বদলাতে হবে।

---

## 11. Verdict restated

**NOT production-ready.** The code is the strongest it has been: the critical sign-up bypass is fixed and proven fixed, the registration/verification core is wired end-to-end, fabricated data is removed, and 631/631 unit tests pass with 0 ESLint errors. But **no live proof exists for any provider** — no Neon migration, no Supabase round-trip, no Gemini call, no email, no deploy — and **Workers Free cannot serve auth** (Workers Paid, $5/mo, is a hard requirement the owner has not yet approved). A **controlled staging deployment** (synthetic data only, owner-operated, after §9) is safe and is the next step. A public production deployment is not.

---

*End of audit. Report file: `docs/audits/UNICONNECT_PRODUCTION_READINESS_AUDIT_2026-11-28.md` (new, untracked). No commit, push, deploy, cloud change, or secret operation was performed for this audit.*
