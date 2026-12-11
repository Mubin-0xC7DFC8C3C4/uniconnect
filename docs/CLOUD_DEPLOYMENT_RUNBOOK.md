# UniConnect — Cloud Deployment Runbook

> Stream 4 (cloud-readiness documentation), 2026-11-28.
>
> **NO STEP IN THIS RUNBOOK HAS BEEN EXECUTED YET.** Nothing below
> has been done: no Cloudflare account is connected to Muse, no
> email provider is configured, no Gemini key exists, no Supabase
> secret key has been set, no migration has been applied to a live
> database, no admin has been seeded, no deploy has run, and no live
> verification has happened. (Owner-completed 2026-11-28: the
> `uniconnect` Worker exists, the Neon project exists with
> `DATABASE_URL` set, and the Supabase project `uniconnect-storage`
> with private bucket `student-id-images` exists.) This runbook is ordered steps only, to be executed
> once access exists, with the owner's explicit authorisation for
> each action that needs it (deploy, billing, any destructive step).
>
> **Rules that bind every step:** no commit, push, merge or deploy
> without the owner's explicit authorisation for that action; no
> billing activation, credential rotation, data deletion or
> live-domain change without specific approval; **synthetic test
> identities and synthetic test images only** — never a real
> student's documents or personal data, and never upload a real
> student ID card to Gemini, until the owner approves a real-data
> test. No secret value is reproduced anywhere in this document.
> Use the placeholders already in the repo (e.g.
> `REPLACE-ME-uniconnect-id-images`) where a real value is needed.

## Preconditions (all must be true before step 1)

- [ ] Working copy state is known: `git status --short` reviewed;
      uncommitted work is intentional (HEAD `1ae2b820`, 98 status
      lines at the time of writing — re-check on the day).
- [ ] `node scripts/validate-migrations.mjs` passes locally
      (throwaway in-memory PGLite — never a live DB).
- [ ] `./node_modules/.bin/tsc --noEmit --ignoreDeprecations 5.0`
      passes; `node --experimental-strip-types --test 'src/**/*.test.ts'`
      passes; `node scripts/with-app-env.mjs vite build` passes.
      (Known pre-existing failures are recorded in
      `docs/DEPLOYMENT_CHECKLIST.md` §5 — separate them from new ones.)
- [ ] Every P0 item in `docs/ACCESS_REQUIREMENTS.md` has an owner
      decision (Neon, Cloudflare, Supabase, Better Auth, email provider,
      Gemini, admin email). Decisions that are still open on the day:
      Workers Paid activation, email provider
      choice (Resend first / Brevo second), 90-day retention policy,
      Grok broker-side rotation.
- [ ] Current status is recorded in `docs/CLOUD_MIGRATION_STATUS.md`
      before the first step, so the runbook's progress can be checked
      against it.

---

## Phase A — Access and accounts

### (a) Connect the Cloudflare account to Muse

1. Owner authorises the Cloudflare connector in Muse (connection
   `custom.render` is the Render connector — Cloudflare is a
   **separate** connection; do not confuse the two).
2. Verify the connection status reads connected and the correct
   account is selected (the account that will own the UniConnect
   Worker — Workers Paid is **per account**).
3. **Stop condition:** if the connector cannot be connected, no
   Cloudflare step below can be done by Muse. The owner can still
   perform the dashboard steps themselves; record which path was
   taken.

### (b) Confirm Workers Paid — owner decision, then activation

> Why Paid is effectively required: scrypt hashing (63–117 ms
> locally) runs 5–12× over the 10 ms Free CPU budget, so
> registration, login and password-reset cannot succeed on Free.
> See `docs/WORKERS_PAID_CONFIRMATION.md`. The owner has **not**
> yet confirmed activation.

1. Owner confirms: activate Workers Paid ($5.00/month minimum per
   account, 10M requests/month + 30M CPU-ms/month included,
   30 s default CPU). **No billing activation without this explicit
   confirmation.**
2. Owner adds a payment method first if none is on file:
   Cloudflare dashboard → Manage Account → Billing → Payment info.
   Only a Super Administrator (or a member with billing permissions)
   can do this.
3. Owner enables Workers Paid: dashboard → Workers & Pages →
   Plans → choose **Workers Paid** and confirm. Verify the plan
   shows as **Paid** on Workers & Pages. The billing date becomes
   the activation day; the included-usage month resets on that date.
