-- UniConnect Phase 2g (A8 / A9 modified): faculty account-deletion
-- requests (request + admin-approved anonymization, NOT immediate hard
-- delete; student deletion is out of scope).
--
-- Adds `faculty_deletion_requests`: one row per deletion request from a
-- faculty member. Status CHECK is ('pending','approved','rejected').
-- A partial unique index admits at most one PENDING request per user,
-- so a faculty member cannot stack requests while one awaits review;
-- a decided request never blocks a later one (a rejection reactivates
-- the account, and the faculty member may request again).
--
-- FK discipline (Phase 1 §13 / final update §11.6): the "user" row is
-- KEPT on anonymization — name becomes "Deleted User" and the email a
-- non-routable placeholder — so no FK here needs cascade semantics.
-- Both FKs are plain references (NO ACTION): a hard delete of the user
-- or the faculty profile is REFUSED while a request exists, so the
-- request record can never be destroyed by the anonymization it
-- records. The academic history the request protects (enrollments,
-- result_records, cgpa_records, fac_attendance_records,
-- fac_marks_sheet_entries, result_corrections, audit_logs,
-- admin_reviews, upload rows) is preserved verbatim by the
-- anonymization itself (see `src/lib/admin/deletion-requests.server.ts`);
-- this table only records the request and its decision.
--
-- Additive only, IF NOT EXISTS, idempotent. No backfill: no deletion
-- request existed before this table. Never reuse number 0023 or 0024
-- (dropped per A5/A15).

create table if not exists faculty_deletion_requests (
  id text primary key default gen_random_uuid()::text,
  user_id text not null references "user" (id),
  faculty_profile_id text not null references fac_faculty_profiles (id),
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'rejected')),
  reason text,
  review_reason text,
  requested_at timestamptz not null default now(),
  reviewed_by text references "user" (id) on delete set null,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- At most one PENDING request per faculty member.
create unique index if not exists faculty_deletion_requests_one_pending_per_user
  on faculty_deletion_requests (user_id)
  where status = 'pending';

create index if not exists faculty_deletion_requests_status_idx
  on faculty_deletion_requests (status, requested_at desc);

create index if not exists faculty_deletion_requests_user_idx
  on faculty_deletion_requests (user_id, requested_at desc);
