# UniConnect — Deployment Checklist

> Stream D, 2026-11-28. Read with `docs/FREE_TIER_AND_DEPLOYMENT.md`
> (free-tier limits, quota-exhaustion runbook) and
> `docs/ACCESS_REQUIREMENTS.md` (the prioritised list of accounts, keys
> and exact setup steps — nothing here can be done until those items
> exist). Nothing in this checklist has been verified against a live
> deployment: no live database, email, Gemini, R2 or Cloudflare run has
> been performed, and no credentials exist in this environment.
>
> Rules that bind every deployment step: no commit, push, merge or
> deploy without the owner's explicit authorisation for that action;
> no destructive database operation without explicit authorisation;
> synthetic test data only — never a real student's documents or
> personal data — until the owner approves a real-data test.

## 0. Preconditions (all must be true before step 1)

- [ ] All items in `docs/ACCESS_REQUIREMENTS.md` P0 are configured
      (Neon `DATABASE_URL`, Cloudflare Worker + R2 bucket, Better Auth
      secrets, email provider + verified sender, `GEMINI_API_KEY`).
- [ ] `wrangler.jsonc` `bucket_name` is the real R2 bucket name — the
      `REPLACE-ME-uniconnect-id-images` placeholder is gone.
- [ ] Working tree state is known: `git status --short` reviewed;
      uncommitted work is intentional, not accidental.
- [ ] `node scripts/validate-migrations.mjs` passes locally
      (applies `migrations/*.sql` to a throwaway in-memory PGLite —
      never a live DB).
- [ ] `./node_modules/.bin/tsc --noEmit --ignoreDeprecations 5.0`
      passes; `node --experimental-strip-types --test` over `src`
      test files passes (see §5 for the exact commands and the
      known pre-existing failures to separate from new ones).

## 1. Production environment configuration

Set these as **Cloudflare Worker secrets / variables** (dashboard:
Worker → Settings → Variables and Secrets; or `wrangler secret put
<NAME>`). Never in git, never in a bundle, never in a log, never in
chat. `VITE_*` values are build-time flags — they reach the browser,
so they must never hold a secret.

| Name | Kind | Value / source |
| --- | --- | --- |
| `DATABASE_URL` | Worker secret | Neon **pooled** connection string (`…-pooler.…`, `sslmode=require`). See ACCESS_REQUIREMENTS §1. |
| `BETTER_AUTH_SECRET` | Worker secret | `openssl rand -base64 32` output, generated once, stored only in the Worker. Rotating it invalidates all sessions. |
| `BETTER_AUTH_URL` | Worker variable | Public app URL, e.g. `https://uniconnect.<account>.workers.dev` or the custom domain. No trailing slash. |
| `APP_BASE_URL` | Worker variable (optional) | Same public URL; used for links inside emails. Falls back to `BETTER_AUTH_URL`. |
| `VITE_AUTH_ENABLED` | Build variable | `true` for any deployment with real users. |
| `VITE_DEMO_DATA` | Build variable | `false` (unset also defaults off in production builds). Never `true` with real students. |
| `GEMINI_API_KEY` | Worker secret | Google AI Studio key (see ACCESS_REQUIREMENTS §5). |
| `EMAIL_PROVIDER` | Worker variable | `resend` **or** `brevo` (never `log` in production — the app refuses it). |
| `EMAIL_FROM` | Worker variable | Verified sender, e.g. `UniConnect <noreply@<verified-domain>>`. |
| `RESEND_API_KEY` | Worker secret | Only when `EMAIL_PROVIDER=resend`. Sending-access scope. |
| `BREVO_API_KEY` | Worker secret | Only when `EMAIL_PROVIDER=brevo`. v3 API key. |
| `STORAGE_DRIVER` | Worker variable | `r2` (production). `local` is refused in production by the code. |
| `R2_ACCOUNT_ID` | Worker secret | Cloudflare account ID (also the R2 endpoint host). |
| `R2_ACCESS_KEY_ID` | Worker secret | R2 API token access key (Object Read & Write, scoped to the one bucket). |
| `R2_SECRET_ACCESS_KEY` | Worker secret | R2 API token secret (shown once at creation). |
| `R2_BUCKET_NAME` | Worker variable | Must equal the bucket name in `wrangler.jsonc`. |
| `GROK_AUTH_ISSUER` / `GROK_AUTH_CLIENT_ID` / `GROK_AUTH_CLIENT_SECRET` | **DO NOT SET — REMOVED 2026-11-28** | Grok auth broker federation was removed from the production auth path by owner decision (`docs/GROK_REMOVAL.md`). If any of these vars are still set in the deploy environment, the code now warns at startup and ignores them — remove them from the deploy environment. The shared preview client secret must still be rotated broker-side by the Grok team (it remains in git history). |

