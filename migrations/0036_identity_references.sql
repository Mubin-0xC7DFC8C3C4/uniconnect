-- 0036: restricted identity references (Q-007).
--
-- Proposal: proposal-restricted-identity-reference-q007-2026-12-10.md.
-- A restricted identity reference is a privacy-preserving handle
-- (`rir_` + 128-bit random token) that lets the platform talk about a
-- person after their account has been anonymized, WITHOUT exposing
-- who they are. It is not a login identifier, not a replacement for
-- the `"user"` row, and not a way to re-identify someone without
-- authorization.
--
-- - `reference`: `rir_<26 lowercase base32 chars>`, UNIQUE. Random —
--   no personal data is encoded in it (no initials, no roll digits,
--   no dates). Safe to appear in audit rows and exports.
-- - `subject_user_id`: the mapping is the sensitive asset — it is the
--   only place linking a reference back to a user. It is readable
--   ONLY via the dedicated server function
--   (`resolveIdentityReference`, platform-admin-only, per-reveal
--   audit row, no bulk reveal).
-- - One reference per person, ever (`unique (subject_user_id)`). A
--   second reference would fork their history.
-- - Minting moment: on anonymization (inside the same transaction as
--   the deletion approval), so an anonymized account never exists
--   without its reference.
-- - Revocation keeps the row (`revoked_at` set, never deleted) so old
--   audit rows remain interpretable; re-issuance is an owner decision,
--   never automatic.
--
-- NUMBERING: 0036 lands after 0035, in sequence. Additive only;
-- re-applying is safe.
create table if not exists identity_references (
  id text primary key default gen_random_uuid()::text,
  reference text not null,
  subject_user_id text not null references "user" (id) on delete cascade,
  subject_kind text not null check (subject_kind in ('student', 'faculty')),
  created_by text references "user" (id) on delete set null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoked_reason text,
  unique (reference),
  unique (subject_user_id)
);
