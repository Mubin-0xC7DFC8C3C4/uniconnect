-- Events & notices (0033).
--
-- Admin-published campus events and notices, consumed by the public
-- landing page and the student portal (Events / Notices pages, dashboard
-- sections). There was no events/news system before this migration:
-- the landing page, Events page and Notices page rendered hardcoded
-- demo records from `src/data/demo.ts`.
--
-- One table with a `kind` discriminator (not two tables, not a second
-- store): Admin CRUD + publish is a single workflow, and the public and
-- student readers share one source of truth. Drafts are never visible
-- outside the Admin list: every public/student query filters
-- `status = 'published'` server-side, so draft, archived and
-- unpublished records cannot leak through direct API calls.
--
-- Additive only; every statement is IF NOT EXISTS, so re-applying is
-- safe. No existing table is altered. `body` is plain text (rendered
-- as text by React, never as HTML).
--
-- NUMBERING NOTE: 0033 is the next free number after the P-0 reserved
-- 0029-0032, but 0031/0032 do not exist yet, so the migration validator
-- (scripts/validate-migrations.mjs, W1) is expected to FAIL on this
-- file until 0029-0032 land. That failure is a governance block, not
-- a defect in this file: do NOT edit the validator to excuse it, and
-- do NOT execute this migration against production without the
-- no-recovery-point approval (GOV-005) and the Q-014 ruling.
create table if not exists events_news (
  id text primary key default gen_random_uuid()::text,
  kind text not null check (kind in ('event', 'notice')),
  title text not null check (char_length(title) between 1 and 200),
  body text not null default '' check (char_length(body) <= 20000),
  category text check (category is null or char_length(category) between 1 and 80),
  venue text check (venue is null or char_length(venue) between 1 and 200),
  starts_at timestamptz,
  ends_at timestamptz,
  status text not null default 'draft'
    check (status in ('draft', 'published', 'archived')),
  published_at timestamptz,
  created_by text references "user" (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ends_at is null or starts_at is null or ends_at >= starts_at)
);

-- Public/student read: published items, newest first.
create index if not exists events_news_published_idx
  on events_news (kind, published_at desc) where status = 'published';
-- Admin list: all statuses, newest first.
create index if not exists events_news_admin_idx
  on events_news (status, created_at desc);
-- Events ordered by start date.
create index if not exists events_news_starts_idx
  on events_news (starts_at desc) where kind = 'event' and status = 'published';