Verify after setting (dashboard only — never print values):
`wrangler secret list` shows each secret name present; the app's
health check (§4) reports every service `configured` (never `ok`
for unprobed services — see `docs/HEALTH_MONITORING.md`).

## 2. Secret management

- Secrets live in **exactly one place**: the Cloudflare Worker
  secrets store. No second copy in the repo, in `.env`, in a doc, in
  chat, in a screenshot, or in a CI log.
- `.env` is gitignored and local-only; `.env.example` holds names and
  blanks, never values.
- Rotation: `BETTER_AUTH_SECRET` rotation invalidates all sessions
  (users sign in again); `DATABASE_URL` rotation (Neon password reset)
  needs a Worker secret update + redeploy; email/Gemini/R2 key
  rotation is a secret update + redeploy. After any rotation, run the
  post-deployment verification (§6) for the affected service.
- If a secret is ever pasted anywhere it should not be (chat, issue,
  log), treat it as compromised: revoke it at the provider and rotate
  immediately; do not just delete the message.
- Least privilege: Resend key = Sending access only; R2 token =
  Object Read & Write scoped to the single ID-images bucket; Brevo
  v3 keys are account-wide (no scoping exists) — treat a Brevo key as
  full account access and guard it accordingly.

## 3. Build verification (local, before any deploy)

```bash
# Typecheck (the --ignoreDeprecations 5.0 flag is required: the
# installed TS 5.7 warns on the project's TS 5.0-era flags otherwise).
./node_modules/.bin/tsc --noEmit --ignoreDeprecations 5.0

# Migration validation — throwaway in-memory PGLite, never a live DB.
node scripts/validate-migrations.mjs

# Unit tests over src (the project's own `npm test` also runs
# scripts/**/*.test.mjs; report its two parts separately — see §5).
# The glob covers every src test file:
node --experimental-strip-types --test 'src/**/*.test.ts'

# Production build (runs vite build; the deploy build then runs
# `npm run db:migrate` — locally, migrate FAILS CLOSED without
# DATABASE_URL (Wave 1 fix 3), so this stays offline unless the URL is
# set or the skip is explicitly opted into with MIGRATE_SKIP=1).
node scripts/with-app-env.mjs vite build

# Remove build artefacts afterwards; they are not committed.
rm -rf .output/ .wrangler/
```

Do not deploy if any of these fail. A failing migration validation
is a deployment blocker, not a warning: a bad migration applied to
Neon cannot be un-applied by re-deploying.

## 4. Migration preparation order

Migrations apply in filename order, each in its own transaction,
recorded by basename in `_migrations`, never re-run
(`scripts/migrate.mjs`, invoked by `npm run build` after `vite
build`). The order is load-bearing:

1. `migrations/0001_auth.sql` — Better Auth identity tables
   (`"user"`, `"session"`, `"account"`, `"verification"`). Must be
   first: 0002's foreign keys reference `"user"`.
2. `migrations/0002_registration.sql` — `student_profiles`,
   `verification_requests`, `id_documents`, `otp_codes`,
   `admin_reviews`, `admin_roles`, `audit_logs`.
3. `migrations/0003_email_outbox.sql` — `email_outbox` (+ index
   supporting the retention scan).
4. `migrations/0004_verification_status_tokens.sql` —
   `verification_status_tokens`.
