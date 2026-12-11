# UniConnect — Access Requirements (prioritised)

> Stream D, 2026-11-28. The complete, prioritised list of every
> account, key, token and configuration value needed to take
> UniConnect from "code in a repo" to "real students registering".
> Nothing here has been obtained or verified live: no credentials
> exist in this environment, no live database, email, Gemini, Supabase or
> Cloudflare run has been performed.
>
> **How to provide anything on this list:** configure it yourself in
> the provider dashboard and set it as a Cloudflare Worker secret
> (dashboard: Worker → Settings → Variables and Secrets, or
> `wrangler secret put <NAME>`). **Never send a secret, password,
> recovery code or API key in chat, email, a doc, a screenshot or the
> repo.** Never share an account password or an unrestricted login:
> every item below names the minimum permission that works. If an
> item cannot be provided that way, say so — do not work around it.
>
> Dashboard links below were verified as the official dashboards on
> 2026-11-28 (Neon, Cloudflare, Resend, Brevo and Google AI Studio
> search results + provider docs). Re-check a link before signing in
> if anything looks different — phishing pages imitate dashboards.

## Priority order at a glance

| # | Item | Blocks | Free? |
| --- | --- | --- | --- |
| P0-1 | Neon Postgres project + pooled `DATABASE_URL` | Everything (no DB = no app) | Free, no card |
| P0-2 | Cloudflare account + Worker `uniconnect` | Hosting / deploy | Free, no card |
| P0-3 | Supabase Storage bucket + `SUPABASE_SECRET_KEY` | ID image storage | Free project already exists (quotas — confirm in dashboard) |
| P0-4 | `BETTER_AUTH_SECRET` + `BETTER_AUTH_URL` + `VITE_AUTH_ENABLED=true` | Sign-in / sessions | Free (no vendor) |
| P0-5 | Email provider (Resend first, Brevo second) + `EMAIL_FROM` + verified sender | OTP + decision emails | Free, no card (Resend card status unconfirmed — see §5) |
| P0-6 | `GEMINI_API_KEY` | ID verification (OCR) | Free, no card |
| P0-7 | Admin bootstrap seed (`admin_roles` row) | Admin review queue | Free (SQL only, no account) |
| P1-1 | Custom domain (optional) | Nothing — `workers.dev` works | Free on Cloudflare (domain itself costs whatever the registrar charges) |
| P1-2 | Cloudflare Spend Management alert (Workers Paid) | Nothing, but prevents surprise billing | Free |
| P2-1 | Rotation / break-glass record | Operations hygiene | Free |

Work the list top-down. P0-1 → P0-4 is the minimum for a staging
deploy that can register a synthetic student; P0-5 and P0-6 are
required before any real student registers (without email, OTPs
never arrive; without Gemini, every verification waits for manual
review).

---

## P0-1 — Neon Postgres: project + pooled `DATABASE_URL`

- **Service / account needed:** Neon serverless Postgres, free-tier
  project. No credit card, no time limit.
- **Official dashboard:** https://console.neon.tech
  (projects list: https://console.neon.tech/app/projects)
- **Exact value required:** `DATABASE_URL` — the **pooled**
  connection string for the project database. It looks like
  `postgres://<user>:<password>@<endpoint>-pooler.<region>.aws.neon.tech/<db>?sslmode=require`
  (the hostname gains a `-pooler` segment when pooling is on).
  The password inside it is a credential: it is part of the secret,
  never shared separately.
- **Where it is configured:** Cloudflare Worker secret named
  exactly `DATABASE_URL` (see P0-2). Locally, `.env` only — never
  committed.
- **Free / payment:** **Free.** 100 CU-hours compute/month,
  autoscale to 2 CU, 1 GB Postgres storage per project (20 GB
  account cap), 5 GB egress/month, 10 branches, 6-hour
  instant-restore history. No card required. When CU-hours or
  egress run out, compute suspends until the next billing period —
  the app cannot reach the DB at all (see the quota runbook in
  `docs/FREE_TIER_AND_DEPLOYMENT.md`).
- **Minimum permission:** The connection string is the project's
  database role. There is no separate "read-only app role" on the
  free tier by default; the app needs DDL at deploy time (migrations)
  and DML at runtime, so the project role is what it uses. Do not
  share the Neon *account* login — only the connection string.
- **Steps:**
  1. Sign in at https://console.neon.tech (create an account if
     needed — email or GitHub).
  2. **New Project**: name it `uniconnect`, region closest to the
     users (Singapore `ap-southeast-1` is the nearest Neon region to
     Bangladesh; pick it unless the owner prefers otherwise),
     Postgres version default, create.
  3. In the project, open **Connect** (or Dashboard → Connect).
     Select branch `main`, database `neondb` (defaults), role owner.
  4. Toggle **Connection pooling ON** and copy the pooled string.
     Confirm it contains `-pooler.` in the hostname and
     `sslmode=require`; add `?sslmode=require` if missing.
  5. Set it as the Worker secret `DATABASE_URL` (P0-2). **Never
     paste it in chat or a doc.**
  6. Deploy: `npm run build` runs `db:migrate`, which applies
     `migrations/0001_auth.sql` → `0002_registration.sql` →
     `0003_email_outbox.sql` →
     `0004_verification_status_tokens.sql` and records them in
     `_migrations`. Verify in the Neon SQL Editor that `_migrations`
     lists all four files.
