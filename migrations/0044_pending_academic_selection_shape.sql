-- 0044: admit the PENDING free-text academic selection in the 0027 shape check (Part 2, owner directive 2026-12-11 ~20:57 +06).
--
-- When the university has not configured academic rows yet, sign-up
-- collects Department + Batch + Section as validated free text and
-- stores it on the application record as a PENDING selection:
-- `{ departmentName, batchNo, sectionName, pending: true }` — no
-- ids, because there are no configured rows to point at. The 0027
-- shape CHECK (`verification_requests_academic_selection_shape_chk`)
-- only admitted `{}` or the three-id shape, so the pending shape
-- would have been refused at insert time and no unconfigured sign-up
-- could ever store it.
--
-- This migration WIDENS that CHECK to admit the pending shape as a
-- third alternative, precisely specified: `pending` must be the JSON
-- boolean `true`, `departmentName` / `sectionName` must be strings,
-- `batchNo` must be a number, and NONE of the id keys may be present
-- (a half-resolved shape — ids plus `pending: true` — is refused, so
-- a resolved selection and a pending one can never be confused).
-- The two old alternatives are unchanged except that the id-shape
-- now also refuses any `pending` key, keeping the two shapes
-- disjoint; the negative cases the 0027 check exists for are still
-- refused: a selection missing an id, a numeric id, and a
-- non-object value.
--
-- Forward-only and backward-compatible: the new predicate is a
-- strict SUPERSET of the old one, so every row that satisfied the
-- old CHECK satisfies the new one — no existing data is rewritten,
-- no row is re-validated into failure. The old constraint is dropped
-- and the widened one added in its place (there is no
-- ALTER-CHECK in PostgreSQL); the DO-block guard keeps re-applying
-- idempotent.
--
-- NUMBERING: 0044 lands after 0043, in sequence.
do $$
begin
  if exists (
    select 1 from pg_constraint
     where conname = 'verification_requests_academic_selection_shape_chk'
  ) then
    alter table verification_requests
      drop constraint verification_requests_academic_selection_shape_chk;
  end if;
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
            and not (academic_selection ? 'pending')
          )
          or (
            (academic_selection ->> 'pending') = 'true'
            and jsonb_typeof(academic_selection -> 'pending') = 'boolean'
            and academic_selection ? 'departmentName'
            and academic_selection ? 'batchNo'
            and academic_selection ? 'sectionName'
            and not (academic_selection ? 'departmentId')
            and not (academic_selection ? 'batchId')
            and not (academic_selection ? 'sectionId')
            and jsonb_typeof(academic_selection -> 'departmentName') = 'string'
            and jsonb_typeof(academic_selection -> 'batchNo') = 'number'
            and jsonb_typeof(academic_selection -> 'sectionName') = 'string'
          )
        )
      );
  end if;
end $$;
