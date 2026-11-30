-- 0019_direct_login_on_approval.sql — student approval means immediate login (2026-11-30).
--
-- Owner correction 2026-11-30 ~12:11 +06 (SUPERSEDES the 2026-11-29
-- activation-link redesign, D1-D4): the student post-approval OTP /
-- activation-link workflow is REMOVED entirely. The correct flow is
--   register (info + both ID images) -> Verification Pending ->
--   admin approves -> account IMMEDIATELY login-eligible ->
--   one approval email (approved + you can now log in) ->
--   student logs in directly with the existing email + password.
-- No OTP, activation code/link, extra verification step or second
-- approval is required after admin approval. Rejection stays terminal
-- (D1); pending/rejected students cannot sign in or reach authenticated
-- student functionality.
--
-- The CODE change (same deploy) makes the decision transaction itself
-- set, on APPROVE: `verification_requests.status = 'approved'` (kept),
-- `student_profiles.status = 'active'` + `activated_at = now()`, and
-- `"user"."emailVerified" = true`. Login already works from those two
-- facts: Better Auth `requireEmailVerification: true` and the session
-- gate admitting only profile status `active` are UNCHANGED.
--
-- This migration is PURELY ADDITIVE / NORMALISING and safe for existing data:
-- - (a) Rows decided under the old workflow with status
--   `pending_email_verification` are normalised to `approved`. Both
--   values are already in the one-open-request partial unique index
--   predicate, so no index violation can arise.
-- - (b) Already-approved students are backfilled to login-eligible
--   under the new rule: `"user"."emailVerified" = true` and
--   `student_profiles.status = 'active'` + `activated_at = now()`
--   where the profile is still `pending_review`. Guarded and
--   re-runnable: already-active accounts and already-verified users
--   are untouched (the profile update only touches `pending_review`
--   profiles; the user update only touches rows for approved
--   requests). This backfill activates the already-approved test
--   student (approved 2026-11-30) because admin approval now means
--   login-eligible.
-- - (c) NOTHING is dropped or removed: no CHECK value is removed
--   (`pending_email_verification` / `active` stay valid request
--   statuses for old rows), the `activation_tokens` /
--   `activation_sessions` tables, the `activation_email_*` columns and
--   the `activation` otp purpose are all RETAINED as unused legacy for
--   students (the faculty flow still uses the `activation` OTP purpose
--   via `issueActivationOtp`). No existing row is deleted; no column
--   or table is dropped. The real application c25b3803 (rejected by
--   the owner 2026-11-30) is untouched — it is not `approved` and not
--   `pending_email_verification`.
-- - Idempotent: plain UPDATEs with guards; a re-run is a no-op.

-- 1. Normalise old-workflow approvals: pending_email_verification -> approved.
update verification_requests
   set status = 'approved'
 where status = 'pending_email_verification';

-- 2. Backfill already-approved students to login-eligible: email verified.
update "user" u
   set "emailVerified" = true
  from verification_requests vr
 where vr.user_id = u.id
   and vr.status = 'approved'
   and u."emailVerified" is distinct from true;

-- 3. Backfill already-approved students to login-eligible: profile active.
update student_profiles sp
   set status = 'active',
       activated_at = now()
  from verification_requests vr
 where vr.user_id = sp.user_id
   and vr.status = 'approved'
   and sp.status = 'pending_review';