- **How to verify it works (without sharing the value):** deploy,
  then the health check reports `database: ok` and the staging
  registration flow creates a row in `student_profiles`. The owner
  confirms the `_migrations` rows; nobody needs to see the string.

## P0-2 — Cloudflare: account + Worker `uniconnect`

- **Service / account needed:** Cloudflare account (free), Worker
  named `uniconnect`, deployed from repo
  `Mubin-0xC7DFC8C3C4/uniconnect` (or by `wrangler deploy` from a
  checked-out copy — only with owner authorisation).
- **Official dashboard:** https://dash.cloudflare.com
  (Workers & Pages: https://dash.cloudflare.com → Workers & Pages)
- **Exact values required:** none yet — this item is the *place*
  where every other item's secrets are configured. The Worker also
  needs the build-time variables `VITE_AUTH_ENABLED=true` and
  `VITE_DEMO_DATA=false`.
- **Where it is configured:** Cloudflare dashboard → Workers &
  Pages → `uniconnect` → Settings → Variables and Secrets. Secrets
  via **Add → Secret** (or `npx wrangler secret put <NAME>` from a
  machine with a Cloudflare API token — the token itself is never
  shared in chat either).
- **Free / payment:** **Workers Free: free, no card.** 100,000
  requests/day, 10 ms CPU per invocation, static assets free. Over
  quota the app stops serving (Error 1027) — nothing is billed.
  Workers Paid ($5/month) is opt-in only and is NOT required.
- **Minimum permission:** the owner configures the Worker on their
  own Cloudflare account. No shared Cloudflare login, no API token
  with edit scope, is needed from the owner — only the secrets listed
  in this document, set by the owner in their own dashboard.
- **Steps:**
  1. Sign in at https://dash.cloudflare.com (create an account if
     needed).
  2. Workers & Pages → **Create application** → connect the GitHub
     repo `Mubin-0xC7DFC8C3C4/uniconnect` (Workers Builds) *or*
     create an empty Worker named `uniconnect` for CLI deploys.
     (Repo connection needs the owner's GitHub authorisation; the
     agent never logs in to GitHub for the owner.)
  3. First deploy uses the `workers.dev` subdomain
     (`https://uniconnect.<account>.workers.dev`) — no custom domain
     needed for launch.
  4. Add every secret/variable from this document in Settings →
     Variables and Secrets (secret names exactly as listed).
  5. Set the Workers Spend Management limit/alert (P1-2) once Workers
     Paid is enabled.
- **Note:** Supabase Storage is the storage plan (P0-3). The invalid
  R2 `r2_buckets` placeholder in `wrangler.jsonc` is being removed in
  this pass; there is no R2 binding and no R2 bucket to create.

## P0-3 — Supabase Storage: bucket (exists) + `SUPABASE_SECRET_KEY`

> Storage plan change (2026-11-28): **Supabase Storage replaced the
> earlier R2 plan. The R2 items below are SUPERSEDED** — no R2 bucket,
> no `ID_IMAGES` binding, no R2 API token, no `R2_*` secrets, no R2
> payment-method step. Full record: `docs/SUPABASE_STORAGE.md`.

- **Service / account needed:** Supabase project
  `uniconnect-storage` (already exists, owner-confirmed — free tier).
  One private bucket for ID card images: `student-id-images`.
  Nothing else is needed from the owner for this change beyond the
  secret key below.
- **Official dashboard:** https://supabase.com/dashboard (project
  `uniconnect-storage` → Storage → `student-id-images`; SQL Editor
  for the verification queries).
