# UniConnect — Cloud Migration Status (cloud-readiness checklist)

> Stream 4 (cloud-readiness documentation), 2026-11-28.
> **Nothing in this document is live.** No cloud resource exists yet:
> no Worker deployed, no Neon project, no Supabase storage configured,
> no email provider
> configured, no Gemini key, no admin seeded, no deploy run. No cloud
> credentials exist in this environment. This checklist records the
> honest state of each item as of 2026-11-28 and the exact next step
> for each. Read with `docs/CLOUD_DEPLOYMENT_RUNBOOK.md` (the ordered
> steps that move items from left to right below) and
> `docs/ACCESS_REQUIREMENTS.md` (the prioritised access list).

## The five states

Each item is rated on five independent states. They are **not** a
ladder you climb by assertion — each one needs its own evidence.

| State | Meaning | Evidence required |
| --- | --- | --- |
| **LOCALLY VERIFIED** | The code for this item works on this machine, with local / synthetic dependencies only | Local test / typecheck / build / validation output, recorded with the command and result |
| **CLOUD CONFIGURED** | The real cloud resource exists and the app is pointed at it (secrets set, bindings live) | Provider dashboard shows the resource; `wrangler secret list` shows the secret names; config placeholders gone |
| **SUCCESSFULLY DEPLOYED** | The code is running on the public URL against the cloud resources | A deploy completed from a known commit SHA; the public URL serves the app over HTTPS |
| **LIVE WORKFLOW VERIFIED** | The end-to-end flow was exercised against the live deployment with synthetic data and behaved as designed | Observed live behaviour (health `ok`, synthetic registration → review → approval, inbox receipt of a real email, etc.) |
| **PRODUCTION READY** | The item is proven live **and** its failure modes, quotas, monitoring and recovery are in place for real students | All of the above, plus the item's operational checklist (billing alert, backup cadence, quota runbook) is done |

**Overall status today: LOCALLY VERIFIED (code only). NOT cloud-configured,
NOT deployed, NOT live-verified, NOT production-ready — for every cloud
item below.** The only items that are locally verified are the code paths
themselves; every item that needs a cloud resource is unproven.

## Snapshot of the working copy (2026-11-28)

- Repo: `Mubin-0xC7DFC8C3C4/uniconnect`, branch `main`, HEAD `1ae2b820`
  (2026-11-15). Nothing committed, pushed or deployed since HEAD.
- Working copy: **98 status lines — 34 modified, 62 untracked, 2 deleted.**
  All cloud-readiness work to date is uncommitted.
- Local verification reported for the last round: `tsc --noEmit` exit 0;
  all `src` tests 375/375 pass; migration validation passed;
  production build exit 0. (See "Contradictions and unknowns" below:
  an older snapshot in `docs/DEPLOYMENT_CHECKLIST.md` §5 reports
  different numbers; the figures here are the latest reported.)
- Cloudflare connector: `not_connected`. No Neon / Gemini / Resend
  connector exists. No `.env` or `.dev.vars` file exists.
- `wrangler.jsonc`: ASSETS binding + `[vars]` (`NODE_ENV=production`,
  `SUPABASE_URL`, `SUPABASE_STORAGE_BUCKET`, `STORAGE_DRIVER=supabase` —
  see `docs/SUPABASE_STORAGE.md`); **no `[limits]` block**;
  no deploy script in `package.json` (deploy runs through
  `npm run build`, which is `vite build && npm run db:migrate`).

## Status table

