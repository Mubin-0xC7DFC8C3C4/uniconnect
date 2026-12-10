-- UniConnect Phase 2a (A2): link module section courses to host offerings.
--
-- Adds `fac_section_courses.course_offering_id` (nullable FK to
-- `course_offerings(id)`) + an index on it. Linking is done by admin
-- action in the app (see `src/lib/faculty/services/linking.ts`); there
-- is NO backfill in this migration — existing assignments stay
-- unlinked (NULL) and keep working exactly as today, and any backfill
-- is admin-reviewed, in-app, later. A link is never invented: the
-- admin must create the offering first when none matches.
--
-- Additive only, IF NOT EXISTS, idempotent. One transaction per file
-- (the applier wraps the whole file + the `_migrations` insert).
-- Depends on 0014 (course_offerings) and 0015 (fac_section_courses).
-- Never reuse number 0023 or 0024 (dropped per A5 / A15).

alter table if exists fac_section_courses
  add column if not exists course_offering_id text references course_offerings (id);

create index if not exists idx_fac_section_courses_offering
  on fac_section_courses (course_offering_id);
