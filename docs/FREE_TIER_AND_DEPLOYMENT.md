# UniConnect — Free Tier & Deployment

> How UniConnect runs at launch scale, what each free tier actually
> allows, what breaks when a quota runs out, and the exact owner steps
> to configure each service. **Workers Paid $5/mo required for auth;
> all other services $0 at launch scale** — see
> [docs/WORKERS_PAID_CONFIRMATION.md](WORKERS_PAID_CONFIRMATION.md)
> for the confirmed plan, CPU, and allowances. Nothing here authorises
> spending: do not add a credit card or upgrade any plan without the
> owner's explicit approval for that spend.
>
> **Verification status (2026-11-27):** every limit below is either marked
> **verified** (read on the provider's own pricing/limits page on
> 2026-11-27, with the source URL) or **unverified — confirm on the
> provider pricing page** (no number is given). Provider limits change;
> re-check the linked page before relying on a number. Nothing in this doc
> has been verified against a live deployment — no live database, email,
> Gemini or Cloudflare run has been performed.

## Architecture at a glance

| Layer | Service (free tier) | How it connects |
| --- | --- | --- |
| Hosting / server | Cloudflare Workers (+ static assets) | `wrangler.jsonc`, `npm run build` |
| Database | Neon Postgres (serverless) | `DATABASE_URL` |
| Private file storage | Supabase Storage (private bucket) | `SUPABASE_*` env vars; `STORAGE_DRIVER=supabase` |
| ID verification (OCR) | Gemini API (`gemini-3.5-flash-lite`) | `GEMINI_API_KEY` |
| Email | Resend **or** Brevo (pick one) | `EMAIL_PROVIDER` + provider key |
| Auth | Better Auth (self-hosted library) | `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL` |

Local/preview fallback (never production): when `DATABASE_URL` is unset the
app uses embedded PGLite (`src/lib/db.ts`) and local disk storage
(`STORAGE_DRIVER=local`). That fallback exists so the app runs with nothing
configured; it is not a deployment target.

## Cloudflare Workers (hosting)