| # | Item | Locally verified | Cloud configured | Successfully deployed | Live workflow verified | Production ready | What is missing | Exact next step |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | **Workers app + public URL** | ✅ Yes — build exit 0; dev server serves the app locally | ❌ No — Cloudflare connector `not_connected`; no Worker exists; no account connected to Muse | ❌ No | ❌ No | ❌ No | Cloudflare account connected; Worker `uniconnect` created; first deploy from a known commit | Runbook (a) and (j): connect Cloudflare account to Muse, create the Worker, deploy, confirm `https://uniconnect.<account>.workers.dev` serves over HTTPS |
| 2 | **Workers Paid plan ($5/mo)** | ✅ Yes — confirmed from Cloudflare's official docs 2026-11-28 (`docs/WORKERS_PAID_CONFIRMATION.md`): Workers Paid Standard, $5.00/mo minimum per account, 10M req/mo + 30M CPU-ms/mo included, 30 s default CPU (5 min max) | ❌ No — **NOT activated, NOT billed.** No payment method added, no dashboard action taken | n/a | ❌ No — no live auth request has run on Paid | ❌ No | Owner decision + activation (payment method on file, then Workers & Pages → Plans → Workers Paid), then a redeploy | Runbook (b): owner activates Paid on explicit go-ahead only; redeploy afterwards so the Worker runs under the new plan |
| 3 | **Neon DB + migrations** | ✅ Yes — migrations 0001–0004 (14 tables) validated locally against throwaway PGLite; code uses the `@neondatabase/serverless` HTTP driver with the pooled endpoint enforced fail-closed | ❌ No — no Neon project exists; no `DATABASE_URL` anywhere | ❌ No | ❌ No | ❌ No | Neon project + pooled `DATABASE_URL` set as a Worker secret; migrations applied by the deploy pipeline; `_migrations` confirmed in the Neon SQL Editor | Runbook (c): create the Neon project (Singapore `ap-southeast-1` unless the owner prefers otherwise), copy the pooled string, set the secret, deploy, verify `_migrations` lists all four files |
| 4 | **Supabase Storage bucket + private access** | ✅ Yes — Supabase storage adapter, signed-URL viewing (900 s TTL), and authenticated admin image view are implemented and tested locally | ❌ No — bucket `student-id-images` exists (owner-confirmed) but `SUPABASE_SECRET_KEY` is not set by the owner yet, so the app is not pointed at it | ❌ No | ❌ No | ❌ No | Owner sets `SUPABASE_SECRET_KEY` as a Worker secret; plain vars (`SUPABASE_URL`, `SUPABASE_STORAGE_BUCKET`, `STORAGE_DRIVER=supabase`) ship in `wrangler.jsonc`; RLS zero-policy + bucket-private verification | Runbook (d): set the secret, verify RLS zero-policy SQL + bucket private, redeploy, verify a synthetic image is stored and NOT publicly reachable |
| 5 | **Email provider + verified sender** | ✅ Yes — Resend and Brevo providers implemented behind a durable `email_outbox` (waitUntil drain + stale-sending reaper); log provider refused in production by code | ❌ No — no provider chosen or configured; no sender verified; no provider key exists | ❌ No | ❌ No | ❌ No | Owner picks **one** provider (Resend first, Brevo second); account created; sender/domain verified; provider key + `EMAIL_FROM` set; **one OTP email confirmed in the inbox** (a provider-accepted message id is not inbox proof) | Runbook (f): create the provider account, verify the sender, set `EMAIL_PROVIDER` / provider key / `EMAIL_FROM`, deploy, request a password-reset OTP for a synthetic account and confirm inbox receipt |
| 6 | **Gemini (ID verification)** | ✅ Yes — Gemini is wired into first registration via the shared runner (same policy all flows, fail-closed to `pending_review` on outage); prompt enriched with the generic MU card layout only; no real student document has been sent | ❌ No — no `GEMINI_API_KEY` exists; no Google Cloud project / AI Studio key | ❌ No | ❌ No | ❌ No | AI Studio API key, restricted to the Gemini API only; set as a Worker secret; free-tier rate limits for `gemini-3.5-flash-lite` confirmed on the AI Studio Rate Limit page (the exact numbers were **not** published in a fetchable table when checked 2026-11-27 — see "Contradictions and unknowns") | Runbook (g): create the key, restrict it, set the secret, submit one synthetic registration and confirm the verification path runs (auto-verify or manual review) |
| 7 | **Better Auth secrets** | ✅ Yes — Better Auth 1.7.7; session pinned 7-day / refresh 1-day; Grok broker federation removed from the production auth path (see item 12) | ❌ No — no `BETTER_AUTH_SECRET` generated; no `BETTER_AUTH_URL` (no public URL exists yet); `.env.example` ships the template default `VITE_AUTH_ENABLED=false` (that file is never deployed — the deploy sets `VITE_AUTH_ENABLED=true`; see `.env.example`) | ❌ No | ❌ No | ❌ No | `openssl rand -base64 32` output set as a Worker secret (once, never in chat/repo); `BETTER_AUTH_URL` + `APP_BASE_URL` set to the deployed URL; `VITE_AUTH_ENABLED=true` | Runbook (e): generate the secret, set it and the URL variables, deploy, verify a synthetic user can sign in and a signed-out visitor is redirected to `/login` |
| 8 | **Admin bootstrap** | ✅ Yes — seed SQL documented (`docs/BACKUP_RECOVERY.md` §5); code only ever *reads* `admin_roles`; no admin sign-up page or API exists | ❌ No — no database exists to seed; no admin account exists | ❌ No | ❌ No | ❌ No | A real admin's personal email (they must register first so a `"user"` row exists); operator runs the seed SQL in the Neon SQL Editor; verify `/admin` loads for that user | Runbook (i): after the first deploy, register the future admin, run the seed, verify the review queue loads |
| 9 | **Health / monitoring** | ✅ Yes — `GET /api/health` is a real public route (`src/routes/api/health.ts`); verified live against the **dev** server (HTTP 503, `status: "degraded"`, DB probe `ok`, no secrets in the body). Only the DB check is ever `verified: true`; storage/email/Gemini/auth report configuration presence only | ❌ No — no live endpoint to monitor; no external uptime pinger configured; no alerting of any kind exists | ❌ No | ❌ No | ❌ No | A live deployment whose health report reads `status: "ok"`; a free external uptime monitor hitting the health URL (P1, owner decision); Supabase usage checked in the dashboard (P1-2) | Runbook (k): after deploy, confirm health `ok`; check Supabase usage in the dashboard; optionally add a free uptime monitor |
| 10 | **Backup / recovery** | ✅ Yes — procedures documented (`docs/BACKUP_RECOVERY.md`): manual `pg_dump` (direct endpoint, never pooled), Neon branching + 6-hour instant restore, Supabase object copy, DB+Supabase treated as one backup unit | ❌ No — no database or bucket exists to back up; no dump has ever been taken; no restore has ever been tested | ❌ No | ❌ No | ❌ No | First `pg_dump` before the first production deploy that includes a migration; a restore test into a scratch Neon branch with a Supabase object round-trip; weekly dump cadence once real students register | Runbook (l): take the pre-deploy dump, and prove the restore procedure on a branch before it is ever needed |
| 11 | **Rate limiting / security headers** | ✅ Yes — app-level rate limiting implemented and tested locally (registration 5/IP/hr + 3/email/hr; OTP verify 20/IP/hr; status token 60/IP/hr; login 10/IP/15min + 5/email/15min; new `/api/auth/$` mount); CSRF on public POSTs; security headers/CSP; oversized-upload size gate before buffering; password cap 128; OTP atomic attempts | ❌ No — not proven under live traffic; Cloudflare WAF rule for login is documented for deploy but not created (no Cloudflare account connected) | ❌ No | ❌ No | ❌ No | Live proof that the limits trigger correctly under real requests; WAF rule created in the Cloudflare dashboard at deploy time | Runbook (k): include negative tests (over-limit registration/OTP attempts) in the live verification sequence; create the WAF rule when the Worker exists — the rule spec is in `docs/SECURITY_FIXES_ROUND2.md` §1 (the old runbook has no WAF step; its sections are lettered (a)–(l), there is no §11). On the Vercel deployment path the equivalent is one Vercel Firewall rate-limit rule — see `docs/REGISTRATION_AUTH_DEPLOYMENT.md` §7; the Cloudflare rules apply only if the owner returns to Workers |
| 12 | **Grok broker removal / secret rotation** | ✅ Yes — Grok removed from production auth: `preview.ts` + `providers.ts` deleted, genericOAuth/broker wiring removed, `/auth/popup` now 410; code warns at startup and ignores any `GROK_*` vars if present | ⚠️ Partial — removal from source is done, but the **shared live-preview client secret is still in git history** (public repo since the initial commit) and the broker at `auth.grok.me` still holds the real Google/X secrets | ❌ No | ❌ No | ❌ No | **Owner action:** contact the Grok team to rotate/revoke the broker-side secrets. Removal from HEAD does **not** purge git history and is NOT sufficient on its own | Owner to contact Grok; Muse cannot do this. Do not set `GROK_*` vars in any deploy environment; remove them if present |
| 13 | **90-day ID-image retention** | ✅ Yes — `purgeExpiredIdImages` exists, is manually invoked only, and has **no** callers outside its tests (no cron, no scheduled job, no import-time trigger); `ID_IMAGE_RETENTION_DAYS = 90` is the code default | ❌ No — policy is **PROPOSED, NOT APPROVED**; no purge has ever run; no automatic deletion is implemented or will be implemented until the owner approves | ❌ No | ❌ No | ❌ No | Owner approval of the 90-day window (or a different one) before any purge is ever run | Owner decision required. No purge runs automatically — ever — until that approval exists |
| 14 | **Cost monitoring** | ✅ Yes — costs confirmed from official docs: Workers Paid $5.00/mo minimum (expected $5.00 flat at launch scale); Neon free ($0, no card); Supabase free project already exists (quotas — confirm in the Supabase dashboard, see `docs/SUPABASE_STORAGE.md`); Resend free 100/day / Brevo free 300/day; Gemini free tier, no card | ❌ No — no billing alert set anywhere; no spend limit set; no provider has a card on file | ❌ No | ❌ No | ❌ No | Cloudflare Spend Management limit/alert (suggested $10–$20 Workers limit + email alert) set the day Paid is enabled | Runbook (b): set the alert at enablement time, not later |
| 15 | **Custom domain (optional)** | n/a — `workers.dev` works for launch; no domain chosen | ❌ No — no domain chosen, no DNS configured | ❌ No | ❌ No | ❌ No | Owner decision on whether a public name is wanted at all | Only if wanted: add the domain in Cloudflare DNS, attach as a Custom Domain, update `BETTER_AUTH_URL` / `APP_BASE_URL`, redeploy, re-run live verification (auth callbacks and email links depend on the exact origin) |