5. `migrations/0005_indexes.sql` — hot-path indexes
   (`verification_requests(user_id, submitted_at)`,
   `"user"(lower(email))`).

**`DATABASE_URL` must be present in the BUILD environment for
`npm run deploy`, not only as a Worker secret** (see the runbook
§(h)): `npm run build` runs `db:migrate` after `vite build`, and a
Worker secret is not visible at build time. `migrate.mjs` fails
closed (non-zero exit) without `DATABASE_URL` unless the deployer
explicitly opts out with `--allow-skip` / `MIGRATE_SKIP=1` (local /
preview only). Export the Neon pooled `DATABASE_URL` in the shell /
CI environment that runs the deploy; set the Worker secret as well
for runtime.

Rules (see `docs/BACKUP_RECOVERY.md` for the safety findings):

- **Never rename, edit or delete a migration file after it has been
  applied anywhere.** A rename re-applies the file under its new name
  (recorded by basename) — on a live DB that can fail or double-apply.
  Schema changes go in a NEW numbered file.
- **Never edit `migrations/auth/0001_auth.sql` and
  `migrations/0001_auth.sql` apart** — the validator requires them
  byte-identical. Prefer editing neither: they are Better Auth CLI
  output.
- New migrations must be `CREATE TABLE IF NOT EXISTS` /
  `CREATE INDEX IF NOT EXISTS` and re-runnable (the validator applies
  everything twice). Keep each file's statements in FK order
  (parents before children).
- `npm run build` runs migrations at deploy time against
  `DATABASE_URL` from the BUILD environment (see above). If a migration fails, the build fails and nothing
  deploys — that is the safe outcome. Fix the file locally,
  re-validate, and redeploy; never hand-edit the live database to
  "make it match".
- If the deploy pipeline ever changes so `db:migrate` no longer runs
  (e.g. a direct `wrangler deploy`), migrations silently never apply:
  the app would start against an empty schema. Any pipeline change
  must re-verify that migrations run.
- Before the first production deploy, confirm in the Neon SQL Editor
  that `_migrations` lists all five files after deploy.

## 5. Test / verification commands and known pre-existing failures

Run the commands in §3 and record exact output. Results re-measured
2026-11-28 in the G4–G9 pass (coordinator re-run, local, no live
services); the earlier Stream D figures are superseded where a bullet
says so:

- **Typecheck:** plain `npx tsc --noEmit` → **exit 0, zero
  errors** (the earlier TS5103 failure is gone — the follow-up pass
  changed the committed `tsconfig.json` `"ignoreDeprecations"` from
  `"6.0"` to `"5.0"`, the only value TS 5.9.3 accepts; the
  `./node_modules/.bin/tsc --noEmit --ignoreDeprecations 5.0` form
  also exits 0 with byte-identical output).
- **Full `src` suite:** `node --experimental-strip-types --test
  $(find src -name "*.test.ts" | sort)` → **435 tests, 122 suites,
  435 pass, 0 fail,** exit 0. Includes the new fail-closed
  (G4/G5/G7), pooled-endpoint (G6), recovery-guard (G8), and
  opportunistic-drain (G9) suites.
- **`npm test`, part 1 (scripts):** `node --test
  'scripts/**/*.test.mjs'` → **204 tests, 196 pass, 8 fail,**
  exit 1. The 8 remaining failures are the documented pre-existing
  template-guard tests, Group A (4: `brand-check` / `write-atomic`
  reading `.grok/skills/og/` files that never existed in this repo)
  and Group B (4: `with-app-env` / `check-auth-invariant` expecting
  `.grok/app-env.json` with auth off — creating it would turn auth
  off, a regression); see `docs/TOOLING_AUDIT.md` §3.2. Retiring
  these tests or restoring the fixtures is an owner decision.
  Because `npm test` joins the parts with `&&`, part 1's failure
  short-circuits part 2 — `npm test` as a whole exits 1 even though
  the product tests pass.
- **`npm test`, part 2 (listed src files, run directly):** not
  re-run separately in this pass — the full `src` suite run above
  (435/435) supersedes it; the last direct part-2 run was 72/72 in
  the follow-up pass.
