-- 0047: student self-deletion cycles ledger + 'deleted' profile status
-- (Part 2, owner directive 2026-12-12 ~01:11 +06).
--
-- A student may delete their own account from Settings and sign up
-- again, up to 5 times; the 6th sign-up attempt requires admin
-- approval (an admin grant, see src/lib/registration/
-- self-deletion-ledger.server.ts). The counter must survive the
-- deletion itself, so it is keyed by NORMALIZED EMAIL + NORMALIZED
-- STUDENT ID -- not by user_id: anonymization keeps the old "user"
-- row under a placeholder email and the next registration creates a
-- NEW user row. A row is written in the deletion transaction (cycle
-- consumed at deletion). Grant rows (cycle_no NULL, granted_by set)
-- raise that pair's cap by one each, mirroring re_registration_attempts
-- (0029). Append-only: rows are never updated and never deleted.
--
-- Also widens the student_profiles.status CHECK to admit 'deleted'
-- (strict superset -- no existing row is re-validated into failure)
-- and allows phone to be cleared on anonymization (DROP NOT NULL is
-- a no-op when re-applied). The student_id is released at deletion
-- by overwriting it with a tombstone (see self-deletion.server.ts):
-- the old profile's UNIQUE / normalized indexes would otherwise
-- 409 every re-registration with the same student ID.
--
-- NUMBERING: 0047 lands after 0046, in sequence. The next free number
-- after 0047 is 0048; assign before implementation, not during.
create table if not exists student_self_deletion_cycles (
  id text primary key default gen_random_uuid()::text,
  email_normalized text not null,
  student_id_normalized text not null,
  previous_user_id text references "user" (id) on delete set null,
  -- Cycle number assigned in the deletion transaction (1, 2, 3, ...).
  -- NULL only for an admin grant row (see granted_by), which raises
  -- the cap by one instead of consuming a cycle.
  cycle_no integer check (cycle_no is null or cycle_no > 0),
  granted_by text references "user" (id) on delete set null,
  granted_reason text,
  created_at timestamptz not null default now(),
  check (
    (cycle_no is not null and granted_by is null)
    or (cycle_no is null and granted_by is not null)
  )
);

-- Two concurrent deletions for the same pair must not both claim the
-- same cycle number: the unique index is the backstop, the second
-- insert fails 23505 and the deletion maps it to a retryable conflict.
create unique index if not exists uq_student_self_deletion_cycles_no
  on student_self_deletion_cycles (email_normalized, student_id_normalized, cycle_no)
  where cycle_no is not null;

create index if not exists student_self_deletion_cycles_lookup_idx
  on student_self_deletion_cycles (email_normalized, student_id_normalized, created_at desc);

do $$
declare
  chk text;
begin
  select conname into chk from pg_constraint
   where conrelid = 'student_profiles'::regclass
     and pg_get_constraintdef(oid) like '%status%';
  if chk is not null then
    execute format('alter table student_profiles drop constraint %I', chk);
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'student_profiles_status_check'
  ) then
    alter table student_profiles
      add constraint student_profiles_status_check
      check (status in ('pending_review', 'active', 'rejected', 'suspended', 'deleted'));
  end if;
end $$;

alter table student_profiles alter column phone drop not null;
