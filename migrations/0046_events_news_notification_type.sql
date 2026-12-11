-- 0046: admit the events/news publication notification type
-- (Part 3, owner directive 2026-12-12 ~01:11 +06).
--
-- Publishing an event/news created ZERO notifications: `setStatusImpl`
-- (src/lib/events-news/server.ts) was a status-flip + audit only and
-- was never wired into the notification system (migration 0018). The
-- fix adds one new notification type, `events_news_published`, and
-- widens the three CHECKs that enumerate the allowed values so the
-- new type can be written to `notifications` and enqueued in
-- `email_outbox` (in-app + Brevo email, like routine/result publish).
--
-- This migration is PURELY ADDITIVE and safe for existing data:
-- - CHECK constraints only GAIN one value ('events_news_published');
--   no existing value is removed, so no existing row can violate the
--   new constraint. The constraint names below were verified against
--   the live production database (2026-12-12, read-only):
--   `notifications_type_check`, `email_outbox_purpose_check`,
--   `email_outbox_template_check`. `DROP ... IF EXISTS` keeps a
--   re-run safe, and the re-adds use the same fixed names.
-- - Idempotent: the drops use IF EXISTS and the re-adds are guarded
--   by an existence check, so re-applying is a no-op.
-- - Nothing here deletes, updates, or drops any existing row, table,
--   or column.
--
-- NUMBERING: 0046 lands after 0045, in sequence. The next free number
-- after 0046 is 0047; assign before implementation, not during.
do $$
begin
  if exists (
    select 1 from pg_constraint
     where conname = 'notifications_type_check'
  ) then
    alter table notifications drop constraint notifications_type_check;
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'notifications_type_check'
  ) then
    alter table notifications
      add constraint notifications_type_check
      check (type in ('routine_published', 'result_published',
                      'marks_submitted', 'marks_approved',
                      'marks_returned', 'marks_reopened',
                      'events_news_published'));
  end if;
end $$;

do $$
begin
  if exists (
    select 1 from pg_constraint
     where conname = 'email_outbox_purpose_check'
  ) then
    alter table email_outbox drop constraint email_outbox_purpose_check;
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'email_outbox_purpose_check'
  ) then
    alter table email_outbox
      add constraint email_outbox_purpose_check
      check (purpose in ('approval', 'rejection', 'password_reset', 'signup',
                         'routine_published', 'result_published',
                         'marks_submitted', 'marks_approved',
                         'marks_returned', 'marks_reopened',
                         'events_news_published'));
  end if;
end $$;

do $$
begin
  if exists (
    select 1 from pg_constraint
     where conname = 'email_outbox_template_check'
  ) then
    alter table email_outbox drop constraint email_outbox_template_check;
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'email_outbox_template_check'
  ) then
    alter table email_outbox
      add constraint email_outbox_template_check
      check (template in ('approval', 'rejection', 'password_reset', 'signup',
                          'routine_published', 'result_published',
                          'marks_submitted', 'marks_approved',
                          'marks_returned', 'marks_reopened',
                          'events_news_published'));
  end if;
end $$;
