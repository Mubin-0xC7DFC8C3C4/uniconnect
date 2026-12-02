-- 0021_reregistration_otp.sql — OTP-gated re-registration (2026-12-02).
--
-- OWNER DECISION H1 (2026-12-02): a rejected applicant may no longer
-- re-register with just email + student ID. Proof of inbox ownership is
-- required BEFORE any password replacement or new application is created:
-- a 6-digit OTP is sent to the rejected account's email, and on
-- successful verification the server issues a short-lived single-use
-- re-registration token. The full re-registration submit must present
-- that token; without a valid token the submit is refused with the
-- generic 409 DUPLICATE_REGISTRATION (SEC-29 — the response must not
-- confirm the email is rejected).
--
-- THIS MIGRATION IS PURELY ADDITIVE and safe for existing data:
-- - (1) The otp_codes purpose CHECK is widened with the exact predicate
--     0013 introduced plus the new 'reregistration' purpose (same
--     drop + re-add, idempotent, fixed constraint name as 0020). No
--     value is removed, so no existing row can newly violate it.
-- - (2) New table `reregistration_tokens`: one row per issued token.
--     Only the SHA-256 hash of the token is stored (plaintext is
--     returned once and never stored or logged — same contract as
--     `activation_tokens`). A token is bound to one user + email,
--     expires 30 minutes after issue, and is consumed (never deleted)
--     when a re-registration uses it. The partial unique index admits
--     at most one UNCONSUMED token per user; issuing a new token
--     consumes the old ones first (same transaction), so the index
--     never blocks a legitimate re-issue.
-- - NO row is updated, deleted, or backfilled here. No existing table
--     is altered beyond the CHECK widening. Idempotent: the whole file
--     re-applies cleanly (validator applies every migration twice).
--
-- CHECK-constraint name is the deterministic Postgres auto-name for the
-- inline CHECK (verified by the 0013 pattern: `otp_codes_purpose_check`).

-- 1. otp_codes.purpose: widen the 0013/0020 predicate with
--    'reregistration' (the OTP issued to a rejected applicant to prove
--    inbox ownership before re-registration). A distinct purpose so a
--    password-reset / activation code can never verify a re-registration
--    and vice versa.
alter table if exists otp_codes
  drop constraint if exists otp_codes_purpose_check;
alter table if exists otp_codes
  add constraint otp_codes_purpose_check
  check (purpose in ('signup_email', 'password_reset', 'phone_change',
                     'login', 'activation', 'reregistration'));

-- 2. reregistration_tokens: hashed single-use tokens (see header).
create table if not exists reregistration_tokens (
  token_hash text primary key,
  user_id text not null references "user" (id) on delete cascade,
  identifier text not null,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

-- At most one unconsumed token per user (an expired-but-unconsumed token
-- still counts — the issuer consumes old tokens before minting a new
-- one, so this never blocks a legitimate re-issue).
create unique index if not exists reregistration_tokens_one_live_per_user
  on reregistration_tokens (user_id)
  where consumed_at is null;