- **Production build:** `node scripts/with-app-env.mjs vite build`
  → **exit 0, built in 1.81 s** (re-measured in the G4–G9 pass).
  Two environment notes: (a) the literal command fails with
  `spawn vite ENOENT` when run outside npm, because the wrapper
  spawns `vite` from `PATH` — run it with `node_modules/.bin` on
  `PATH` (exactly what `npm run build` does); (b) the build emits
  pre-existing warnings (Radix `"use client"` directive; Nitro
  overriding the wrangler `main` / `assets` config). `DATABASE_URL`
  was unset during the build, so no migration ran — the `db:migrate`
  step of `npm run build` only runs when it is set. Build artefacts
  (`.output/`, `.wrangler/`) were removed afterwards.

## 6. Domain / HTTPS checklist

- [ ] Default Workers address works first:
      `https://uniconnect.<account>.workers.dev` serves the app over
      HTTPS (Cloudflare terminates TLS; no certificate work needed).
- [ ] If a custom domain is wanted (optional, not required for
      launch): add the domain in Cloudflare DNS, set the Worker route
      (or Custom Domain on the Worker), and update `BETTER_AUTH_URL`
      and `APP_BASE_URL` to the custom origin — then re-run the
      post-deployment checks, because Better Auth callbacks and email
      links depend on that exact origin.
- [ ] `BETTER_AUTH_URL` has no trailing slash and uses `https://`.
- [ ] No mixed-content: the app serves no `http://` assets.

## 7. Health checks and monitoring (free tier only)

- Health endpoint: `src/lib/health.server.ts` + `src/lib/health.functions.ts`
  (`getHealth`, GET, public — safe because the report carries no
  secrets). Full design in `docs/HEALTH_MONITORING.md`. It is
  **wired to a real route**: `GET /api/health`
  (`src/routes/api/health.ts`), `Cache-Control: no-store`, verified
  live on the dev server 2026-11-28 (HTTP 503, `status: "degraded"`
  — correct in dev with nothing configured — database
  `verified: true` via a live `select 1` probe, all other checks
  `verified: false`, no secrets in the body). The health route also
  triggers the opportunistic outbox drain (G9,
  `docs/OUTBOX_LIFECYCLE.md` §7) — at most one drain attempt per
  5 min per process, non-blocking, never affecting the response.
- Before calling the deployment healthy, check all of:
  - Health report `status` is `ok` (DB probe `ok`; all services
    `configured`). `degraded` means a service is unconfigured — fix
    the config, do not ship degraded.
  - Neon console → Monitoring: compute awake, storage well under
    1 GB, no suspended state.
  - Cloudflare Worker → Metrics: requests serving, error rate ~0,
    no Error 1027 (quota) or 1101 (CPU) spikes.
  - `email_outbox` depth is 0 or draining (`select status,
    count(*) from email_outbox group by status;` — `failed` rows
    need an operator, see the outbox section of
    `docs/BACKUP_RECOVERY.md`).
- There is **no paid monitoring service** and none is required. The
  free-tier monitoring stack is: the health check, the Neon console
  Monitoring page, the Cloudflare Worker Metrics tab, and the
  `email_outbox` / `audit_logs` tables. Set the Cloudflare billing
  alert the day R2 is enabled (R2 is the only service that can bill
  above its free tier once a payment method is on file).

## 8. Rollback procedures

### Rolling back uncommitted (local) changes

- `git status --short` first. Discard a single file only with an
  explicit decision: `git checkout -- <file>` (tracked, modified) or
  `git clean -f <untracked-file>` (untracked). Never `git clean -fdx`
  or `git reset --hard` without naming exactly what is being thrown
  away — the working copy holds uncommitted, unpushed work from
  several streams.
- The safe "undo" for local work is a commit of the known-good state
  first (owner-authorised), so the work can be recovered.

### Rolling back a deployed change

- **Code rollback:** redeploy the previous known-good commit (or
  `git revert` the faulty commit, then deploy through the normal
  pipeline so migrations and build run again). There is no
  "un-deploy" button that restores the old bundle without a deploy.