## What is true today (summary)

- **Locally verified:** the application code — typecheck, 375/375 `src`
  tests, migration validation, production build, health endpoint on the
  dev server, rate limiting, security headers, Gemini wiring, Supabase
  storage adapter (R2 adapter code kept, unused), email outbox, admin
  bootstrap SQL, backup procedures
  (as documented steps, never executed).
- **Not cloud-configured:** every cloud resource — Worker, Neon
  project, Supabase storage secret, email provider, Gemini key, Better Auth
  secrets, admin seed, billing alerts, WAF rule, custom domain.
- **Not deployed:** no code has ever run on a public URL.
- **Not live-verified:** no live workflow has ever been exercised —
  no live registration, no live Gemini call, no live email delivery,
  no live admin approval.
- **Not production-ready:** nothing is ready for real students. The
  remaining gates are all owner decisions or owner actions
  (access, billing, retention policy, Grok rotation) plus the
  staged live verification in the runbook.

## Contradictions and unknowns found in the source docs

These were resolved below by stating them as unknown or stale, not by
picking a side silently.

1. **Local test/typecheck numbers differ between docs.**
   `docs/DEPLOYMENT_CHECKLIST.md` §5 (Stream D, 2026-11-28) reports
   `tsc --noEmit` **exit 2, 8 pre-existing errors** and the full `src`
   suite as **302/302**, with `npm test` part 1 at 188/204 (16
   pre-existing failures). The task brief for this pass reports the
   latest round as **tsc exit 0, 375/375 `src` tests, build exit 0**.
   The checklist numbers are an older snapshot, superseded by the
   later round — but they were not re-run in this documentation-only
   pass, so the current figures are **reported, not re-verified
   here**. The next pass that claims local verification should re-run
   the commands and record exact output.
