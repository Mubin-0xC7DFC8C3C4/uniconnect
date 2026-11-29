-- UniConnect email outbox + retention support (0003).
--
-- Conventions (as in 0002): snake_case, timestamptz timestamps, TEXT ids,
-- CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS so re-running is
-- safe. Applied files are recorded by basename in _migrations and never run
-- again (see scripts/migrate.mjs / src/lib/db.ts).

-- ---------------------------------------------------------------------------
-- email_outbox: durable queue for outbound mail (approval / rejection /
-- password-reset / signup). The admin decision transaction INSERTs the row
-- (see src/lib/admin/review.server.ts); a worker drains it (see
-- src/lib/email-worker.server.ts). Delivery is NEVER claimed from an audit
-- row or a log line — a row becomes 'sent' only when the email provider
-- returns success (a provider message id).
--
-- SECRETS: template_data holds ONLY render inputs (student name, admin
-- reason, verification request id). It must NEVER hold a one-time code,
-- password, reset token or any other secret — the enqueue path rejects
-- secret-looking keys (see src/lib/email-outbox.server.ts), and OTP mail
-- keeps using the hashed otp_codes table, never this queue's payload.
-- The rendered body is built at SEND time from the template + data, so no
-- code/token is ever persisted here.
-- ---------------------------------------------------------------------------
create table if not exists email_outbox (
  id text primary key default gen_random_uuid()::text,
  recipient text not null,
  subject text not null,
  purpose text not null
    check (purpose in ('approval', 'rejection', 'password_reset', 'signup')),
  template text not null
    check (template in ('approval', 'rejection', 'password_reset', 'signup')),
  template_data jsonb not null default '{}'::jsonb,
  status text not null default 'queued'
    check (status in ('queued', 'sending', 'sent', 'failed')),
  attempts integer not null default 0 check (attempts >= 0),
  max_attempts integer not null default 5 check (max_attempts > 0),
  next_retry_at timestamptz not null default now(),
  provider_message_id text,
  last_error text,
  verification_request_id text references verification_requests (id)
    on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  sent_at timestamptz
);

-- The worker's due scan: queued rows whose retry time has come, oldest first.
create index if not exists email_outbox_due_idx
  on email_outbox (status, next_retry_at, created_at);
create index if not exists email_outbox_recipient_idx
  on email_outbox (recipient);
create index if not exists email_outbox_verification_request_idx
  on email_outbox (verification_request_id);

-- ---------------------------------------------------------------------------
-- Retention scan support: the purge function (src/lib/storage.server.ts)
-- finds finally-decided requests older than the retention window via
-- decided_at. No new table is needed for retention — purging deletes the
-- image bytes + id_documents rows and keeps the decision / reason / audit
-- rows. The purge is NEVER run automatically; see the retention constants
-- and the PROPOSED-default warning in src/lib/storage.server.ts.
-- ---------------------------------------------------------------------------
create index if not exists verification_requests_decided_at_idx
  on verification_requests (decided_at)
  where decided_at is not null;
