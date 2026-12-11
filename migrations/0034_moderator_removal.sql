-- 0034: admin_roles holds platform_admin only (moderator removal).
--
-- Master Specification v1.1.2: UniConnect has exactly one Platform Admin
-- and NO Moderator role. The `university_moderator` role value is removed
-- from the active architecture: no code path may grant it, and this
-- migration makes the database refuse it.
--
-- This migration NEVER deletes rows and never edits an applied migration.
-- It adds a stricter CHECK on top of the 0002 CHECK (which still admits
-- 'university_moderator' as a value). The guard below fails loudly if a
-- moderator row exists, so the migration cannot silently lock anyone out
-- or silently drop history: removing live moderator rows, if any ever
-- exist, is a separate owner-authorized act. Production has no moderator
-- row (verified read-only, Q-003, 2026-12-09 22:59 +06).
--
-- NUMBERING NOTE: 0034 follows 0033, but 0031/0032 do not exist yet, so
-- the migration validator (scripts/validate-migrations.mjs, W1) is
-- expected to FAIL on the 0031/0032 gaps until 0029-0032 land. That
-- failure is a governance block (Q-014 unresolved), not a defect in
-- this file: do NOT edit the validator to excuse it, and do NOT execute
-- this migration against production without the no-recovery-point
-- approval (GOV-005) and the Q-014 ruling.
do $$
begin
  if exists (select 1 from admin_roles where role = 'university_moderator') then
    raise exception 'admin_roles still contains university_moderator rows; remove them (separate owner-authorized act) before applying 0034';
  end if;
end $$;

-- `ALTER TABLE ... ADD CONSTRAINT IF NOT EXISTS` does not exist in
-- PostgreSQL, so the guard is a DO block (idempotent on re-run — the
-- validator applies every migration twice).
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'admin_roles_role_platform_admin_only'
  ) then
    alter table if exists admin_roles
      add constraint admin_roles_role_platform_admin_only
      check (role = 'platform_admin');
  end if;
end $$;