2. **Health endpoint wiring: checklist says unwired, health doc says wired.**
   `docs/DEPLOYMENT_CHECKLIST.md` §7 says the health endpoint "is not
   yet wired to a route". `docs/HEALTH_MONITORING.md` §2 records
   wiring as **DONE 2026-11-28 (Stream C)**: `GET /api/health` is a
   real route, verified live on the dev server. The health doc is the
   later record and is taken as current; the checklist §7 is stale
   on this point.
3. **Workers Paid: "not required" vs "required".**
   `docs/FREE_TIER_AND_DEPLOYMENT.md` and `docs/ACCESS_REQUIREMENTS.md`
   (P0-2) say Workers Paid is opt-in and "NOT required". That was
   written before the compatibility finding. `docs/WORKERS_COMPATIBILITY.md`
   + `docs/WORKERS_PAID_CONFIRMATION.md` establish that scrypt hashing
   (63–117 ms locally) runs **5–12× over the 10 ms Free CPU budget**,
   so registration/login/password-reset cannot succeed on Free.
   Resolution: Workers Paid ($5/mo) is **effectively required** for
   any deployment with real auth; the free-tier doc's "not required"
   is superseded. The owner has not yet confirmed activation.
4. **Gemini free-tier numbers: unknown.**
   `docs/FREE_TIER_AND_DEPLOYMENT.md` and `docs/ACCESS_REQUIREMENTS.md`
   (P0-6) both state the exact free-tier limits for
   `gemini-3.5-flash-lite` were **not published in a fetchable table**
   when checked 2026-11-27 and must be confirmed on the AI Studio
   Rate Limit page before launch. Third-party figures (15 RPM /
   250,000 TPM / 500 RPD) are stale and not relied on. Treated as
   **unknown** in this checklist.
