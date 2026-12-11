-- 0029: re-registration / live-row migration (P-10, AUD-D7).
--
-- Owner brief 2026-12-10 22:13 §3.5 + final completion brief 2026-12-11:
-- implement the P-10 plan (plan-p10-0029-re-registration-2026-12-10.md).
-- Lands WITH the live-row rule in code, the 3-attempt cap (ledger
-- below), and the H-28 harness update — never the migration alone.
--
-- (1) Drop the inline UNIQUE on `fac_faculty_profiles.user_id`
-- (`fac_faculty_profiles_user_id_key`, migration 0015:38). A rejected
-- faculty member re-registering creates a SECOND profile row for the
-- same user; the UNIQUE refused it. It is replaced by the partial
-- unique index below: at most one LIVE profile row per user; REJECTED
-- rows accumulate as history and never block a new application.
-- (2) Partial unique index `uq_fac_faculty_profiles_live_user`:
-- at most one row per user with approval_status in
-- ('PENDING','APPROVED','SUSPENDED').
-- (3) Attempt-ledger table `re_registration_attempts`: one row per
-- submission (attempt 0 is the original registration and has NO
-- ledger row); attempt numbers are assigned IN THE SUBMIT
-- TRANSACTION, consumed at submit, never derived later. A grant row
-- (attempt_no NULL, granted_by set) raises that user's cap by one.
-- Logins never count. The ledger is append-only: rows are never
-- updated and never deleted.
--
-- ONE-WAY after the first re-registration: once two profile rows
-- exist for one user, the dropped UNIQUE cannot be restored without
-- data surgery. Rolling back 0029 before any re-registration is a
-- plain migration-down (recreate the UNIQUE, drop the partial index,
-- drop the ledger table); after the first re-registration the
-- rollback plan is: do not roll back; fix forward.
--
-- NUMBERING: 0029 is the first of the P-0 reserved order
-- 0029 -> 0031 -> 0032. Landing it self-expires the Q-014 narrow
-- exception for 0033/0034 and the P-1 exception for 0030; the
-- validator must pass cleanly once 0031/0032 land as well.
-- Additive except for the deliberate UNIQUE drop above. Every
-- statement is IF NOT EXISTS / IF EXISTS, so re-applying is safe.
alter table if exists fac_faculty_profiles
  drop constraint if exists fac_faculty_profiles_user_id_key;

create unique index if not exists uq_fac_faculty_profiles_live_user
  on fac_faculty_profiles (user_id)
  where approval_status in ('PENDING', 'APPROVED', 'SUSPENDED');

create table if not exists re_registration_attempts (
  id text primary key default gen_random_uuid()::text,
  user_id text not null references "user" (id) on delete cascade,
  applicant_kind text not null check (applicant_kind in ('student', 'faculty')),
  -- Attempt number assigned in the submit transaction (1, 2, 3, ...).
  -- NULL only for an admin grant row (see granted_by), which raises
  -- the cap by one instead of consuming an attempt.
  attempt_no integer check (attempt_no is null or attempt_no > 0),
  verification_request_id text references verification_requests (id) on delete set null,
  granted_by text references "user" (id) on delete set null,
  granted_reason text,
  created_at timestamptz not null default now(),
  check (
    (attempt_no is not null and granted_by is null)
    or (attempt_no is null and granted_by is not null)
  )
);

-- Two concurrent submits for the same user must not both claim the
-- same attempt number: the unique index is the backstop, the second
-- insert fails 23505 and the submit maps it to the generic duplicate
-- (SEC-29), exactly like the student-ID race in registerStudent.
create unique index if not exists uq_re_registration_attempts_no
  on re_registration_attempts (user_id, applicant_kind, attempt_no)
  where attempt_no is not null;

create index if not exists re_registration_attempts_user_idx
  on re_registration_attempts (user_id, applicant_kind, created_at desc);
