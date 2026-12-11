-- UniConnect Phase 2a (A14): link routine entries to their source
-- routine version.
--
-- Adds `routine_entries.routine_version_id` (nullable FK to
-- `routine_versions(id)`) + an index on it. The link is set by the app
-- at publish time (`publishRoutineImpl`): entries are created during
-- extraction, before any version row exists, so they start NULL and
-- gain the version id when their upload is published. Re-extraction
-- deletes + re-inserts entries (NULL again); publish sets the link
-- again. Rows with NULL keep working: readers derive the version via
-- the shared `routine_upload_id` as before.
--
-- BACKFILL RULE (in-migration, for rows that predate this column):
-- an upload maps to its version row(s) through the shared
-- `routine_upload_id`. An upload can be published at most once, so it
-- has at most one version row in practice — but the backfill only
-- links an entry when EXACTLY ONE version row exists for its upload.
-- If an upload has no version row (never published) or — defensively —
-- more than one, the entry is left NULL; no version row is ever
-- invented, and no entry is ever linked to a version it did not come
-- from. Only `match_status = 'matched'` entries are linked: publish
-- is blocked while any entry is unmatched
-- (`publishRoutineImpl`), so an unmatched entry could never have
-- been part of a published version, and linking it would mislabel it
-- as published to version-based readers.
--
-- Additive only, IF NOT EXISTS, idempotent. One transaction per file.
-- Depends on 0016 (routine_entries, routine_versions).
-- Never reuse number 0023 or 0024 (dropped per A5 / A15).

alter table if exists routine_entries
  add column if not exists routine_version_id text references routine_versions (id);

create index if not exists routine_entries_version_idx
  on routine_entries (routine_version_id);

update routine_entries e
   set routine_version_id = v.id
  from routine_versions v
 where v.routine_upload_id = e.routine_upload_id
   and e.routine_version_id is null
   and e.match_status = 'matched'
   and (select count(*) from routine_versions v2
         where v2.routine_upload_id = e.routine_upload_id) = 1;
