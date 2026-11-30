-- 0018_notifications.sql — server-side in-app notifications + wider
-- email-outbox purposes + marks-sheet APPROVED state (2026-11-30).
--
-- Notification Gap Fix (owner-authorized): the four academic events
-- (routine publish, result publish, faculty marks submission, marks
-- approval decision) previously wrote ONLY audit_logs rows. This
-- migration adds the server-side `notifications` table those events
-- now write to (see src/lib/notifications.server.ts), widens the
-- `email_outbox` purpose/template CHECKs so the same events can also
-- enqueue email via the existing outbox + Brevo worker, and adds the
-- `APPROVED` marks-sheet state (+ `APPROVED` / `REOPENED` history
-- actions) that the marks approval decision needs — until now the
-- module had submit + return-for-correction only, so there was no
-- approve/reopen decision to notify about at all.
--
-- This migration is PURELY ADDITIVE and safe for existing data:
-- - CHECK constraints only GAIN values (no existing value is removed,
--   so no existing row can violate the new constraint). The constraint
--   names below are the deterministic Postgres auto-names for the
--   inline CHECKs in 0003 / 0015 (verified against a fresh PGLite run
--   2026-11-30: `email_outbox_purpose_check`,
--   `email_outbox_template_check`, `fac_marks_sheets_status_check`,
--   `fac_marks_submission_history_action_check`). `DROP ... IF EXISTS`
--   keeps a re-run safe.
-- - The new table is created empty; the new indexes are created with
--   IF NOT EXISTS.
-- - Nothing here deletes, updates, or drops any existing row, table,
--   or column. The real application c25b3803 is untouched.
-- - Idempotent: CREATE TABLE / CREATE INDEX use IF NOT EXISTS; the
--   constraint drops use IF EXISTS and the re-adds use a fixed name.
--
-- Duplicate suppression: the partial-unique index below is the
-- backstop — one (type, entity, user) notification can never exist
-- twice, so a retried publish/submit/approve cannot double-notify.
-- The outbox side is guarded in code (check-before-enqueue on
-- (purpose, entityId, recipient) while a row is queued/sending/sent);
-- the outbox has no entity column, so no equivalent DB constraint
-- exists there.
--
-- Notification types (see src/lib/notifications.server.ts):
--   routine_published, result_published, marks_submitted,
--   marks_approved, marks_returned, marks_reopened.
-- The six email purposes are the same six values.

-- 1. Server-side in-app notifications (one row per user per event).
create table if not exists notifications (
  id text primary key default gen_random_uuid()::text,
  user_id text not null references "user" (id) on delete cascade,
  type text not null
    check (type in ('routine_published', 'result_published',
                    'marks_submitted', 'marks_approved',
                    'marks_returned', 'marks_reopened')),
  title text not null,
  body text not null,
  entity_type text not null,
  entity_id text not null,
  is_read boolean not null default false,
  created_at timestamptz not null default now()
);

-- One notification per (event, user): a retried publish / submit /
-- approve inserts the same row again and is silently dropped
-- (INSERT ... ON CONFLICT DO NOTHING in the server code).
create unique index if not exists notifications_one_per_event_per_user_idx
  on notifications (type, entity_type, entity_id, user_id);

-- The inbox query: one user's notifications, newest first.
create index if not exists notifications_user_created_idx
  on notifications (user_id, created_at desc);

-- 2. email_outbox purpose + template: add the six notification
--    purposes. Old values are kept verbatim.
alter table if exists email_outbox
  drop constraint if exists email_outbox_purpose_check;
alter table if exists email_outbox
  add constraint email_outbox_purpose_check
  check (purpose in ('approval', 'rejection', 'password_reset', 'signup',
                     'routine_published', 'result_published',
                     'marks_submitted', 'marks_approved',
                     'marks_returned', 'marks_reopened'));
alter table if exists email_outbox
  drop constraint if exists email_outbox_template_check;
alter table if exists email_outbox
  add constraint email_outbox_template_check
  check (template in ('approval', 'rejection', 'password_reset', 'signup',
                      'routine_published', 'result_published',
                      'marks_submitted', 'marks_approved',
                      'marks_returned', 'marks_reopened'));

-- 3. fac_marks_sheets status: add 'APPROVED' (an approved sheet is
--    locked like a submitted one — it is not in EDITABLE).
alter table if exists fac_marks_sheets
  drop constraint if exists fac_marks_sheets_status_check;
alter table if exists fac_marks_sheets
  add constraint fac_marks_sheets_status_check
  check (status in ('DRAFT', 'SUBMITTED_TO_ADMIN',
                    'RETURNED_FOR_CORRECTION', 'APPROVED'));

-- 4. fac_marks_submission_history action: add 'APPROVED' and
--    'REOPENED' (reopen returns an APPROVED sheet to
--    RETURNED_FOR_CORRECTION with a reason; the history row records
--    that it was a reopen, not a first return).
alter table if exists fac_marks_submission_history
  drop constraint if exists fac_marks_submission_history_action_check;
alter table if exists fac_marks_submission_history
  add constraint fac_marks_submission_history_action_check
  check (action in ('SUBMITTED', 'RETURNED_FOR_CORRECTION',
                    'APPROVED', 'REOPENED'));
