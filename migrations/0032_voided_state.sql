-- 0032: voided-state boolean on result_records (P-4).
--
-- P-0 numbering record: additive boolean `is_voided` on
-- `result_records`. Do NOT rewrite the `match_status` CHECK to add a
-- `voided` state — voiding is orthogonal to matching: a voided record
-- keeps its match status as history, but is excluded from the publish
-- gate (it cannot block publication), is never published, and is
-- excluded from pair roll-set recomputation (a voided record must not
-- make its pair misaligned for a record that no longer counts).
--
-- A voided record is never deleted: voiding preserves the audit trail
-- (who voided it, when, why — recorded in `result_corrections` /
-- audit via `voidResultRecordImpl`). Voiding applies to UNPUBLISHED
-- records only; a published record is corrected by republication
-- (same-pair supersession), never by voiding.
--
-- NUMBERING: 0032 is the third of the P-0 reserved order
-- 0029 -> 0031 -> 0032. Additive only; re-applying is safe.
alter table if exists result_records
  add column if not exists is_voided boolean not null default false;