- **Exact values required:**
  - `SUPABASE_SECRET_KEY` — the project's new-format secret key,
    **set by the owner as a Cloudflare Worker secret**. Never pasted
    in chat, a doc, or the repo; never logged, even partially.
  - `SUPABASE_URL` — `https://bvpejiepcxbmapgjyoyu.supabase.co`
    (plain variable, not a secret).
  - `SUPABASE_STORAGE_BUCKET` — `student-id-images` (plain
    variable).
  - `STORAGE_DRIVER=supabase` (plain variable, not a secret).
  - Do **not** set `SUPABASE_SERVICE_ROLE_KEY` (old name, not used)
    and do **not** use any anon/publishable key anywhere.
- **Where it is configured:** `SUPABASE_SECRET_KEY` as a Worker
  secret; the other three as Worker variables (in `wrangler.jsonc`
  `[vars]`).
- **Free / payment:** **Free project already exists.** Quota numbers
  (storage, bandwidth, requests) are **confirm in the Supabase
  dashboard** — no numbers are stated here. Do not add a payment
  method without the owner's explicit approval for that step.
- **Minimum permission / auth rule (verified, official Supabase
  API-keys docs 2026-11-28):** the new secret key is an opaque
  string, NOT a JWT; it maps to the `service_role` Postgres role and
  bypasses RLS, server-only. It is sent on the `apikey` header ONLY —
  **never** as `Authorization: Bearer`. No `Authorization` header is
  sent on Storage calls at all. A secret key sent from a browser is
  rejected with HTTP 401 — defense in depth only; the code never
  sends the key from the browser.
- **RLS required state:** ZERO permissive policies on
  `storage.objects` (deny by default); `service_role` bypasses RLS;
  ownership is enforced in Neon, not Supabase. Do NOT create an
  `auth.uid()`-based policy — the app does not use Supabase Auth.
  Verify with the read-only SQL in `docs/SUPABASE_STORAGE.md`
  (expect zero policy rows; expect `public = false` for the bucket).
- **Steps:**
  1. Owner confirms in the Supabase dashboard that bucket
     `student-id-images` exists, is private, 30 MB maximum,
     JPEG/PNG/WebP + PDF (`application/pdf`).
  2. Owner verifies the RLS zero-policy state with the SQL in
     `docs/SUPABASE_STORAGE.md`.
  3. Owner sets `SUPABASE_SECRET_KEY` as the Worker secret
     (`wrangler secret put SUPABASE_SECRET_KEY` or dashboard:
     Worker → Settings → Variables and Secrets). **Never paste it
     in chat or a doc.**
  4. Confirm the plain variables are set (`SUPABASE_URL`,
     `SUPABASE_STORAGE_BUCKET`, `STORAGE_DRIVER=supabase`); deploy.
  5. Verify: upload a synthetic test image through registration;
     confirm the object appears in the bucket listing under
     `id-documents/<userId>/<requestId>/<side>` and is NOT
     reachable by any public URL; delete the test object
     afterwards.

## P0-4 — Better Auth: `BETTER_AUTH_SECRET` + `BETTER_AUTH_URL`

- **Service / account needed:** none. Better Auth is an
  open-source library (MIT) running inside the app — no vendor, no
  account, no hosted tier, no quota, no card. (Neon's separate
  "Managed Better Auth" offering is **not** used.)
- **Official dashboard:** none (library, not a service).
- **Exact values required:**
  - `BETTER_AUTH_SECRET` — a random signing secret. Generate with
    `openssl rand -base64 32` on the operator's machine. Never
    reuse, never commit, never share.
  - `BETTER_AUTH_URL` — the public app URL, e.g.
    `https://uniconnect.<account>.workers.dev` (or the custom domain
    once P1-1 is done). No trailing slash, `https://`.
  - `VITE_AUTH_ENABLED=true` — build-time flag that turns the
    sign-in gates on.
  - `APP_BASE_URL` (optional, falls back to `BETTER_AUTH_URL`) —
    the public URL used for links inside emails.
- **Where it is configured:** `BETTER_AUTH_SECRET` as a Worker
  secret; `BETTER_AUTH_URL` / `APP_BASE_URL` as Worker variables;
  `VITE_AUTH_ENABLED` as a build variable.
- **Free / payment:** free (no vendor).
- **Minimum permission:** n/a — the secret is generated locally by
  the operator; nobody else's account is involved.