5. **Resend card requirement: unknown.**
   `docs/ACCESS_REQUIREMENTS.md` (P0-5) states the Resend free-plan
   card requirement is **unconfirmed on Resend's pricing page** —
   confirm in the dashboard at signup. Treated as unknown.
6. **R2 payment method at enable: SUPERSEDED — R2 is no longer the
   storage plan.** This item recorded unresolved wording about an R2
   enablement checkout. Supabase Storage replaced R2 (see row 4 and
   `docs/SUPABASE_STORAGE.md`): no R2 enablement, bucket, token or
   payment-method step exists any more, so the question is moot. Kept
   here only as a historical note; do not act on it.
7. **"No deploy script yet" — clarified, not a blocker.**
   `package.json` has no `deploy` script, but `npm run build` is
   `vite build && npm run db:migrate`, so the deploy pipeline is
   build → migrate → deploy. The missing piece is the *deployment
   command itself* (Workers Builds via GitHub, or `wrangler deploy`
   from a checked-out copy) — that is chosen at runbook §2.
8. **Known live-behaviour risks carried forward (not verified live):**
   login rate limiting has no Cloudflare WAF rule yet; `src/lib/db.ts`
   creates a `pg` Pool with no explicit limits and Better Auth creates
   a second Pool, so connection fan-out against Neon's free-tier
   connection limit is a known risk (pooled endpoint required as
   mitigation); the outbox stale-sending reaper has no cron — it
   relies on `waitUntil` plumbing. All three are documented in the
   source docs and none has been proven under live load.

## Sources

- `docs/DEPLOYMENT_CHECKLIST.md`, `docs/WORKERS_PAID_CONFIRMATION.md`,
  `docs/ACCESS_REQUIREMENTS.md`, `docs/BACKUP_RECOVERY.md`,
  `docs/HEALTH_MONITORING.md`, `docs/FREE_TIER_AND_DEPLOYMENT.md`
- `.env.example`, `wrangler.jsonc`, `package.json`
- Working-copy state: `git status --short` (98 lines: 34 modified,
  62 untracked, 2 deleted), HEAD `1ae2b820`
- Companion doc: `docs/CLOUD_DEPLOYMENT_RUNBOOK.md`
