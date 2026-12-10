-- UniConnect Phase 2a (A5 / A6): hold the applicant's submitted
-- academic selection on the APPLICATION record.
--
-- Adds `verification_requests.academic_selection` (jsonb, default
-- `{}`): the Department + Batch + Section the student picked at
-- registration, as `{ departmentId, batchId, sectionId,
-- departmentName, batchNo, batchName, sectionName }`. The ids are the
-- admin-configured academic rows; the names/numbers are a display
-- snapshot for the admin review detail, so the application stays
-- readable even if the academic rows are later renamed.
--
-- This column is the application record — it is NOT a profile cache:
-- no `student_profiles.batch_id` / `section_id` columns are added
-- (migration 0023 stays dropped per A5). Enrollments remain the single
-- authoritative source of academic identity; the approval transaction
-- creates them from this selection (see `review.server.ts`), and the
-- student profile keeps only its existing free-text `department` /
-- `batch` display columns. The legacy `ocr_json` column is NOT reused
-- for this: it is a retired Gemini artefact, and storing academic
-- identity under that name would lie about the data.
--
-- Additive only, IF NOT EXISTS, idempotent. No backfill: applications
-- submitted before this column exist keep `{}` (no selection was
-- collected from them, and none is invented); the admin completes
-- their batch/section at review or the student supplies it on
-- re-registration.
-- Never reuse number 0023 or 0024 (dropped per A5 / A15).

alter table if exists verification_requests
  add column if not exists academic_selection jsonb not null default '{}'::jsonb;
