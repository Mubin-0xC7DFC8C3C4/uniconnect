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
--
-- SHAPE CHECK: the stored value is either `{}` (no selection
-- collected) or an object carrying the three ids as strings
-- (`departmentId`, `batchId`, `sectionId`); display fields
-- (`departmentName`, `batchNo`, `batchName`, `sectionName`,
-- `programId`) are unconstrained. This mirrors what
-- `parseStoredAcademicSelection` accepts — a malformed value can
-- never reach the approval transaction, which reads the ids with
-- `->>` and would otherwise silently enroll nobody. The `?`
-- operators (not `jsonb_typeof` alone) make a missing key a hard
-- FALSE: `jsonb_typeof` of a missing key is NULL, and a NULL CHECK
-- result would pass.
-- Never reuse number 0023 or 0024 (dropped per A5 / A15).

alter table if exists verification_requests
  add column if not exists academic_selection jsonb not null default '{}'::jsonb;

-- `ALTER TABLE ... ADD CONSTRAINT IF NOT EXISTS` does not exist in
-- PostgreSQL, so the guard is a DO block (idempotent on re-run).
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conname = 'verification_requests_academic_selection_shape_chk'
  ) then
    alter table verification_requests
      add constraint verification_requests_academic_selection_shape_chk
      check (
        jsonb_typeof(academic_selection) = 'object'
        and (
          academic_selection = '{}'::jsonb
          or (
            academic_selection ? 'departmentId'
            and academic_selection ? 'batchId'
            and academic_selection ? 'sectionId'
            and jsonb_typeof(academic_selection -> 'departmentId') = 'string'
            and jsonb_typeof(academic_selection -> 'batchId') = 'string'
            and jsonb_typeof(academic_selection -> 'sectionId') = 'string'
          )
        )
      );
  end if;
end $$;