- **Free tier — verified** ([Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/),
  [limits](https://developers.cloudflare.com/workers/platform/limits/)):
  **100,000 requests/day** (resets midnight UTC), **10 ms CPU time per
  invocation**, static-asset requests free and unlimited. No charge for
  wall-clock duration.
- **Card/payment:** Workers Free needs no payment method. The paid Workers
  plan ($5/month, 10M requests/month included) is opt-in only.
- **Worker compatibility:** `wrangler.jsonc` sets `compatibility_date`
  `2026-11-15` and `compatibility_flags: ["nodejs_compat"]`. The server
  runs on Node.js compatibility (`pg` for Neon, `better-auth`). The PGLite
  fallback is **not** Worker-compatible as a production store (in-memory
  WASM Postgres, resets per isolate) — production must set `DATABASE_URL`.
- **Failure mode when quota is exhausted:** requests over 100,000/day get
  Cloudflare **Error 1027** (or are bypassed, depending on the route's
  failure mode) until midnight UTC. A single request over 10 ms CPU errors.
  Nothing is billed on the Free plan — the app stops serving instead.
- **Owner steps:**
  1. Create a Cloudflare account; create the Worker (or connect the repo
     for Workers Builds) named `uniconnect`.
  2. In the Worker settings, add the secrets from `.env.example`
     (`DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`,
     `GEMINI_API_KEY`, email provider key, `SUPABASE_SECRET_KEY`).
  3. Set `VITE_AUTH_ENABLED=true` and `VITE_DEMO_DATA=false` for the
     deployment (demo data defaults off in production builds anyway).
  4. Deploy with `npm run build` (runs `vite build` then `db:migrate`).

## Neon Postgres (database)

- **Free tier — verified** ([Neon plans](https://neon.com/docs/introduction/plans?a=236c2fbf-3ca5-4b7d-ae4f-95683de3e66c),
  [free-plan limits](https://neon.com/faqs/free-plan-limits-and-quotas)):
  **$0/month, no time limit, no credit card.** Per project: **100 CU-hours
  of compute/month**, autoscaling up to **2 CU (~8 GB RAM)**, **1 GB
  Postgres storage** (20 GB total across all projects), **5 GB public
  network transfer/month**, 10 branches, 6-hour instant-restore history
  (capped at 1 GB of changes). Compute scales to zero after **5 minutes**
  of inactivity (first query after idle wakes within a few hundred ms).
- **Card/payment:** none for the Free plan.
- **Worker compatibility:** accessed over the network via the `pg` driver
  (pooled Neon endpoint) — no local binary, no binding. Migrations run at
  deploy time (`scripts/migrate.mjs`, invoked by `npm run build`); validate
  them locally first with `npm run db:validate` (applies all
  `migrations/*.sql` to a throwaway in-memory PGLite — never a live DB).
- **Failure mode when quota is exhausted:** CU-hours or egress used up →
  the project's compute is **suspended until the next billing period** (or
  until upgrade) — the app cannot reach the database at all. Storage over
  the 1 GB/project (or 20 GB account) cap → inserts/updates/deletes that
  would grow storage **fail** until space is freed. Data is not deleted.
- **Owner steps:**
  1. Create a Neon account and a project (region closest to users).
  2. Create a database in the project; copy the **pooled** connection
     string into `DATABASE_URL`.
  3. Deploy — `npm run build` runs `db:migrate`, which applies
     `migrations/0001_auth.sql`, `0002_registration.sql`,
     `0003_email_outbox.sql` and `0004_verification_status_tokens.sql`
     in order and records them in `_migrations`.
  4. Never share `DATABASE_URL` in chat; it is a credential.

## Supabase Storage (private ID card images)

> Storage plan change (2026-11-28): Supabase Storage replaced the
> earlier Cloudflare R2 plan. No R2 bucket, token or billing step
> applies any more. Full record: `docs/SUPABASE_STORAGE.md`.

- **Free tier — owner-confirmed fact only:** a Supabase **free
  project already exists** (`uniconnect-storage`). **No quota numbers
  are stated here** — storage, bandwidth and request limits for the
  free tier are **confirm in the Supabase dashboard** before relying
  on any number. Do not rely on third-party trackers or on numbers
  from memory.
- **Card/payment:** no card claim is made here — confirm in the
  Supabase dashboard whether any payment method is on file for this
  project, and do not add one without the owner's explicit approval.
- **Bucket (owner-confirmed):** `student-id-images`, **private**
  (`public = false`), 5 MB maximum object size, JPEG/PNG/WebP only.
  The bucket already exists; nothing in this doc creates it.
- **Worker compatibility:** raw Storage REST API from the Worker
  (`{SUPABASE_URL}/storage/v1`), no SDK, no binding. Auth is the
  `apikey` header carrying `SUPABASE_SECRET_KEY` only — never
  `Authorization: Bearer` (the new secret key is an opaque string,
  not a JWT). Images are private: no public URLs, access only via
  signed URLs (`ID_IMAGE_URL_TTL_SECONDS = 900`, see
  `src/lib/storage.server.ts`). The invalid `r2_buckets` placeholder
  block in `wrangler.jsonc` is being removed in this pass; the R2
  adapter code stays (unused).
- **Failure mode when quota is exhausted:** unknown until the
  dashboard numbers are confirmed — confirm the project's limits and
  the overage behaviour in the Supabase dashboard before launch, and
  record what the dashboard says. Do not assume sending/storage
  stops, and do not assume overage is free.
- **Owner steps:**
  1. In the Supabase dashboard, confirm the `student-id-images`
     bucket exists and is private, and confirm the free-tier quotas.
  2. Verify the RLS required state (zero permissive policies on
     `storage.objects`) with the read-only SQL in
     `docs/SUPABASE_STORAGE.md`.
  3. Set `SUPABASE_SECRET_KEY` as a Cloudflare Worker secret (owner
     only — never in chat, a doc, or the repo).
  4. Set the plain variables `SUPABASE_URL`,
     `SUPABASE_STORAGE_BUCKET=student-id-images` and
     `STORAGE_DRIVER=supabase` (in `wrangler.jsonc` `[vars]`).

## Gemini API (ID card OCR)

- **Model used:** `gemini-3.5-flash-lite` (`GEMINI_MODEL` in
  `src/lib/verification/gemini.server.ts`). One verification = one API
  call with both card images. **Changed 2026-11-28:** the previous model
  `gemini-2.5-flash` is deprecated — Google's official pricing page
  states that from 2026-12-01 all `gemini-2.5-flash` requests auto-route
  to `gemini-3.5-flash-lite` (see `gemini.server.ts` header for the exact
  wording + sources). The new model is free-tier eligible (input/output
  "Free of charge" on the same pricing page) and supports structured
  outputs, so the `responseSchema` contract is unchanged; its real
  verdict quality on MU cards is still UNVERIFIED until a live call.
- **Free-tier limits — unverified — confirm on the provider pricing page.**
  The official page ([Gemini API rate limits](https://ai.google.dev/gemini-api/docs/rate-limits),
  read 2026-11-27) states the rules but directs users to Google AI Studio
  for the per-model numbers, and the current table did not expose a
  `gemini-3.5-flash-lite` Free-tier row in the fetched copy. Do not rely on
  third-party trackers (which reported 15 RPM / 250,000 TPM / 500 RPD for
  this model in early 2026 — stale, not verified here). Check the AI Studio
  rate-limit page for the project before launch.
- **Verified rules from the official page:** limits are **per Google Cloud
  project, not per API key**; requests-per-day quotas reset at **midnight
  Pacific time**; exceeding any limit returns **`429 RESOURCE_EXHAUSTED`**;
  the **Free tier needs no billing account** (active project or free trial);
  Tier 1 requires a billing account (spend cap $250).
- **Card/payment:** none for the Free tier.
- **Worker compatibility:** plain HTTPS call from the Worker — no SDK, no
  binding. Timeout `GEMINI_TIMEOUT_MS = 120_000` in code.
- **Failure mode when quota is exhausted:** the API returns 429. The app
  fails closed: no key / API down / timeout → `GeminiUnavailableError`
  (HTTP 503 `VERIFICATION_UNAVAILABLE`); an unparseable model reply is
  treated as **manual review** (`manualReviewFallback`), never as an
  auto-verify. Registrations are never lost — they wait for an admin
  decision. A burst of registrations can therefore stall verification on
  the free tier; that is expected, not data loss.
- **Owner steps:**
  1. Open [Google AI Studio](https://aistudio.google.com/rate-limit?timeRange=last-28-days), create/select
     a Google Cloud project, create an API key.
  2. Check the project's rate limits on the AI Studio rate-limit page.
  3. Set `GEMINI_API_KEY` as a Worker secret. Never put the key in the
     repo or in chat.

## Email — Resend or Brevo (pick one)

Only one provider is active at a time (`EMAIL_PROVIDER=resend|brevo|log`).
`log` is dev-only: it never sends and must never be the production value.

### Resend

- **Free tier — verified** ([Resend pricing](https://resend.com/pricing)):
  **3,000 emails/month, capped at 100/day**, 3 domains, 30-day data
  retention, ticket support. Pro is $20/month (50,000 emails) — opt-in.
- **Card/payment:** unverified — confirm on the provider pricing page
  (no card requirement is stated on the pricing page itself).
- **Failure mode:** hard cap — the 101st email of a UTC day fails with
  `429 daily_quota_exceeded`; sending resumes at 00:00 UTC. No overage
  billing on Free. OTP / approval emails queued past the cap are delayed,
  not lost, only if the app retries — the outbox worker retries queued
  mail (see `email_outbox`, max 5 attempts).
- **Owner steps:** create a Resend account → verify the sending domain (or
  sender) in the Resend dashboard → create an API key → set
  `EMAIL_PROVIDER=resend`, `RESEND_API_KEY`, `EMAIL_FROM`.

### Brevo

- **Free tier — verified** (Brevo pricing page and free-plan FAQ, as
  reported 2026-11-27): **300 emails/day**, no
  monthly cap published, up to 100,000 stored contacts, 1 user, Brevo
  branding footer on every email. Starter is $9/month — opt-in.
- **Card/payment:** **none** — free plan needs no credit card and has no
  time limit. Sending opens once Brevo approves the account.
- **Failure mode:** sending stops for the day at 300; unused sends do not
  roll over. (Transactional retry queue behaviour is reported by
  third-party guides, not verified here — do not rely on it.)
- **Owner steps:** create a Brevo account → wait for sending approval →
  verify the sender address in Brevo → create a v3 API key → set
  `EMAIL_PROVIDER=brevo`, `BREVO_API_KEY`, `EMAIL_FROM`.

### Which to pick

Either fits staging. Brevo allows 3× the daily volume (300 vs 100/day);
Resend has the larger monthly ceiling only if the daily cap is never hit
(3,000/month ≈ 100/day anyway). The deciding factor is deliverability of
the verified sender, not the headline number — send one real OTP email and
confirm it lands in the inbox before launch.

## Better Auth (auth library)

- **Free tier:** not applicable — Better Auth is an **open-source library**
  (MIT) that runs inside the app; there is no vendor, no hosted tier, no
  quota and no card. The only limits are the ones above: Neon storage for
  the `user` / `session` / `account` / `verification` tables and Workers
  CPU. (Neon's separate "Managed Better Auth" offering is **not** used.)
- **Owner steps:** generate a secret with `openssl rand -base64 32` and
  set `BETTER_AUTH_SECRET` (Worker secret, never in the repo) and
  `BETTER_AUTH_URL` (the public app URL). Rotating the secret invalidates
  all sessions.

## Retention (proposed — needs owner approval)

- **Default in code:** `ID_IMAGE_RETENTION_DAYS = 90` in
  `src/lib/storage.server.ts` — **90 days after the FINAL decision**
  (`approved` / `rejected` / `auto_verified` / `verification_failed`).
  **This is a PROPOSED DEFAULT, not an approved policy.**
- What is purged: the ID image bytes in the Supabase `student-id-images` bucket and the `id_documents` rows.
  What is kept: the verification decision, the decision reason, the admin
  review rows and the audit log — purging never deletes the decision trail.
- `verification_failed` and still-open requests are never purged.
- **Nothing runs a purge automatically.** There is no cron, no import-time
  side effect and no scheduled job. A purge runs only when an operator
  explicitly calls `purgeExpiredIdImages`. The owner must approve the
  90-day window (or set a different one) before any purge is ever run.

## Demo data & dangerous admin actions (Stream C)

- Demo/seed data is gated by `VITE_DEMO_DATA` (see `src/lib/demo-data.ts`
  and `.env.example`). It defaults **off** in production builds: seed
  students, courses, notices, transcripts and complaints render as empty
  states, never as real student information. Set it `true` only for a
  local dev preview. Server functions never import demo data (guarded by a
  test in `src/lib/registration/resubmit.test.ts`).
- The admin "Reset All Data to Defaults" factory reset and the "Make
  Active" account-impersonation control were **removed** from the admin UI
  (`src/components/admin/admin-backup.tsx`,
  `src/components/admin/admin-header.tsx`,
  `src/components/admin/admin-students.tsx`,
  `src/components/admin/admin-overview.tsx`). There is no reset or
  impersonation control left to enable by accident.

## Staging checklist (before any real student registers)

1. [ ] Neon project created; `DATABASE_URL` set; `npm run db:validate`
    passes locally; deploy runs `db:migrate` and all migrations apply.
2. [ ] Supabase bucket `student-id-images` exists (owner-created,
    private); `SUPABASE_SECRET_KEY` set as a Worker secret; plain vars
    `SUPABASE_URL`, `SUPABASE_STORAGE_BUCKET`, `STORAGE_DRIVER=supabase`
    in `wrangler.jsonc` `[vars]`.
3. [ ] `BETTER_AUTH_SECRET` generated and set; `BETTER_AUTH_URL` set to the
    deployed URL; `VITE_AUTH_ENABLED=true`.
4. [ ] `VITE_DEMO_DATA` unset or `false`; open the deployed site and confirm
    no seed student, course or transcript appears anywhere.
5. [ ] `GEMINI_API_KEY` set; submit one real registration and confirm the
    verification decision path runs (auto-verify or manual review — never
    a claimed success before the backend confirms it).
6. [ ] Email provider chosen; sender verified; send one real OTP email and
    confirm it arrives in the inbox (a provider-accepted message id is
    not inbox proof).
7. [ ] Admin login works; the review queue shows the test application;
    approve it and confirm the student can sign in; reject a second test
    application and confirm the resubmit flow (`/verification` →
    "Correct your details and resubmit" → new request, old decision kept).
8. [ ] Retention: owner approves (or changes) the 90-day ID-image window
    before any purge is run. No purge runs automatically.
9. [ ] Billing alerts: check Supabase usage in the dashboard (free
    project; confirm quotas there). Confirm no other provider has a card on file.

## Quota-exhaustion runbook

| Symptom | Likely cause | Fix |
| --- | --- | --- |
| Site returns Cloudflare Error 1027 | Workers 100k requests/day used | Wait until midnight UTC; reduce polling/traffic |
| Database unreachable / suspends | Neon CU-hours or egress used up | Wait until next billing period, or owner upgrades Neon |
| Writes fail with storage errors | Neon 1 GB/project storage cap | Free space or owner upgrades Neon |
| Verification stuck in manual review | Gemini 429 (daily quota) | Wait until midnight Pacific; admin decides manually meanwhile |
| OTP / approval emails stop arriving | Resend 100/day or Brevo 300/day cap | Wait until reset (00:00 UTC / next day); check the outbox retry queue |
| Supabase usage above free-tier quota | Confirm quotas in the Supabase dashboard | Reduce stored images (retention purge, once approved) or owner accepts the usage charge |
