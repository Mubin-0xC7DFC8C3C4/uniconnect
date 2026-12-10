-- UniConnect Phase 2a: read indexes for the portal's hot paths.
--
-- REVISED per the Phase 1 final update §7.1: the
-- `fac_attendance_records(student_ref)` index is NOT added here — it
-- already exists as `idx_fac_att_records_student` (migration 0015:206);
-- duplicating it would be a defect. Only the three genuinely missing
-- indexes are created:
--   * `routine_entries(faculty_profile_id)` — "my classes" (faculty
--     routine read).
--   * `result_records(course_id)` — per-course result lookups; the
--     existing composite unique index starts with `student_user_id`,
--     so course-only queries cannot use it.
--   * `fac_marks_sheet_entries(student_ref)` — per-student marks
--     lookups; only the unique `(marks_sheet_id, student_ref)` exists,
--     which cannot serve student-only queries.
--
-- Additive only, IF NOT EXISTS, idempotent. No data change.
-- Never reuse number 0023 or 0024 (dropped per A5 / A15).

create index if not exists routine_entries_faculty_idx
  on routine_entries (faculty_profile_id);

create index if not exists result_records_course_idx
  on result_records (course_id);

create index if not exists fac_marks_sheet_entries_student_idx
  on fac_marks_sheet_entries (student_ref);
