-- 0013_activation.sql — activation link + session + OTP-on-approval (2026-11-29).
--
-- Registration-workflow redesign (owner brief 2026-11-29 22:11 +06, decisions
-- D1-D4 + activation-link resilience requirement): the student flow is now
--   register (no OTP) -> admin approves -> activation link by email ->
--   OTP on the activation page -> account active -> login -> dashboard.
-- Gemini is permanently out of scope; ID verification is manual admin review.
--
-- This migration is PURELY ADDITIVE and safe for existing data:
-- - CHECK constraints only GAIN values (no existing value is removed, so no
--   existing row can violate the new constraint).
-- - New tables are created empty.
-- - New columns are NULLABLE and added with IF NOT EXISTS; existing rows
--   keep NULL there (no UPDATE of existing rows, no backfill).
-- - One partial unique index is dropped + recreated with a WIDER predicate
--   (it can only admit MORE rows as "open" — it cannot newly reject a row
--   that was previously allowed, because the new predicate is a superset
--   of the old one for any single user: a user could only have one
--   non-terminal request before, and the code still creates at most one).
-- - Nothing here deletes, updates, or drops any existing row, table, or
--   column. The real application c25b3803 (pending_review) is untouched.
-- - Idempotent: CREATE TABLE / ADD COLUMN / CREATE INDEX use IF NOT EXISTS;
--   the constraint drops use IF EXISTS and the re-adds use a fixed name.
--
-- Tables / columns added:
-- - activation_tokens: the 7-day single-use LINK token emailed on approval.
--   Only the SHA-256 hash is stored; the plaintext is returned once and
--   never stored or logged. Consumed when it creates an activation session,
--   so one link can never create a second independent session.
-- - activation_sessions: the 60-minute SESSION token the OTP page uses.
--   Stored hashed; survives browser refresh / tab close (kept in the
--   browser's localStorage); consumed when the OTP activates the account.
-- - verification_requests.activation_email_status / activation_email_error /
--   activation_email_sent_at: the outcome of the last approval-email send
--   attempt (direct send after the approval transaction commits). The
--   Admin panel displays a failure here and offers a Resend action.
--
-- NUMBERING: 0013 follows 0012 (0006-0011 remain reserved for the stashed
-- faculty migrations). Picked up automatically by both appliers
-- (scripts/migrate.mjs sorts by basename; src/lib/db.ts globs
-- /migrations/*.sql) — no registry edit needed.
--
-- CHECK-constraint names below are the deterministic Postgres auto-names
-- for the inline CHECKs in 0002 (verified against a fresh PGLite run
-- 2026-11-29: `verification_requests_status_check`,
-- `otp_codes_purpose_check`). `DROP ... IF EXISTS` keeps a re-run safe.

-- 1. verification_requests.status: add the activation lifecycle states.
--    pending_review -> approved -> pending_email_verification -> active
--    (plus rejected). The profile (student_profiles.status) does NOT gain
--    these values — it stays pending_review until activation, then active.
alter table if exists verification_requests
  drop constraint if exists verification_requests_status_check;
alter table if exists verification_requests
  add constraint verification_requests_status_check
  check (status in ('pending_review', 'manual_review', 'auto_verified',
                    'verification_failed', 'rejected', 'approved',
                    'pending_email_verification', 'active'));

-- 2. otp_codes.purpose: add 'activation' (the OTP issued when the student
--    opens the activation link). A distinct purpose so a signup /
--    password-reset code can never verify an activation and vice versa.
alter table if exists otp_codes
  drop constraint if exists otp_codes_purpose_check;
alter table if exists otp_codes
  add constraint otp_codes_purpose_check
  check (purpose in ('signup_email', 'password_reset', 'phone_change',
                     'login', 'activation'));

-- 3. Activation LINK tokens (7-day, single-use, hashed at rest).
create table if not exists activation_tokens (
  token_hash text primary key,
  verification_request_id text not null
    references verification_requests (id) on delete cascade,
  user_id text not null references "user" (id) on delete cascade,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

-- At most ONE live (unconsumed) link token per verification request.
-- This is what guarantees never more than one valid activation link per
-- application: issuing a fresh link first revokes the old one (sets
-- consumed_at) in the same transaction.
create unique index if not exists activation_tokens_one_live_per_request_idx
  on activation_tokens (verification_request_id)
  where consumed_at is null;

create index if not exists activation_tokens_request_idx
  on activation_tokens (verification_request_id);

-- 4. Activation SESSION tokens (60-minute, hashed at rest).
--    Created once per link token when the link is opened; the OTP page
--    uses the session token (not the link token) for verify/resend, so a
--    refresh / tab close / network failure does not strand the student.
create table if not exists activation_sessions (
  session_token_hash text primary key,
  verification_request_id text not null
    references verification_requests (id) on delete cascade,
  user_id text not null references "user" (id) on delete cascade,
  activation_token_hash text not null
    references activation_tokens (token_hash) on delete cascade,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

-- At most ONE live (unconsumed) activation session per verification
-- request. Re-opening a consumed link while its session is live returns
-- THAT session (resume); it never creates a second one.
create unique index if not exists activation_sessions_one_live_per_request_idx
  on activation_sessions (verification_request_id)
  where consumed_at is null;

create index if not exists activation_sessions_request_idx
  on activation_sessions (verification_request_id);

-- 5. Approval-email delivery outcome on the verification request.
--    Set by the decision / resend path after each approval-email send
--    attempt (success or failure). NULL means no attempt has been recorded.
alter table if exists verification_requests
  add column if not exists activation_email_status text
  check (activation_email_status is null
         or activation_email_status in ('sent', 'failed'));
alter table if exists verification_requests
  add column if not exists activation_email_error text;
alter table if exists verification_requests
  add column if not exists activation_email_sent_at timestamptz;

-- 6. One-open-request rule across the new lifecycle: 'approved' and
--    'pending_email_verification' are undecided states too, so they join
--    the partial unique index. The predicate is a SUPERSET of the old one
--    (pending_review, manual_review), so no previously-allowed row becomes
--    a violation.
drop index if exists verification_requests_one_open_per_user_idx;
create unique index if not exists verification_requests_one_open_per_user_idx
  on verification_requests (user_id)
  where status in ('pending_review', 'manual_review', 'approved',
                   'pending_email_verification');