4. Immediately set cost controls: Billing → Spend Management →
   Workers row → set a monthly spending limit (suggested $10–$20)
   **plus** a notification email (alerts fire at 80% and 100%).
   Note the trade-off: a tripped limit pauses the Worker's dynamic
   paths until the owner acts.
5. **Redeploy the Worker afterwards** (see step (j)): a Worker
   upgraded to Paid may still hit Free limits until redeployed.
6. No `wrangler.jsonc` change is needed for the default 30 s CPU
   limit — there is intentionally **no `[limits]` block**, and none
   should be added now.

---

## Phase B — Data and storage

### (c) Create the Neon project + pooled `DATABASE_URL`

1. Owner signs in at https://console.neon.tech (create an account
   if needed — email or GitHub).
2. **New Project**: name `uniconnect`; region closest to the users
   (Singapore `ap-southeast-1` is the nearest Neon region to
   Bangladesh — pick it unless the owner prefers otherwise);
   Postgres version default; create.
3. Project → **Connect**: branch `main`, database `neondb`
   (defaults), role owner. Toggle **Connection pooling ON** and
   copy the pooled string. Confirm it contains `-pooler.` in the
   hostname and `sslmode=require`; add `?sslmode=require` if missing.
4. Set it as the Cloudflare Worker secret named exactly
   `DATABASE_URL` (dashboard: Worker → Settings → Variables and
   Secrets, or `wrangler secret put DATABASE_URL`). **Never paste
   it in chat, a doc, or the repo.**
5. Free-tier limits to respect: 100 CU-hours/month, 1 GB storage
   per project, 5 GB egress/month, 10 branches, 6-hour
   instant-restore history. No card required. When CU-hours or
   egress run out, compute suspends until the next billing period —
   the app cannot reach the DB at all.

### (d) Supabase Storage — bucket already exists; set the secret + verify

> Storage plan change (2026-11-28): **Supabase Storage is the storage
> plan; the earlier R2 plan is superseded.** No R2 bucket is created,
> no R2 API token is needed, and the invalid `r2_buckets` placeholder
> block in `wrangler.jsonc` is being removed in this pass
> (owner-approved). The R2 adapter code stays in
> `src/lib/storage.server.ts` (unused). Full record:
> `docs/SUPABASE_STORAGE.md`.

1. **Bucket already exists (owner-confirmed) — do not create another.**
   Supabase project `uniconnect-storage`
   (`https://bvpejiepcxbmapgjyoyu.supabase.co`), bucket
   `student-id-images`, private, 30 MB maximum,
   JPEG/PNG/WebP + PDF (`application/pdf`). The bucket is shared by
   ID images and by routine/result PDFs — PDF uploads are rejected
   with HTTP 400 (`invalid_mime_type`) when PDF is not in the
   allowed list (fixed 2026-12-11).
   Confirm in the Supabase dashboard (Storage → `student-id-images`)
   that the bucket exists and is private before proceeding.
2. **Set the secret — owner only.** In the Cloudflare dashboard
   (Worker → Settings → Variables and Secrets) or with
   `wrangler secret put SUPABASE_SECRET_KEY`, set the Worker secret
   named exactly `SUPABASE_SECRET_KEY` to the project's new-format
   secret key. **Never paste it in chat, a doc, or the repo, and never
   log it, even partially.** Do not set the old name
   `SUPABASE_SERVICE_ROLE_KEY`, and do not use any anon/publishable
   key anywhere.
3. **Plain variables ship in `wrangler.jsonc` `[vars]`** (not secrets):
   `SUPABASE_URL=https://bvpejiepcxbmapgjyoyu.supabase.co`,
   `SUPABASE_STORAGE_BUCKET=student-id-images`,
   `STORAGE_DRIVER=supabase`. Verify they are present with those
   exact names and values before deploying.
4. **Verify RLS state + bucket privacy (read-only SQL in the Supabase
   SQL Editor):**
   ```sql
   select policyname, roles, cmd from pg_policies
   where schemaname = 'storage' and tablename = 'objects';
   -- expect zero rows: ZERO permissive policies on storage.objects
   select id, public from storage.buckets where id = 'student-id-images';
   -- expect public = false
   ```
   Do NOT create an `auth.uid()`-based policy — the app does not use
   Supabase Auth; ownership is enforced in Neon, not Supabase.
   `service_role` (which the secret key maps to) bypasses RLS.
