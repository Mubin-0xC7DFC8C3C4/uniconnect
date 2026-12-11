-- 0037: database-enforced single Platform Admin.
--
-- Admin Platform Specification §1 (admin-platform-spec-2026-12-09.md):
-- UniConnect has exactly one Platform Admin. The bootstrap script
-- skips when an admin exists, but the schema permitted unbounded
-- `platform_admin` rows — a second admin could be created by any
-- path that inserts into `admin_roles`. This partial unique index is
-- the database backstop: at most one row with role =
-- 'platform_admin' can exist, enforced by Postgres, not by
-- application code. It does not prevent zero admins (the build's
-- `db:bootstrap-admin` guard still fails loudly then, and the
-- owner-controlled provisioning procedure in
-- `docs/ADMIN_PROVISIONING.md` is the only creation path).
--
-- Data safety: production holds exactly one `platform_admin` (verified
-- read-only, Q-003, 2026-12-09), so the index creates cleanly there.
-- If it ever fails on an existing database, two admin rows already
-- exist: that is a manual owner decision to resolve first, never an
-- automatic delete. The migration never deletes or deactivates a row.
--
-- NUMBERING: 0037 lands after 0036, in sequence. Additive only
-- (an index); re-applying is safe.
create unique index if not exists uq_admin_roles_one_platform_admin
  on admin_roles ((1))
  where role = 'platform_admin';
