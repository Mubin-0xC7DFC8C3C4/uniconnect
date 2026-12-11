-- 0031: pairing-as-rows (CB-2, P-2).
--
-- Proposal: proposal-cb2-pairing-as-rows-0031-2026-12-10.md.
-- Pairing was a computed JSON blob on the upload's extraction summary
-- — a report, not queryable rows — and it did NOT gate publication.
-- This migration persists the pairing as rows so the publish gate can
-- enforce it:
--
-- - `result_page_pairs`: one row per (upload, odd page) pair, with the
--   roll-set facts as columns (aligned, odd/even-only rolls,
--   duplicate (roll, course) keys, unknown courses, expected courses,
--   missing-cell count). A truncated sheet (odd page with no even
--   partner) is a first-class row with `even_page IS NULL`.
-- - `result_pair_overrides`: one audited per-pair override (admin +
--   reason required). Misalignment alone (oddOnly/evenOnly) does not
--   block publication — it requires an override, because a
--   retake/irregular student may legitimately appear on one side
--   only. Duplicates / unknown courses / truncation block outright
--   (no override).
-- - `result_records.page_pair_id`: link from each extracted record to
--   its pair (NULL for records from uploads extracted before 0031 —
--   those publish under the OLD all-`matched` rule only).
-- - `result_records.source_page`: the PDF page the record was
--   extracted from (NULL for pre-0031 records). The pair link is
--   derived from it; without it a correction could not recompute the
--   affected pair.
--
-- No automatic backfill for pre-0031 uploads: the pairing blob's
-- schema is not versioned, and a wrong backfill would fabricate
-- pairing facts. Pair rows are created at extraction, in the same
-- flow as the record inserts; a correction recomputes the affected
-- pair in the same transaction as the correction (see
-- `src/lib/results/pairing-rows.server.ts`); voiding (0032) recomputes
-- the pair the same way.
--
-- NUMBERING: 0031 is the second of the P-0 reserved order
-- 0029 -> 0031 -> 0032. Additive only; every statement is
-- IF NOT EXISTS, so re-applying is safe.
create table if not exists result_page_pairs (
  id uuid primary key default gen_random_uuid(),
  upload_id text not null references result_uploads (id) on delete cascade,
  odd_page integer not null,
  even_page integer,
  aligned boolean not null,
  odd_only_rolls jsonb not null default '[]'::jsonb,
  even_only_rolls jsonb not null default '[]'::jsonb,
  duplicate_keys jsonb not null default '[]'::jsonb,
  unknown_courses jsonb not null default '[]'::jsonb,
  -- The expected course list applied to this pair (empty when the
  -- extraction ran structural checks only). Kept so a later
  -- correction/void can recompute unknown-courses without re-reading
  -- the extraction summary.
  expected_courses jsonb not null default '[]'::jsonb,
  missing_cells integer not null default 0,
  created_at timestamptz not null default now(),
  unique (upload_id, odd_page)
);

create index if not exists result_page_pairs_upload_idx
  on result_page_pairs (upload_id, odd_page);

create table if not exists result_pair_overrides (
  id uuid primary key default gen_random_uuid(),
  pair_id uuid not null references result_page_pairs (id) on delete cascade,
  admin_user_id text not null references "user" (id),
  reason text not null check (char_length(reason) between 1 and 1000),
  created_at timestamptz not null default now(),
  unique (pair_id)
);

alter table if exists result_records
  add column if not exists page_pair_id uuid
    references result_page_pairs (id) on delete set null;

alter table if exists result_records
  add column if not exists source_page integer;

create index if not exists result_records_pair_idx
  on result_records (page_pair_id);