5. **Auth rule (verified, official Supabase API-keys docs):** the new
   secret key is an opaque string, NOT a JWT. It is sent on the
   `apikey` header ONLY — **never** as `Authorization: Bearer`.
   No `Authorization` header is sent on Storage calls at all.
6. Redeploy after the secret is set (step (j)) — the secret only
   takes effect on a new deploy.
7. **Synthetic round-trip (staging):** register a synthetic student
   with synthetic ID images; confirm the objects appear under
   `id-documents/<userId>/<requestId>/<side>` in the Supabase
   dashboard object list and are NOT publicly reachable; then delete
   the test objects. Also run the anon-key negative test and the
   signed-URL expiry check in `docs/SUPABASE_STORAGE.md`.

---

## Phase C — Secrets and configuration

### (e) Set all Worker secrets by exact name

Set these in the Cloudflare dashboard (Worker → Settings →
Variables and Secrets) or with `wrangler secret put <NAME>`.
Never in git, never in a bundle, never in a log, never in chat.
`VITE_*` values are build-time flags — they reach the browser, so
they must never hold a secret. Verify afterwards with
`wrangler secret list` (names only — never print values).

| Name | Kind | Source |
| --- | --- | --- |
| `DATABASE_URL` | Secret | Step (c) — Neon pooled string |
| `BETTER_AUTH_SECRET` | Secret | Step (f) — `openssl rand -base64 32`, generated once |
| `BETTER_AUTH_URL` | Variable | Public app URL, no trailing slash, `https://` |
| `APP_BASE_URL` | Variable (optional) | Same public URL; used for links inside emails; falls back to `BETTER_AUTH_URL` |
| `VITE_AUTH_ENABLED` | Build variable | `true` for any deployment with real users |
| `VITE_DEMO_DATA` | Build variable | `false` (unset also defaults off in production builds). **Never `true` with real students** |
| `GEMINI_API_KEY` | Secret | Step (g) — Google AI Studio key |
| `EMAIL_PROVIDER` | Variable | `resend` **or** `brevo` (never `log` in production — the app refuses it) |
| `EMAIL_FROM` | Variable | Verified sender, e.g. `UniConnect <noreply@<verified-domain>>` |
| `RESEND_API_KEY` | Secret | Only when `EMAIL_PROVIDER=resend`. Sending-access scope only |
| `BREVO_API_KEY` | Secret | Only when `EMAIL_PROVIDER=brevo`. v3 API key (account-wide — no scoping exists; guard it like a password) |
| `STORAGE_DRIVER` | Variable | `supabase` (production) |
| `SUPABASE_URL` | Variable | Step (d) — `https://bvpejiepcxbmapgjyoyu.supabase.co` |
| `SUPABASE_STORAGE_BUCKET` | Variable | Step (d) — `student-id-images` |
| `SUPABASE_SECRET_KEY` | Secret | Step (d) — owner-set; new-format secret key; `apikey` header only, never `Authorization: Bearer` |

**Do NOT set:** `GROK_AUTH_ISSUER`, `GROK_AUTH_CLIENT_ID`,
`GROK_AUTH_CLIENT_SECRET` — Grok auth was removed from the
production auth path by owner decision 2026-11-28
(`docs/GROK_REMOVAL.md`). The code warns at startup and ignores
them if present; remove them from the deploy environment if they
are there. The shared preview client secret must still be rotated
broker-side by the Grok team — removal from source does not purge
git history.

### (f) Verify sender + email provider

Pick **ONE** provider. Resend is first choice (simpler scoping,
hard daily cap, no overage billing); Brevo is the fallback
(higher daily volume, but its API keys are account-wide).

**Option A — Resend (first choice):**
1. Sign up at https://resend.com.
2. **Domains** → add the sending domain → add the SPF/DKIM DNS
   records Resend shows → wait for Verified. (For a staging-only
   test, a verified single sender address can stand in — a real
   domain is needed before real students register.)
3. **API Keys** → Create API Key → name `uniconnect-prod` →
   permission **Sending access** → restrict to the domain if
   offered → copy the `re_…` key immediately.
4. Set `EMAIL_PROVIDER=resend`, `RESEND_API_KEY`, `EMAIL_FROM`.
5. Free tier: 3,000 emails/month, capped at 100/day. Hard cap —
   the 101st email of a UTC day fails with `429
   daily_quota_exceeded`; sending resumes at 00:00 UTC. No
   overage billing on Free. Card requirement: **unconfirmed** —
   confirm in the dashboard at signup; do not add a card without
   owner approval.

