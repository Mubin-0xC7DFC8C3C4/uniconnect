-- 0005_indexes.sql — hot-path indexes (Wave 1 fix 5).
--
-- 1. verification_requests(user_id, submitted_at desc): the per-user
--    status / recovery lookups (`where user_id = $1 order by
--    submitted_at desc`) and the one-open-request checks run on every
--    status poll and recovery read.
-- 2. "user"(lower(email)): the registration duplicate-email check and
--    the password-reset user lookup both filter on lower(email); without
--    an expression index each is a sequential scan.
--
-- Both are CREATE INDEX IF NOT EXISTS, so the file is re-runnable (the
-- validator applies every migration twice).
create index if not exists verification_requests_user_id_submitted_idx
  on verification_requests (user_id, submitted_at desc);
create index if not exists "user_email_lower_idx"
  on "user" (lower(email));
