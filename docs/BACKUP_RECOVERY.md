# UniConnect — Backup & Recovery

> Stream D, 2026-11-28. Read with `docs/DEPLOYMENT_CHECKLIST.md`
> (deployment + rollback) and `docs/ACCESS_REQUIREMENTS.md` (the
> accounts and access needed to perform any step here). **Nothing in
> this document has been executed against a production database** —
> no production database exists yet, and no credentials exist in this
> environment. Every procedure below is documented steps only; run
> them for the first time against a staging/branch copy, never
> directly against production, and only with the owner's explicit
> authorisation for that action.

## 1. What exists to back up (and where it lives)

| Data | Lives in | Backed up by |
| --- | --- | --- |
| All application data: `user`, `session`, `account`, `verification`, `student_profiles`, `verification_requests`, `id_documents` (metadata only), `otp_codes`, `admin_reviews`, `admin_roles`, `audit_logs`, `email_outbox`, `verification_status_tokens`, `_migrations` | Neon Postgres (project database) | §2 (pg_dump) + §3 (Neon branching / instant restore) |
| ID card image bytes | Cloudflare R2 bucket (`R2_BUCKET_NAME`, bound as `ID_IMAGES`) | §4 — the database holds only storage keys, sizes and SHA-256 hashes; a DB backup alone does NOT restore images |
| Worker configuration (secrets, variables, routes) | Cloudflare dashboard | §5 — record the secret *names* and variable values (never secret *values*) in the deployment record |
| Code + migrations | Git repo `Mubin-0xC7DFC8C3C4/uniconnect`, branch `main` | Normal git history; a deploy is always from a known commit SHA |

The single most common recovery mistake for this stack would be
restoring the database but not the R2 bucket (or vice versa): the
`id_documents.storage_key` rows would then point at missing objects,
and verification decisions could not be re-examined. Treat DB + R2
as one backup unit.

## 2. Database backup — pg_dump (Neon free tier)

Neon free tier has **no scheduled/automated backup export** to
download. Backups are manual `pg_dump` runs by an operator.

