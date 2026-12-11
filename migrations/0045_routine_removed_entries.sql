-- 0045: retain routine entries removed by conflict resolution (Part 3, owner directive 2026-12-11 ~20:57 +06).
--
-- Until now `resolveRoutineConflictImpl` ("Remove this class") ran a
-- hard `DELETE FROM routine_entries`: the class vanished from every
-- total, the preview and the validation, and the audit log kept only
-- the entry id, the action and the reason — the class itself (course,
-- day, time, room, teacher, batch/section) was gone. A publish after
-- a removal therefore reported a smaller total with no trace of what
-- had been removed: data silently lost, against the owner's
-- directive that after publishing, ALL data must be properly
-- collected and nothing silently lost.
--
-- This migration widens the `routine_entries.match_status` CHECK to
-- admit a `removed` state, so a removal keeps the row (with its
-- content, its previous references and its correction audit) and the
-- publish accounting counts it in its own bucket: never published,
-- never re-validated, never resurrected by a restore, and visible in
-- the preview. The widened CHECK is a strict SUPERSET of the old
-- one, so every row that satisfied the old CHECK satisfies the new
-- one — no existing data is rewritten, no row is re-validated into
-- failure. The old constraint is dropped and the widened one added
-- in its place (there is no ALTER-CHECK in PostgreSQL); the
-- DO-block guard keeps re-applying idempotent, and the old
-- constraint is found by definition (not by assumed name) so the
-- migration does not depend on the auto-generated constraint name.
--
-- NUMBERING: 0045 lands after 0044, in sequence.
do $$
declare
  chk text;
begin
  select conname into chk from pg_constraint
   where conrelid = 'routine_entries'::regclass
     and pg_get_constraintdef(oid) like '%match_status%';
  if chk is not null then
    execute format('alter table routine_entries drop constraint %I', chk);
  end if;
  if not exists (
    select 1 from pg_constraint
     where conname = 'routine_entries_match_status_check'
  ) then
    alter table routine_entries
      add constraint routine_entries_match_status_check
      check (match_status in (
        'matched', 'unknown_course', 'unknown_faculty',
        'missing_batch_section', 'duplicate', 'overlap', 'ambiguous',
        'invalid_time', 'conflict', 'removed'
      ));
  end if;
end $$;
