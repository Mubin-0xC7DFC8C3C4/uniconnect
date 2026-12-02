-- 0020_restore_student_activation.sql — restore the post-approval activation
-- flow + make rejection re-appliable (2026-11-30).
--
-- OWNER BRIEF 2026-11-30 §3 — SUPERSEDES TWO EARLIER DECISIONS:
-- (a) D1 (rejection is terminal with NO self-service reapplication) is
--     superseded IN PART: rejection stays terminal for the OLD request —
--     a decided request can never be re-decided — but the applicant may
--     now open a NEW request by re-registering with the same email and
--     student ID. The code change (same change-set) implements that in
--     `registerStudent()` (`src/lib/registration/register.server.ts`):
--     a rejected email re-registers as a new application on the SAME
--     "user" row (profile updated in place, new verification_requests
--     row, credential password replaced, sessions revoked, old
--     activation tokens/sessions and live activation OTPs consumed).
--     The rejected request, its admin_reviews, its audit rows and its
--     ID documents are all preserved — history is never deleted.
-- (b) The 2026-11-30 ~12:11 correction (migration 0019, direct login on
--     approval) is superseded: the student post-approval OTP /
--     activation-link workflow is RESTORED (Agent A, parallel change):
--       register -> admin approves -> status pending_email_verification
--       -> activation link by email -> OTP on the activation page
--       -> account active -> login -> dashboard.
--     A re-registered application goes through that SAME full workflow.
--
-- THIS MIGRATION IS PURELY ADDITIVE / NORMALISING and safe for existing data:
-- - (1) The verification_requests status CHECK is re-asserted with the
--     exact predicate 0013 introduced (it already admits
--     'pending_email_verification' and 'active'); the drop + re-add is
--     idempotent (DROP ... IF EXISTS, fixed constraint name) and changes
--     no value set, so no existing row can newly violate it.
-- - (2) The otp_codes purpose CHECK is re-asserted with the exact
--     predicate 0013 introduced (it already admits 'activation', the
--     OTP purpose the restored flow — and the faculty flow — use);
--     likewise idempotent, likewise no value removed.
-- - NO row is updated, deleted, or backfilled here. In particular the
--     0019 backfill is NOT re-run: an already-approved / already-active
--     account (e.g. the Fake Test Student grandfathered login-eligible
--     by 0019) is untouched by this file. Nothing is dropped: the
--     "user".email UNIQUE constraint and the case-insensitive student-ID
--     unique index are RETAINED — they are the guarantees that make the
--     re-registration path necessary and safe (reuse the same row, never
--     a second row). The one-open-request partial unique index already
--     admits a new pending_review request after the previous one is
--     'rejected' (rejected is not in its predicate), so no index change
--     is needed for re-registration.
-- - Idempotent: the whole file re-applies cleanly (validator applies
--     every migration twice).
--
-- CHECK-constraint names are the deterministic Postgres auto-names for
-- the inline CHECKs (verified by the 0013 pattern:
-- `verification_requests_status_check`, `otp_codes_purpose_check`).

-- 1. verification_requests.status: re-assert the 0013 predicate, which
--    admits the restored activation lifecycle states.
alter table if exists verification_requests
  drop constraint if exists verification_requests_status_check;
alter table if exists verification_requests
  add constraint verification_requests_status_check
  check (status in ('pending_review', 'manual_review', 'auto_verified',
                    'verification_failed', 'rejected', 'approved',
                    'pending_email_verification', 'active'));

-- 2. otp_codes.purpose: re-assert the 0013 predicate, which admits
--    'activation' (restored student activation OTPs + faculty activation).
alter table if exists otp_codes
  drop constraint if exists otp_codes_purpose_check;
alter table if exists otp_codes
  add constraint otp_codes_purpose_check
  check (purpose in ('signup_email', 'password_reset', 'phone_change',
                     'login', 'activation'));