**Option B — Brevo (second choice):**
1. Sign up at https://www.brevo.com; wait for Brevo's sending
   approval if prompted.
2. Verify the sender: Settings → Senders & IP → add and verify
   the address/domain (6-digit email code, or authenticated
   domain with SPF/DKIM/DMARC).
3. Settings → **SMTP & API** → **API Keys** tab → Generate a new
   API key → name `uniconnect-prod` → copy the `xkeysib-…` key
   immediately.
4. Set `EMAIL_PROVIDER=brevo`, `BREVO_API_KEY`, `EMAIL_FROM`.
5. Free tier: 300 emails/day, no monthly cap published, no card,
   no time limit. Sending opens once Brevo approves the account.
   Over the daily cap, sending stops for the day.

**Verification of the email path happens in Phase E, step (k)** —
by inbox receipt of a real OTP, not by a provider-accepted
message id.

### (g) Set `GEMINI_API_KEY`

1. Sign in at https://aistudio.google.com with the Google account
   that should own the workload; accept the Terms of Service if
   prompted (new users get a default project + key automatically).
2. **Get API key** → **Create API key** → choose the project that
   should own UniConnect → create → copy the key.
3. (Recommended) In Google Cloud Console → APIs & Services →
   Credentials, restrict the key to the Gemini API only, so a
   leaked key cannot be used for anything else.
4. Set it as the Worker secret `GEMINI_API_KEY`. Never in the
   repo, never in client code.
5. Confirm the project's free-tier rate limits for
   `gemini-3.5-flash-lite` on the AI Studio Rate Limit page before
   launch — the exact numbers were **not** published in a
   fetchable table when checked 2026-11-27; do not rely on
   third-party trackers. Limits are per Google Cloud project, reset
   daily at midnight Pacific; exceeding any limit returns `429
   RESOURCE_EXHAUSTED`. The app fails closed (503
   `VERIFICATION_UNAVAILABLE`) and the request waits for an admin
   decision — that is designed, not data loss.
6. **Privacy:** free-tier Gemini API content may be used by Google
   to improve its products. **Only synthetic test images go to
   Gemini** until the owner approves a real-data test.

---

## Phase D — Deploy

### (h) Apply migrations — and the tripwire if a deploy skips them

Migrations apply in filename order, each in its own transaction,
recorded by basename in `_migrations`, never re-run
(`scripts/migrate.mjs`, invoked by `npm run build` after
`vite build`):

1. `migrations/0001_auth.sql` — Better Auth identity tables
   (`"user"`, `"session"`, `"account"`, `"verification"`). Must be
   first: 0002's foreign keys reference `"user"`.
2. `migrations/0002_registration.sql` — `student_profiles`,
   `verification_requests`, `id_documents`, `otp_codes`,
   `admin_reviews`, `admin_roles`, `audit_logs`.
3. `migrations/0003_email_outbox.sql` — `email_outbox`.
4. `migrations/0004_verification_status_tokens.sql` —
   `verification_status_tokens`.
5. `migrations/0005_indexes.sql` — hot-path indexes
   (`verification_requests(user_id, submitted_at)`,
   `"user"(lower(email))`).

**`DATABASE_URL` must be present in the BUILD environment for
`npm run deploy`, not only as a Worker secret.** `npm run deploy`
runs `npm run build`, which runs `db:migrate` (`scripts/migrate.mjs`)
after `vite build` — and a Worker secret is NOT visible at build
time, so setting `DATABASE_URL` only via `wrangler secret put` leaves
the build without it. Since Wave 1 fix 3, `migrate.mjs` FAILS CLOSED
(non-zero exit, build fails, nothing deploys) when `DATABASE_URL` is
unset, unless the deployer explicitly opts out with `--allow-skip`
or `MIGRATE_SKIP=1` (local / preview builds only — never for a real
deploy). Export `DATABASE_URL` (Neon pooled string) in the shell / CI
environment that runs the deploy; do not rely on the Worker secret
for the migration step. (The Worker itself still needs the secret at
runtime — set both.)

Rules:

- **Never rename, edit or delete a migration file after it has
  been applied anywhere.** A rename re-applies the file under its
  new name (recorded by basename) — on a live DB that can fail or
  double-apply. Schema changes go in a NEW numbered file.