- **Config rollback:** restore the previous Worker secret/variable
  value in the dashboard and redeploy (build-time `VITE_*` flags
  only take effect on a new build/deploy; Worker secrets take effect
  on the next request after the Worker restarts).
- **What a rollback does NOT undo — do not expect it to:**
  - **Applied migrations.** A rollback never drops tables or columns.
    If a deployed migration must be reversed, write a NEW migration
    that undoes it (e.g. `DROP INDEX IF EXISTS …`, `ALTER TABLE …
    DROP COLUMN IF EXISTS …`) and deploy that. Never hand-drop
    objects on the live database.
  - **Sent emails.** An approval/rejection/OTP email already
    delivered cannot be recalled. If a bad decision email went out,
    the remedy is a follow-up email + an admin decision correction,
    recorded in `audit_logs`.
  - **Admin decisions.** Approving/rejecting an application is a
    database fact with an audit row. Correct it with a new decision
    (and a new audit row), never by editing or deleting the old rows.
  - **Deleted ID images.** A retention purge is irreversible; there
    is no rollback for purged bytes (see `docs/BACKUP_RECOVERY.md`).
  - **Issued sessions.** Rotating `BETTER_AUTH_SECRET` invalidates
    all sessions — that is the only session "rollback", and it signs
    everyone out.

## 9. Deployment safety

- Deploy to staging/preview first when one exists; production deploys
  go through the same `npm run build` pipeline (build → migrate →
  deploy), never a manual `wrangler deploy` that skips migrations.
- Deploy during a quiet window; registrations in flight during a
  deploy either complete against the old code or retry against the
  new — the registration flow is transactional server-side, but a
  deploy mid-OTP-entry can confuse a user; prefer low-traffic times.
- Never deploy with `VITE_DEMO_DATA=true`, `EMAIL_PROVIDER=log`, or
  `STORAGE_DRIVER=local`.
- Never deploy while a migration validation failure is open.
- After deploy, keep the previous commit SHA noted (rollback target)
  until post-deployment verification passes.

## 10. Post-deployment verification checklist

Run in order; every box must pass before real students are invited.
Use synthetic test identities only.

- [ ] Site loads over HTTPS; no seed/demo student, course, notice or
      transcript appears anywhere (`VITE_DEMO_DATA=false`).
- [ ] Health report `status: "ok"` (see §7).
- [ ] Neon `_migrations` lists `0001_auth.sql`,
      `0002_registration.sql`, `0003_email_outbox.sql`,
      `0004_verification_status_tokens.sql`.
- [ ] Register a synthetic test student (front + back synthetic ID
      images): registration succeeds, status page shows
      `pending_review` via the status token.
- [ ] Gemini path: the test registration reaches auto-verify or
      manual review (never a claimed success before the backend
      confirms it). If Gemini 429s, the request waits for an admin
      decision — that is the designed behaviour.
- [ ] Email path: request a password-reset OTP for the test account
      and confirm it **arrives in the inbox** (a provider-accepted
      message id is not inbox proof). Confirm the OTP verifies.
- [ ] Admin path: sign in as the bootstrapped admin (see
      `docs/BACKUP_RECOVERY.md` §5 / ACCESS_REQUIREMENTS §6), see the
      test application in the review queue, approve it, confirm the
      approval email arrives and the student can sign in.
- [ ] Reject a second synthetic application; confirm the rejection
      email arrives and the resubmit flow works (`/verification` →
      resubmit → new request, old decision kept).
- [ ] Outbox drain: `email_outbox` has no `failed` rows after the
      checks; the admin "Send queued emails" action works.
- [ ] R2: the test ID images exist under the bucket (dashboard
      object list) and are NOT publicly accessible (no public URL
      serves them; admin image view works through the authenticated
      path only).
- [ ] Retention: owner has approved (or changed) the 90-day ID-image
      window before any purge is run. No purge runs automatically.
- [ ] Billing alert set in Cloudflare (R2); no other provider has a
      card on file without owner approval.
