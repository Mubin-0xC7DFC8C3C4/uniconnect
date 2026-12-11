-- 0038: Draft status for academic sessions (D5, owner decision 2026-12-11).
--
-- The confirmed rule is: a new Session is created in Draft status and
-- becomes Active only after BOTH a Routine and a Result have been
-- published for it. The code did not implement this: the `status`
-- CHECK admitted only ('upcoming', 'active', 'closed'), new sessions
-- were created `active`/`upcoming` immediately, and publishing never
-- touched session status. Live Autumn 2026 was `active` with zero
-- publications.
--
-- This migration:
--   1. admits 'draft' in the `academic_sessions.status` CHECK;
--   2. reclassifies every non-closed session that has NO routine
--      version AND NO result publication to 'draft' — i.e. every
--      session that has not met the two-milestone rule. In production
--      (verified read-only 2026-12-11) that is Autumn 2026 (active)
--      and Spring 2026 (upcoming): both have zero routine_versions
--      and zero result_publications, so both become 'draft'.
--   3. does NOT auto-activate anything: a session that already has
--      both milestones keeps its current status, and activation
--      going forward happens in the publish path (or by explicit
--      Super Admin act). No session is deactivated by this migration.
--
-- NUMBERING: 0038 lands after 0037, in sequence. Additive only
-- (a CHECK widening + a status backfill); re-applying is safe
-- (the backfill is a no-op once the rows are already 'draft').
alter table academic_sessions drop constraint if exists academic_sessions_status_check;
alter table academic_sessions add constraint academic_sessions_status_check
  check (status in ('upcoming', 'active', 'closed', 'draft'));

update academic_sessions
  set status = 'draft', updated_at = now()
  where status in ('active', 'upcoming')
    and not exists (
      select 1 from routine_versions
      where routine_versions.academic_session_id = academic_sessions.id
    )
    and not exists (
      select 1 from result_publications
      where result_publications.academic_session_id = academic_sessions.id
    );