- **Never edit `migrations/auth/0001_auth.sql` and
  `migrations/0001_auth.sql` apart** — the validator requires them
  byte-identical. Prefer editing neither: they are Better Auth CLI
  output.
- New migrations must be `CREATE TABLE IF NOT EXISTS` /
  `CREATE INDEX IF NOT EXISTS` and re-runnable (the validator
  applies everything twice). Keep each file's statements in FK
  order (parents before children).
- `npm run build` runs migrations at deploy time against
  `DATABASE_URL` from the BUILD environment (see above — a Worker
  secret alone is not enough). If a migration fails, the build fails and nothing
  deploys — that is the safe outcome. Fix the file locally,
  re-validate, and redeploy; never hand-edit the live database to
  "make it match".
- **TRIPWIRE — if a deploy skips migrations:** if the deploy
  pipeline ever changes so `db:migrate` no longer runs (e.g. a
  direct `wrangler deploy`), migrations silently never apply and
  the app would start against an empty schema. Any pipeline change
  must re-verify that migrations run. After the first deploy,
  confirm in the Neon SQL Editor that `_migrations` lists all
  five files. If it does not, **stop**: do not register anyone,
  do not hand-apply SQL to "catch up" — diagnose the pipeline,
  fix it, and redeploy through the normal pipeline.
- Before the first production deploy, take a `pg_dump` (see
  step (l) — backup). A deploy-time dump is the rollback companion
  to a migration.

### (i) Admin bootstrap SQL

There is **no admin sign-up page and no API endpoint that grants
admin rights**. The first platform admin is created by an
out-of-band SQL seed run by the operator in the Neon console.

1. The future admin registers as a normal student first (or
   already has an account): a row must exist in `"user"` — the
   seed looks it up by the personal email they registered with.
   The admin signs in with **their own account and password**;
   there is no separate admin password, and none is ever invented.
2. Operator runs this in the Neon SQL Editor (console.neon.tech →
   project → SQL Editor), replacing only the email address:
   ```sql
   -- Bootstrap the FIRST platform admin. granted_by is NULL because
   -- no admin exists yet to grant it; every later grant must set
   -- granted_by to the granting admin's user id.
   insert into admin_roles (user_id, role, university, granted_by, granted_at)
   select id, 'platform_admin', null, null, now()
   from "user"
   where email = '<admin personal email>';
   ```
   The `CHECK` constraint admits `platform_admin` only
   (`0034_moderator_removal.sql`): the `university_moderator` role
   was removed 2026-12-10 and no moderator row can exist.
3. Verify (same SQL Editor):
   ```sql
   select u.email, r.role, r.university, r.granted_at
   from admin_roles r join "user" u on u.id = r.user_id
   order by r.granted_at;
   ```
   Expect exactly one row for the new admin. Then verify in the
   app: sign in as that user → `/admin` loads (previously it
   redirected to `/dashboard`); the review queue is visible.
4. If the seed's `SELECT` inserts 0 rows, the email has no
   `"user"` row — the person must register/sign in first. Do not
   insert a `"user"` row by hand: Better Auth owns that table.
5. There must always be at least one platform admin; never revoke
   the last one without granting a replacement first. Revocation:
   `delete from admin_roles where user_id = (select id from "user"
   where email = '<email>');` — then verify the user can no longer
   open `/admin`.

### (j) Redeploy

