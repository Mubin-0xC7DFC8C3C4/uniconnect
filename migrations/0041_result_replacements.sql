-- 0041: result replacement requests (D7, owner decision 2026-12-11).
--
-- Re-upload of the same Attempt requires Admin approval before
-- replacement. A replacement request records the published record to
-- be replaced, the PROPOSED NEW VALUES, who requested it, and the
-- decision. The currently published result stays live and unchanged
-- until the request is approved; a rejection leaves it untouched
-- and is recorded, never silently deleted.
--
-- Why proposed values, not a replacement row: the result identity
-- key (0039) forbids two rows with the same (student, course,
-- semester, session, attempt type, attempt number), so a corrected
-- re-upload can never exist as a second row with the same attempt
-- number — it is parked as a duplicate at the next free attempt
-- number. The request therefore carries the corrected values, and
-- approval updates the published record in place (old values kept
-- in `result_corrections` + `audit_logs`). The parked duplicate that
-- supplied the values is voided on approval (kept for audit).
--
-- `result_replacements`:
--   result_record_id      — the currently published record (the old result).
--   source_record_id      — the parked duplicate the values came from
--                           (nullable: a request can also be made with
--                           explicit values and no source record).
--   proposed_letter_grade / proposed_grade_point — the corrected values.
--   requested_by          — the Admin who requested the replacement.
--   request_reason        — why the replacement was requested.
--   status                — pending / approved / rejected.
--   decision_reason       — required on approve/reject; recorded in the
--                           audit log with old/new values.
--   decided_by / decided_at — the Super Admin who decided, and when.
-- At most one PENDING request may exist per published record (partial
-- unique index): a rejected request does not block a new one, but two
-- live requests for the same replacement can never exist.
--
-- NUMBERING: 0041 lands after 0040, in sequence. Additive only
-- (a new table + indexes); re-applying is safe.
create table if not exists result_replacements (
  id text primary key default gen_random_uuid()::text,
  result_record_id text not null references result_records (id) on delete cascade,
  source_record_id text references result_records (id) on delete set null,
  proposed_letter_grade text,
  proposed_grade_point numeric(4, 2) check (proposed_grade_point is null or (proposed_grade_point >= 0 and proposed_grade_point <= 4)),
  requested_by text not null references "user" (id),
  request_reason text,
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'rejected')),
  decision_reason text,
  decided_by text references "user" (id) on delete set null,
  requested_at timestamptz not null default now(),
  decided_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (source_record_id is null or source_record_id <> result_record_id)
);
create unique index if not exists result_replacements_one_pending_per_record
  on result_replacements (result_record_id) where status = 'pending';
create index if not exists result_replacements_status_idx
  on result_replacements (status, requested_at);
create index if not exists result_replacements_record_idx
  on result_replacements (result_record_id);