- **Steps:**
  1. Run `openssl rand -base64 32` once; copy the output straight
     into the Worker secret `BETTER_AUTH_SECRET` (never into chat,
     a file, or the repo).
  2. Set `BETTER_AUTH_URL` to the deployed URL and
     `VITE_AUTH_ENABLED=true`.
  3. Deploy; verify a synthetic user can sign in and a signed-out
     visitor is redirected to `/login`.
- **Rotation warning:** rotating `BETTER_AUTH_SECRET` invalidates
  **all** sessions — every user signs in again. Rotate only
  deliberately, and never as a casual "fix".

## P0-5 — Email provider (Resend first, Brevo second) + verified sender

Pick **ONE** provider. Resend is first choice (simpler scoping, hard
daily cap with no overage billing); Brevo is the fallback (higher
daily volume, but its API keys are account-wide with no scoping).

### Option A — Resend (first choice)

- **Service / account needed:** Resend account, free plan.
- **Official dashboard:** https://resend.com
  (API keys: https://resend.com/api-keys, domains:
  https://resend.com/domains)
- **Exact values required:**
  - `EMAIL_PROVIDER=resend`
  - `RESEND_API_KEY` — API key, starts with `re_`, **shown once**.
  - `EMAIL_FROM` — sender, e.g.
    `UniConnect <noreply@<verified-domain>>`. The sending domain (or
    single sender address) must be **verified in Resend** (DNS SPF /
    DKIM records, or a verified single sender) before any mail is
    delivered.
- **Where it is configured:** `EMAIL_PROVIDER` / `EMAIL_FROM` as
  Worker variables; `RESEND_API_KEY` as a Worker secret.
- **Free / payment:** **Free: 3,000 emails/month, capped at
  100/day**, 3 domains, 30-day retention. Hard cap — the 101st email
  of a UTC day fails with `429 daily_quota_exceeded`; sending resumes
  at 00:00 UTC. No overage billing on Free. Card requirement:
  **unconfirmed on Resend's pricing page** — confirm in the
  dashboard at signup; do not add a card without owner approval.
- **Minimum permission:** API key permission **Sending access**
  only (optionally restricted to the verified domain). Never Full
  access.
- **Steps:**
  1. Sign up at https://resend.com (email, Google or GitHub).
  2. **Domains** → add the sending domain → add the SPF/DKIM DNS
     records Resend shows → wait for Verified. (For a staging-only
     test, a verified single sender address can stand in — but a
     real domain is needed before real students register.)
  3. **API Keys** → Create API Key → name it `uniconnect-prod` →
     permission **Sending access** → restrict to the domain if
     offered → copy the `re_…` key immediately.
  4. Set `EMAIL_PROVIDER=resend`, `RESEND_API_KEY`, `EMAIL_FROM`;
     deploy.
  5. Verify by **inbox receipt**: request a password-reset OTP for
     a synthetic account and confirm the code arrives in the inbox.
     A provider-accepted message id is not inbox proof.

### Option B — Brevo (second choice)

- **Service / account needed:** Brevo account, free plan.
- **Official dashboard:** https://app.brevo.com
  (API keys: https://app.brevo.com/settings/keys/api — Settings →
  SMTP & API → API Keys tab)
- **Exact values required:**
  - `EMAIL_PROVIDER=brevo`
  - `BREVO_API_KEY` — v3 API key, starts with `xkeysib-`,
    **shown once**.
  - `EMAIL_FROM` — sender, e.g.
    `UniConnect <noreply@<verified-domain>>`. The sender address (or
    domain) must be **verified in Brevo** (6-digit email code, or
    authenticated domain with SPF/DKIM/DMARC) and the account's
    sending must be **approved by Brevo** before mail flows.
- **Where it is configured:** `EMAIL_PROVIDER` / `EMAIL_FROM` as
  Worker variables; `BREVO_API_KEY` as a Worker secret.
- **Free / payment:** **Free: 300 emails/day**, no monthly cap
  published, 1 user, Brevo branding footer on every email. **No
  credit card, no time limit.** Sending opens once Brevo approves
  the account. Over the daily cap, sending stops for the day.
- **Minimum permission:** Brevo v3 API keys are **account-wide —
  no scoping exists**. Treat a Brevo key as full account access:
  guard it like a password, never log it, rotate it if ever exposed.
  (This is a real reason Resend is first choice.)
- **Steps:**
  1. Sign up at https://www.brevo.com (create an account; wait for
     Brevo's sending approval if prompted).
  2. Verify the sender: Settings → Senders & IP (or the sender
     verification flow) → add and verify the address/domain.
  3. Settings → **SMTP & API** → **API Keys** tab → Generate a new
     API key → name it `uniconnect-prod` → copy the `xkeysib-…` key
     immediately.
  4. Set `EMAIL_PROVIDER=brevo`, `BREVO_API_KEY`, `EMAIL_FROM`;
     deploy.
  5. Verify by **inbox receipt** exactly as in Option A, step 5.

## P0-6 — Gemini API: `GEMINI_API_KEY`

- **Service / account needed:** Google account + Google Cloud
  project (created automatically by AI Studio for new users).
  Model used: `gemini-3.5-flash-lite` (hard-coded as `GEMINI_MODEL` in
  `src/lib/verification/gemini.server.ts` — changed from the deprecated
  `gemini-2.5-flash` on 2026-11-28, see that file's header); one verification = one
  API call with both card images.
- **Official dashboard:** https://aistudio.google.com
  (API keys: https://aistudio.google.com/apikey — **Get API key** →
  API Keys page; rate limits on the AI Studio Rate Limit page)
- **Exact value required:** `GEMINI_API_KEY` — the AI Studio API
  key for the chosen Google Cloud project. New keys created in AI
  Studio are auth keys (service-account-bound); restrict the key to
  the Gemini API only in Google Cloud Console → APIs & Services →
  Credentials, so a leaked key cannot be used for anything else.
- **Where it is configured:** Worker secret named exactly
  `GEMINI_API_KEY`. Never in the repo, never in client code.
- **Free / payment:** **Free tier, no billing account, no card.**
  Limits are per Google Cloud project (not per key) and reset daily
  at midnight Pacific; exceeding any limit returns `429
  RESOURCE_EXHAUSTED`. The exact free-tier numbers for
  `gemini-3.5-flash-lite` were **not** published in a fetchable table when
  checked on 2026-11-27 — confirm the project's numbers on the AI
  Studio Rate Limit page before launch; do not rely on third-party
  trackers.
- **Minimum permission:** an API key restricted to the Gemini API
  (Generative Language API) only, bound to the single project that
  owns UniConnect. No other Google Cloud permissions.
- **Steps:**
  1. Sign in at https://aistudio.google.com with the Google account
     that should own the workload; accept the Terms of Service if
     prompted (new users get a default project + key automatically).
  2. **Get API key** → **Create API key** → choose the project that
     should own UniConnect → create → copy the key.
  3. (Recommended) In Google Cloud Console → Credentials, restrict
     the key to the Gemini API only.
  4. Set it as the Worker secret `GEMINI_API_KEY`; deploy.
  5. Verify: submit one synthetic registration and confirm the
     verification path runs (auto-verify or manual review). If the
     free-tier quota is hit, the app fails closed (503
     `VERIFICATION_UNAVAILABLE`) and the request waits for an admin
     decision — that is designed, not data loss.
- **Privacy note:** free-tier Gemini API content may be used by
  Google to improve its products (per Google's pricing page). Only
  synthetic test images go to Gemini until the owner approves a
  real-data test.

## P0-7 — Admin bootstrap seed (`admin_roles` row)

- **Service / account needed:** none — no new account. The seed is
  SQL run by the operator in the Neon console against the existing
  database.
- **Exact value required:** the future admin's **personal email
  address** (the one they registered with). No password, no key, no
  credential is created or shared.
- **Where it is configured:** Neon SQL Editor (console.neon.tech →
  project → SQL Editor). Full procedure, SQL shape and verification
  are in `docs/BACKUP_RECOVERY.md` §5; the shape is:
  ```sql
  insert into admin_roles (user_id, role, university, granted_by, granted_at)
  select id, 'platform_admin', null, null, now()
  from "user" where email = '<admin personal email>';
  ```
- **Free / payment:** free.
- **Minimum permission:** the operator runs one `INSERT` + one
  `SELECT` in the SQL Editor. No admin API exists; admin rights are
  never granted through the app.
- **Steps:** (1) the future admin registers/signs in once, so a
  `"user"` row exists; (2) operator runs the seed SQL with that
  email; (3) verify with the `SELECT` in the doc and by signing in
  as that user and opening `/admin`. The admin signs in with their
  own account — there is no separate admin password, and none is
  ever invented.

## P1-1 — Custom domain (optional, not required for launch)

- **Service / account needed:** a domain the owner controls, on
  Cloudflare DNS (free) or any registrar with DNS pointed at
  Cloudflare.
- **Official dashboard:** https://dash.cloudflare.com → the Worker
  → Settings → Domains (Custom Domains), or DNS records in the
  Cloudflare dashboard.
- **Exact values required:** the domain name (e.g.
  `uniconnect.example.com` — no real domain is chosen yet) and the
  updated `BETTER_AUTH_URL` / `APP_BASE_URL` values.
- **Where it is configured:** Cloudflare dashboard (Worker custom
  domain / DNS) + the two Worker variables.
- **Free / payment:** Cloudflare side is free; the domain itself
  costs whatever the registrar charges (not a Muse decision).
- **Steps:** add the domain in Cloudflare DNS → attach it as a
  Custom Domain on the Worker → update `BETTER_AUTH_URL` and
  `APP_BASE_URL` to the custom origin → redeploy → re-run the
  post-deployment verification (Better Auth callbacks and email links
  depend on that exact origin). The `workers.dev` address keeps
  working either way — do this only when the owner wants a public
  name.

## P1-2 — Cloudflare Spend Management alert (Workers Paid)

> The earlier R2 billing alert is **SUPERSEDED** — R2 is no longer
> the storage plan, so there is no R2 billing alert to set. The
> remaining cost control is the Workers Spend Management
> limit/alert (runbook §3).

- **Service / account needed:** the same Cloudflare account (P0-2).
- **Official dashboard:** https://dash.cloudflare.com → Manage
  Account → Billing → Spend Management (Workers row).
- **Exact value required:** a monthly spending limit (suggested
  $10–$20) plus a notification email the owner actually reads
  (alerts fire at 80% and 100%).
- **Free / payment:** free. No other provider on this list has a
  card on file without owner approval.
- **Steps:** set the limit/alert the day Workers Paid is enabled
  (P0-2 / runbook §3). Note the trade-off: a tripped limit pauses
  the Worker's dynamic paths until the owner acts.

## P2-1 — Rotation / break-glass record (operations hygiene)

- **What it is:** a private, owner-held record (not in the repo) of:
  secret names (never values), where each was created, its rotation
  date, and who holds break-glass access to each provider account.
- **Why it matters:** `BETTER_AUTH_SECRET` rotation signs everyone
  out; a lost `SUPABASE_SECRET_KEY` or `RESEND_API_KEY` cannot be
  viewed again — only revoked and recreated. The record is what
  makes those operations calm instead of emergencies.
- **Steps:** after the P0 items are set, the owner records the
  creation dates and stores the record with their other credentials.
  No Muse action is needed.

---

## What NOT to provide

- **Account passwords** (Neon, Cloudflare, Google, Resend, Brevo)
  — Muse never needs them; the owner signs in to each dashboard
  themselves.
- **Recovery codes / 2FA secrets** — never share these with anyone,
  including Muse.
- **Unrestricted access** (a full Cloudflare API token, a Neon
  account login, an admin's session) — every item above names the
  minimum that works.
- **Real student documents or personal data** for testing — synthetic
  data only, until the owner approves a real-data test.

## Checklist for the owner (copyable)

- [ ] P0-1 Neon project created; pooled `DATABASE_URL` set as a Worker secret
- [ ] P0-2 Cloudflare account + Worker `uniconnect` created
- [ ] P0-3 Supabase bucket confirmed (private, 5 MB, JPEG/PNG/WebP); RLS zero-policy SQL verified; `SUPABASE_SECRET_KEY` set as a Worker secret by the owner; plain vars (`SUPABASE_URL`, `SUPABASE_STORAGE_BUCKET`, `STORAGE_DRIVER=supabase`) set
- [ ] P0-4 `BETTER_AUTH_SECRET` generated (`openssl rand -base64 32`); `BETTER_AUTH_URL` set; `VITE_AUTH_ENABLED=true`
- [ ] P0-5 Email provider chosen (Resend / Brevo); sender verified; provider key + `EMAIL_FROM` set; one OTP email confirmed **in the inbox**
- [ ] P0-6 `GEMINI_API_KEY` created (restricted to the Gemini API); set as a Worker secret; one synthetic verification run
- [ ] P0-7 First admin seeded via the SQL in `docs/BACKUP_RECOVERY.md` §5; `/admin` verified
- [ ] P1-1 Custom domain (only if wanted)
- [ ] P1-2 Cloudflare billing alert set
- [ ] P2-1 Rotation / break-glass record written
