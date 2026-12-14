-- UniConnect 0051: attendance "Late" status (owner brief 2026-12-13).
--
-- Faculty attendance marking gains a third status, LATE, alongside
-- PRESENT and ABSENT. This widens the fac_attendance_records status
-- CHECK; existing rows are untouched and remain valid. Late counts
-- as attended in history/matrix/marks calculations (application
-- rule, see src/lib/faculty/services/attendance.ts).
--
-- Additive and re-runnable: drop the constraint if present, then
-- add the widened one. Forward-only; never edit 0015.

alter table if exists fac_attendance_records
  drop constraint if exists fac_attendance_records_status_check;

alter table if exists fac_attendance_records
  add constraint fac_attendance_records_status_check
  check (status in ('PRESENT', 'ABSENT', 'LATE'));