1. Open the Neon console (https://console.neon.tech) → project →
   **Connect**. Copy the connection string with **Connection pooling
   OFF** (the direct endpoint). `pg_dump` must use the direct
   endpoint: the pooled endpoint is a transaction-mode proxy and
   `pg_dump`'s multi-statement session does not run reliably through
   it.
2. Run (operator machine; never commit the file anywhere, never paste
   the connection string into chat):
   ```bash
   pg_dump "postgres://<user>:<password>@<direct-host>/<db>?sslmode=require" \
     --no-owner --no-privileges --format=custom \
     --file="uniconnect-backup-YYYY-MM-DD.dump"
   ```
   `--format=custom` keeps the dump restorable with `pg_restore`
   (table-selective restore is possible). A plain-text dump
   (`--format=plain`, no `--file` compression) is also acceptable if
   the operator prefers a greppable file — pick one and stay
   consistent.
3. Verify the dump immediately (a backup that has never been
   restore-tested is a rumour, not a backup):
   ```bash
   pg_restore --list "uniconnect-backup-YYYY-MM-DD.dump" | head
   # and, on a scratch branch DB (§3), a full trial restore.
   ```
4. Store the dump somewhere access-controlled (encrypted at rest,
   owner-controlled storage — e.g. the owner's encrypted drive).
   **The dump contains personal data** (names, emails, phones,
   student IDs, hashed OTPs, audit rows). It is never emailed, never
   put in the repo, never uploaded to a file host, and access is
   limited to the operator who needs it.
5. Frequency (recommended, owner to confirm): **before every
   production deploy that includes a migration, and at least weekly
   while real students are registering**. A deploy-time dump is the
   rollback companion to a migration: if the migration misbehaves,
   the pre-deploy dump is the way back.

### What pg_dump does NOT capture

- Neon project settings, branches, roles/passwords, and compute
  configuration — those live in the Neon console and are recreated
  by following `docs/ACCESS_REQUIREMENTS.md` §1.
- R2 objects (§4).
- Worker secrets (§5).

## 3. Neon branching & point-in-time restore (free tier)

Neon free tier includes **branching** (up to 10 branches) and
**instant restore** with **6 hours of history, capped at 1 GB of
changes** (per `docs/FREE_TIER_AND_DEPLOYMENT.md`, verified
2026-11-27). Both are the fastest recovery paths for "the data was
fine an hour ago".

### Restore to a point in time (data corruption / bad write)

1. Neon console → **Branches** → **Restore** (instant restore) →
   pick a timestamp within the last 6 hours → restore **to a NEW
   branch** (never restore over the production branch in place on
   the first attempt).
2. Point a staging copy of the app at the restored branch
   (`DATABASE_URL` with the branch's connection string) and verify:
   `_migrations` is complete, row counts look right
   (`select count(*) from student_profiles;` etc.), the review queue
   loads, a synthetic login works.
3. Only then switch production `DATABASE_URL` to the restored
   branch (Worker secret update + redeploy) — and take a `pg_dump`
   of the damaged production branch first, so the "bad" state is
   preserved for forensics.
4. Note the 6-hour limit honestly: **anything older than 6 hours
   cannot be instant-restored on the free tier.** That is exactly
   what the §2 `pg_dump` cadence covers. If the owner needs longer
   restore history, that is a paid Neon decision, not a Stream D
   call.

### Branch as a safe restore testbed

- Create a branch from production (`Branches` → `Create branch`),
  restore the §2 dump into it with `pg_restore`, run the app's
  migration validator and a synthetic login against it. This is how
  every restore procedure is proven **before** it is ever needed.
- Branches are copy-on-write and cheap; delete test branches when
  done so the 10-branch free-tier cap is not wasted.

### Compute suspension (quota exhaustion) is NOT data loss

If Neon suspends compute (CU-hours or egress used up), the data is
still there — the app just cannot reach it until the next billing
period or an owner-approved upgrade. Do not "recover" by recreating
the project: that destroys the data. Wait, or upgrade, per the
quota runbook in `docs/FREE_TIER_AND_DEPLOYMENT.md`.

## 4. R2 backup & recovery (ID card images)

- R2 has **no automatic backup**. The images are the only copy
  unless the operator makes one.
- Recommended operator procedure (monthly, and before any retention
  purge): list the bucket and copy its objects to owner-controlled
  encrypted storage. The bucket is private; the copy must use the
  same R2 API credentials (`R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`,
  `R2_SECRET_ACCESS_KEY`) via an S3-compatible tool — never via a
  public URL (none exists).
- **Consistency check after any restore:** every `id_documents`
  row must have a live object, and every object should have a row:
  ```sql
  -- rows whose image is missing from storage (checked by the app,
  -- not by SQL — the DB cannot see R2; verify with the storage
  -- adapter's exists() check per storage_key, or a bucket listing
  -- compared against this list):
  select storage_key, verification_request_id, side
  from id_documents order by uploaded_at;
  ```
- If an R2 object is lost with no backup copy, the damage is bounded
  and honest: the verification decision, reason and audit rows
  survive (they are in the DB), but the card image can never be
  re-examined — the student would have to resubmit. Never fabricate
  or "reconstruct" an ID image.
- R2 versioning is not enabled by default; do not rely on it. The
  backup copy is the protection.

## 5. Admin bootstrap (owner-provisioned — no sign-up page, no API grants)

There is **no admin sign-up page and no API endpoint that grants
admin rights** (the code only ever *reads* `admin_roles`:
`src/lib/auth/session.server.ts`, `src/lib/admin/review.server.ts`).
The first platform admin is created by the owner-provisioned
bootstrap script `scripts/bootstrap-admin.mjs`, which runs as the
last step of the deploy build (`npm run build`: `vite build` →
`db:migrate` → `db:bootstrap-admin`) when the owner has set the
`ADMIN_EMAIL` / `ADMIN_PASSWORD` secrets in the Render dashboard.
No real admin account is created by this document, and no
credentials are included. The admin signs in at the dedicated
`/admin/login` page with the provisioned email and password.

### Procedure

1. Owner sets, in the Render dashboard (service → Environment),
   before the first deploy:
   - `ADMIN_EMAIL` — the admin's email address (e.g. the registrar's
     email). **Never paste it in chat or commit it.**
   - `ADMIN_PASSWORD` — at least 12 characters, chosen by the owner.
     **Never paste it in chat or commit it.**
   - `ADMIN_NAME` (optional) — display name, default `UniConnect Admin`.
2. On the next deploy the build runs the bootstrap after the
   migrations. It is idempotent and fail-closed:
   - If the `ADMIN_*` vars are unset, it skips (exit 0) — normal on
     every deploy after the first.
   - If an `admin_roles` row already exists, it skips — it never
     creates a second admin and never overwrites one.
   - If the email already belongs to a `"user"` row, it FAILS — an
     existing account (e.g. a student) is never converted into an
     admin.
   - On success it creates, in one transaction: a `"user"` row
     (`emailVerified` true), a credential `"account"` row (password
     hashed with Better Auth scrypt), and a `platform_admin` row
     (university NULL, `granted_by` NULL — no admin exists yet to
     grant it). It logs only the email and user id, never the password.
3. Owner verifies: sign in at `/admin/login` with the provisioned
   credentials → `/admin` loads and the review queue is visible.
   Then **delete the `ADMIN_EMAIL`, `ADMIN_PASSWORD` and
   `ADMIN_NAME` vars from the Render dashboard** (they are no longer
   needed once the admin exists; keeping them costs nothing — the
   script skips when an admin exists — but deleting them is hygiene).
4. Granting further admins / moderators (only an existing platform
   admin can authorise this; the operator runs the SQL in the
   Supabase Dashboard SQL Editor):
   ```sql
   -- University moderator for Metropolitan University:
   insert into admin_roles (user_id, role, university, granted_by, granted_at)
   select u.id, 'university_moderator', 'Metropolitan University', g.id, now()
   from "user" u, "user" g
   where u.email = '<moderator personal email>'
     and g.email = '<granting admin personal email>';
   ```
   The `CHECK` constraint enforces the shape: a `platform_admin`
   must have `university IS NULL`; a `university_moderator` must
   have exactly one university. The moderator must already have a
   `"user"` row (they register as a normal student first, or the
   owner provisions them the same way — the bootstrap only ever
   creates a `platform_admin`).
5. Revoking: `delete from admin_roles where user_id = (select id
   from "user" where email = '<email>');` — then verify the user can
   no longer open `/admin`. Revocation removes the role row only;
   the user's student profile, decisions and audit rows are untouched.
   There must always be at least one platform admin; never revoke the
   last one without granting a replacement first.

### Why not Render Shell or a one-off job

Render Shell is **not available on free-tier services** (Render
docs: free web services do not support "Shell access via SSH or the
Render Dashboard"), and free services cannot run one-off jobs — so
there is no shell route to seed an admin. The build-time route
above needs no shell: the build already runs `db:migrate` against
the same `DATABASE_URL`, so the bootstrap runs in the same step,
after the migrations that create `admin_roles`.

### Safety notes

- Never grant `platform_admin` to a shared or service account.
- Never put admin credentials (there are none to put) in chat, docs
  or the repo. The seed contains an email address only.
- If the seed's `SELECT` inserts 0 rows, the email has no `"user"`
  row — the person must register/sign in first. Do not insert a
  `"user"` row by hand: Better Auth owns that table.

## 6. Retention & cleanup procedures

**Nothing cleans itself up automatically.** There is no cron, no
scheduled job, and no import-time side effect in this codebase.
Every cleanup below is an explicit operator action, run only after
the owner approves the window. "Never auto-delete" is a design rule,
not a missing feature.

### Retention policy — ID images (PROPOSED, NOT APPROVED)

**Proposed policy (recorded 2026-11-28, Stream D; owner decision still
pending): ID card images (`id_documents` rows + their R2 bytes) are kept
for 90 days after the FINAL verification decision, then purged.**

- **The clock starts at the final decision** — the request's `decided_at`
  for a terminal status: `approved`, `rejected`, or `auto_verified`.
  A request that is still open (`pending_review`, `manual_review`) or
  ended in `verification_failed` is **never** purged: `verification_failed`
  means verification never completed, so the documents may still be needed
  for a retry, and an open request is still being decided.
- **The purge is manual-only.** It runs only when an operator explicitly
  calls `purgeExpiredIdImages` (`src/lib/storage.server.ts`) after the
  owner approves the window. Verified 2026-11-28: the function has NO
  callers outside its own tests — no cron, no scheduled job, no
  `waitUntil` drain, no import-time trigger, no automatic trigger of any
  kind wires it up (grep for `purgeExpiredIdImages` finds only the
  definition, the tests, and doc references). **No purge has ever run,
  and no automatic deletion is implemented or will be implemented until
  the owner approves this policy.**
- **What a purge deletes, and what survives:** the R2 bytes and the
  `id_documents` rows for requests decided more than 90 days ago, plus
  one `ID_IMAGES_PURGED` audit row per request. The decision, the
  decision reason, admin review rows, and audit rows survive — the
  decision trail is never deleted with the images.
- **Outbox mail is a separate 90-day rule** (see the table): `sent`
  outbox rows may be deleted when older than 90 days, only after owner
  approval, because they hold `provider_message_id` (delivery proof).

| Data | Cleanup rule | What is kept | Status |
| --- | --- | --- | --- |
| `email_outbox` — `sent` rows | May be deleted when older than 90 days, only after owner approval. They hold `provider_message_id` (delivery proof) — deleting them loses that proof for old mail. | The decision itself lives in `audit_logs` + `admin_reviews`; deleting a `sent` outbox row does not delete the decision. | Proposed; no code exists |
| `email_outbox` — `failed` rows | **Never bulk-delete.** A `failed` row may be an unsent decision email. Investigate each one; re-queue with `requeueOutboxEmail` (admin "Send queued emails" action) or, if the student no longer needs it, delete individually with a note in `audit_logs`. | `last_error` until resolved. | Operator action only |
| `email_outbox` — `queued` / `sending` rows | **Never delete.** These are mail the system still owes. | — | Forbidden |
| `otp_codes` | Safe to delete rows where `consumed_at IS NOT NULL` **or** `expires_at < now()`. Codes live 10 minutes (`OTP_CODE_TTL_MINUTES = 10`, `src/lib/auth/password-reset.server.ts`), max 5 attempts. Never delete a live (unexpired, unconsumed) code. | Nothing needs keeping — a code is single-use by design. | Safe manual SQL; no auto job |
| `audit_logs` | **Never auto-delete, never bulk-delete.** Append-only decision trail. Any prune requires owner approval, a full export first, and a recorded reason. | Everything, by default, indefinitely. | Forbidden without owner approval + export |
| `verification_status_tokens` | Safe to delete rows where `expires_at < now()` (7-day TTL) or `consumed_at IS NOT NULL`. Rows cascade-delete with their `verification_requests` row anyway. | Nothing — the token is single-application and worthless after expiry/consumption. | Safe manual SQL |
| `id_documents` + R2 bytes | Only via `purgeExpiredIdImages` (`src/lib/storage.server.ts`), only after the owner approves the retention window. **Proposed default: 90 days after the FINAL decision** (`approved` / `rejected` / `auto_verified`). `verification_failed` and still-open requests are **never** purged. Purging deletes bytes + `id_documents` rows and writes one `ID_IMAGES_PURGED` audit row per request. | Decision, decision reason, admin review rows, audit rows — the decision trail survives the purge. | **PROPOSED, NOT APPROVED.** No purge runs automatically; no purge has ever run. |
| `"user"` / `"session"` / `"account"` / `"verification"` | Better Auth manages these (session `expiresAt`). No manual cleanup. Deleting a `"user"` row cascades to their profile, requests, documents, OTPs and roles — **never delete a user row to "clean up"**; suspend via `student_profiles.status = 'suspended'` instead. | — | Forbidden (manual user deletion) |
| `student_profiles` | Never delete. Status changes (`pending_review` → `active` / `rejected` / `suspended`) are the lifecycle. | — | Forbidden |

### Cleanup SQL (manual, operator-only, after approval)

```sql
-- Expired/consumed OTP codes (safe):
delete from otp_codes where consumed_at is not null or expires_at < now();

-- Expired/consumed status tokens (safe):
delete from verification_status_tokens where consumed_at is not null or expires_at < now();

-- Sent outbox rows older than 90 days (ONLY after owner approval):
delete from email_outbox where status = 'sent' and sent_at < now() - interval '90 days';

-- NEVER run anything like:
--   delete from audit_logs ...        (decision trail)
--   delete from "user" ...            (cascades to everything)
--   delete from email_outbox where status in ('queued','sending')  (mail owed)
```

Always `select count(*)` with the same `where` clause first, record
the count, and keep the pre-cleanup `pg_dump` (§2) until the next
backup cycle confirms the system is healthy.

## 7. Disaster recovery — scenario playbook

| Scenario | First action | Recovery |
| --- | --- | --- |
| Bad deploy (app errors / wrong behaviour) | Note the failing behaviour; do not touch the DB. | Redeploy the previous known-good commit (see `docs/DEPLOYMENT_CHECKLIST.md` §8). Migrations are NOT rolled back by a code rollback. |
| Bad migration applied | Stop deploys. Take a `pg_dump` of the current (damaged) state first. | Write a NEW corrective migration; or restore the pre-deploy §2 dump into a branch, verify, and switch `DATABASE_URL` to it (§3). Never hand-edit live schema to "make it match". |
| Neon compute suspended (quota) | Confirm in the Neon console (Monitoring → suspended). | Wait for the next billing period, or owner-approved upgrade. Do not recreate the project. |
| Neon project / branch accidentally deleted | Do not recreate and re-migrate from scratch while a dump exists. | Restore the latest §2 dump into a fresh Neon project; recreate the R2 bucket binding name; re-run the deploy pipeline so `_migrations` is recorded consistently. |
| R2 bucket deleted / objects lost | Stop new registrations (images cannot be stored). | Recreate the bucket with the exact same name; restore objects from the §4 backup copy; verify every `id_documents.storage_key` resolves. Unrecoverable objects: affected students resubmit (decision rows survive). |
| Worker secrets lost / rotated wrongly | App fails closed (DB/email/Gemini errors, health `degraded`). | Re-enter secrets from the deployment record (§5); redeploy; run post-deployment verification. If a secret leaked, revoke + rotate at the provider first. |
| Admin locked out (no admin can sign in) | Check `admin_roles` in the Neon SQL Editor. | Re-run the §5 seed for a known-good admin email (or restore that user's access). Never disable the admin gate to "fix" access. |
| Email provider quota hit (Resend 100/day / Brevo 300/day) | Check `email_outbox` depth; mail is queued, not lost. | Wait for the daily reset; use the admin "Send queued emails" action to drain. Do not switch providers mid-queue without draining first. |

## 8. Recovery testing (prove it before you need it)

- [ ] Quarterly (or before each term's registration rush): restore
      the latest `pg_dump` into a fresh Neon branch, point a staging
      build at it, and run the synthetic registration → review →
      approve flow end to end.
- [ ] After every restore test, record: date, dump file, branch name,
      result, and any gap found. A gap found in a test is a fix; a gap
      found in a real incident is an outage.
- [ ] The restore test must include one R2 object round-trip
      (upload a synthetic image, confirm it is listed, delete the
      test object afterwards).
