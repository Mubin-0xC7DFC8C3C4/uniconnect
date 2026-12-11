-- 0039: attempt type joins the result identity key (D1, owner decision 2026-12-11).
--
-- The identity of a Result record is (student, course, semester,
-- session, attempt type, attempt number). The old unique index
-- covered (student, course, semester, session, attempt_no) only, so
-- a Regular attempt 1 and a Retake attempt 1 could not coexist as
-- attempt_no = 1: the retake was forced to attempt_no = 2 and the
-- Student Profile showed the first retake as "attempt 2". Attempt
-- type is the existing `status` column ('regular' | 'retake' |
-- 'supplementary'), detected from the PDF grade suffix (R/S) where
-- possible and otherwise Admin-selected; no new column is needed.
--
-- This migration drops the old unique index
-- (`result_records_student_user_id_course_id_semester_id_academ_key`)
-- and recreates it with `status` included, still NULLS NOT DISTINCT
-- so two unmatched (NULL-keyed) records still collide. The old
-- index backs an inline UNIQUE constraint, so it is dropped as a
-- CONSTRAINT (a plain DROP INDEX is refused while the constraint
-- requires it); the replacement is a plain unique index, which
-- enforces the same backstop. The swap runs inside the runner's
-- single transaction per file, so there is no window without the
-- backstop.
--
-- Preflight (production, read-only, 2026-12-11): zero
-- `duplicate`-parked `result_records` rows, so no parked record
-- needs re-keying and the new index creates cleanly. The parking
-- logic (next free attempt number) is scoped per `status` in code
-- from this migration on; parked rows keep their stored attempt_no.
--
-- NUMBERING: 0039 lands after 0038, in sequence. Re-applying is
-- safe (drop-if-exists + create-if-not-exists).
alter table result_records drop constraint if exists result_records_student_user_id_course_id_semester_id_academ_key;
create unique index if not exists result_records_identity_key
  on result_records (student_user_id, course_id, semester_id, academic_session_id, status, attempt_no)
  nulls not distinct;