1. Deploy from a **known commit SHA** through the chosen pipeline:
   Workers Builds (GitHub repo `Mubin-0xC7DFC8C3C4/uniconnect`
   connected — needs the owner's GitHub authorisation) **or**
   `wrangler deploy` from a checked-out copy (owner-authorised
   only). There is no `deploy` script in `package.json`; the
   pipeline is `npm run build` (build → migrate) then deploy.
2. **Never deploy with** `VITE_DEMO_DATA=true`,
   `EMAIL_PROVIDER=log`, or `STORAGE_DRIVER=local`.
3. **Never deploy while a migration validation failure is open.**
4. **Never deploy through a path that skips migrations** — see the
   tripwire in step (h).
5. Deploy during a quiet window; prefer low-traffic times.
6. Note the previous commit SHA (rollback target) and keep it
   noted until post-deployment verification passes.
7. After deploy, keep the previous commit SHA noted until
   post-deployment verification passes. Rollback, if needed, is:
   redeploy the previous known-good commit (or `git revert` the
   faulty commit, then deploy through the normal pipeline so
   migrations and build run again). A rollback never drops tables
   or columns, never recalls sent emails, never undoes admin
   decisions, and never restores purged images — see
   `docs/DEPLOYMENT_CHECKLIST.md` §8.

---

## Phase E — Staged live verification

Run in order; every box must pass before real students are invited.
**Use synthetic test identities and synthetic test images only.**
Record the exact result of each step (date, time, observed
behaviour) — a step that was not observed did not pass.

### (k) Live verification sequence

- [ ] **1. Site loads over HTTPS.** Default Workers address first:
      `https://uniconnect.<account>.workers.dev` serves the app.
      No seed/demo student, course, notice or transcript appears
      anywhere (`VITE_DEMO_DATA=false`).
- [ ] **2. Health.** `GET /api/health` returns `status: "ok"`
      (HTTP 200) — DB probe `ok`, all services `configured`.
      `degraded` (HTTP 503) means a service is unconfigured — fix
      the config, do not ship degraded. `down` means the DB probe
      failed.
- [ ] **3. Migrations.** Neon SQL Editor: `_migrations` lists
      `0001_auth.sql`, `0002_registration.sql`,
      `0003_email_outbox.sql`, `0004_verification_status_tokens.sql`.
- [ ] **4. Register a synthetic student** (front + back synthetic
      ID images): registration succeeds; the status page shows
      `pending_review` via the status token.
- [ ] **5. Gemini synthetic card.** The test registration reaches
      auto-verify or manual review (never a claimed success before
      the backend confirms it). If Gemini 429s, the request waits
      for an admin decision — that is the designed behaviour.
      **Synthetic images only — never a real student ID card.**
- [ ] **6. Admin approve + email.** Sign in as the bootstrapped
      admin (step (i)), see the test application in the review
      queue, approve it, confirm the **approval email arrives in
      the inbox**, and confirm the student can sign in.
- [ ] **7. Login on a second device.** Sign the approved synthetic
      student in from a second device/browser; confirm the session
      works and the signed-out visitor is redirected to `/login`.
- [ ] **8. Rejection + resubmit.** Reject a second synthetic
      application; confirm the **rejection email arrives in the
      inbox** and the resubmit flow works (`/verification` →
      resubmit → new request, old decision kept).
- [ ] **9. Forgot-password OTP.** Request a password-reset OTP for
      the test account; confirm it **arrives in the inbox** (a
      provider-accepted message id is not inbox proof); confirm the
      OTP verifies and the password can be reset.
- [ ] **10. Negative tests.**
      - Unauthenticated visitor cannot open `/admin` or
        `/dashboard` (redirect to `/login`).
      - A `PENDING_REVIEW` student cannot create a Feed post
        (403) and can after approval.
      - An oversized ID image upload is rejected before buffering.
      - CSRF: a cross-site POST to a public endpoint is rejected.
      - Demo data: no seed record appears anywhere on the live site.
- [ ] **11. Quota behaviour.**
      - Registration rate limit: the 6th registration from one IP
        within an hour is refused (5/IP/hr); the 4th for one email
        is refused (3/email/hr).
      - OTP verify rate limit: the 21st verify attempt from one IP
        within an hour is refused (20/IP/hr).
      - Status-token limit: the 61st status lookup from one IP
        within an hour is refused (60/IP/hr).
      - Login rate limit: the 11th login from one IP within
        15 minutes is refused (10/IP/15min); the 6th for one email
        is refused (5/email/15min).
      - Outbox drain: `email_outbox` has no `failed` rows after
        the checks; the admin "Send queued emails" action works.
        (`select status, count(*) from email_outbox group by status;`)
      - Supabase: the test ID images exist in the `student-id-images`
        bucket (dashboard object list) and are **NOT publicly accessible** (no public
        URL serves them; admin image view works through the
        authenticated path only).
- [ ] **12. Billing alerts.** Supabase usage checked in the dashboard
      (free project — confirm quotas there);
      Workers Spend Management limit/alert set (step (b)); no other
      provider has a card on file without owner approval.
- [ ] **13. Retention.** Owner has approved (or changed) the 90-day
      ID-image window before any purge is run. **No purge runs
      automatically.** No purge is run during verification.

### (l) Backup — prove it before it is needed

- [ ] Take the first `pg_dump` **before the first production
      deploy that includes a migration** (direct endpoint, never
      pooled; `--format=custom`; verify with `pg_restore --list`;
      store owner-controlled and encrypted — the dump contains
      personal data and is never emailed, put in the repo, or
      uploaded to a file host). Full procedure:
      `docs/BACKUP_RECOVERY.md` §2.
- [ ] Restore-test the dump into a fresh Neon branch, point a
      staging build at it, and run the synthetic registration →
      review → approve flow end to end. Include one Supabase object
      round-trip (upload a synthetic image, confirm it is listed,
      delete the test object afterwards).
- [ ] Record: date, dump file, branch name, result, any gap found.
      A gap found in a test is a fix; a gap found in a real
      incident is an outage.
- [ ] Cadence afterwards: a dump before every production deploy
      that includes a migration, and at least weekly while real
      students are registering. DB + Supabase bucket are one backup unit — a DB
      restore without the Supabase objects leaves `id_documents`
      rows pointing at missing objects.

---

## If something fails during the runbook

| Symptom | Likely cause | First action |
| --- | --- | --- |
| Site returns Cloudflare Error 1027 | Workers 100k requests/day used (Free) — or Paid not active | Check the plan on Workers & Pages; if Paid was just enabled, redeploy (step (b) §5) |
| Site returns Error 1101 / 1102 | CPU limit exceeded | On Paid the default is 30 s — a 1102 there means a real runaway, not the plan; check Worker logs |
| Database unreachable / suspends | Neon CU-hours or egress used up | Confirm in the Neon console (Monitoring → suspended). Wait for the next billing period, or owner-approved upgrade. Do not recreate the project |
| Writes fail with storage errors | Neon 1 GB/project storage cap | Free space or owner upgrades Neon |
| Verification stuck in manual review | Gemini 429 (daily quota) | Wait until midnight Pacific; admin decides manually meanwhile |
| OTP / approval emails stop arriving | Resend 100/day or Brevo 300/day cap | Wait until reset (00:00 UTC / next day); check the outbox retry queue; never bulk-delete `failed` rows — investigate each one |
| Health `degraded` | A required service is unconfigured, or a dev-only fallback is active in production | Read the failing check's `detail` — it names the missing config. Do not ship degraded |
| `_migrations` incomplete after deploy | The deploy pipeline skipped `db:migrate` | **Stop.** Do not register anyone. Diagnose the pipeline per the tripwire in step (h); redeploy through the normal pipeline |
| Supabase usage above free-tier quota | Confirm quotas in the Supabase dashboard | Reduce stored images (retention purge, only once approved) or owner accepts the usage charge |

Do not restart, redeploy, rotate a secret, or touch the database
as a first step in an incident. The most common causes are
configuration (a missing/rotated secret) and quota — both diagnosed
from the health report, the Cloudflare Metrics tab, the Neon
Monitoring page, and the outbox SQL above. Record every incident:
time, health report, what changed last (deploy SHA, secret
rotation, provider change), and the fix.

---

## What this runbook does NOT cover

- **Custom domain** (optional, P1-1): add the domain in Cloudflare
  DNS, attach it as a Custom Domain on the Worker, update
  `BETTER_AUTH_URL` and `APP_BASE_URL` to the custom origin,
  redeploy, re-run the full Phase E verification (Better Auth
  callbacks and email links depend on that exact origin). The
  `workers.dev` address keeps working either way.
- **Grok broker-side rotation:** the owner must contact the Grok
  team to rotate/revoke the shared live-preview client secret and
  the broker-held Google/X secrets. Muse cannot do this; removal
  from source does not purge git history.
- **Retention policy approval:** the 90-day ID-image window is
  proposed, not approved. No purge runs until the owner approves
  the window (or sets a different one).
- **Uptime monitoring:** no external pinger is configured. If the
  owner wants one, any free uptime monitor hitting the health URL
  works (P1 decision, not a launch blocker).

## Sources

- `docs/DEPLOYMENT_CHECKLIST.md`, `docs/ACCESS_REQUIREMENTS.md`,
  `docs/BACKUP_RECOVERY.md`, `docs/HEALTH_MONITORING.md`,
  `docs/FREE_TIER_AND_DEPLOYMENT.md`, `docs/WORKERS_PAID_CONFIRMATION.md`
- `.env.example`, `wrangler.jsonc`, `package.json`
- Companion doc: `docs/CLOUD_MIGRATION_STATUS.md`
