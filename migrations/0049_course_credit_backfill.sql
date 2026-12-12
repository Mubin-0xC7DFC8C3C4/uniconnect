-- 0049: owner credit rule 2026-12-12 — lab courses carry credit
-- 1.5, theory courses credit 3. Auto-seeded courses (routine short
-- forms + result official codes) were created with credit null,
-- which left CGPA incomplete; this backfills them. New auto-seeded
-- courses get the same classification at creation time
-- (src/lib/academic/course-credit.ts) — keep the two in step.
--
-- Classification, in order:
--   1. title contains Lab/Laboratory as a whole word -> lab, 1.5
--   2. even official code (^[A-Z]{2,4}-[0-9]{3}$) whose odd partner
--      (same prefix, number - 1) has the same normalized title
--      (case/whitespace-insensitive, one trailing Theory/Lab/
--      Laboratory word stripped) -> lab, 1.5
--   3. otherwise -> theory, 3
-- An existing type = 'lab' is respected (credit 1.5); on rows this
-- backfill fills, a 'theory' type is aligned to 'lab' when the
-- classification says lab. A credit the Admin set manually
-- (non-null) is NEVER overwritten. Idempotent: re-running updates
-- nothing, because filled rows no longer have a null credit.
with classified as (
  select c.id,
    case
      when c.type = 'lab' then 'lab'
      when c.title ~* '\m(lab|laboratory)\M' then 'lab'
      when upper(btrim(c.code)) ~ '^[A-Z]{2,4}-[0-9]{3}$'
       and (substring(upper(btrim(c.code)) from '[0-9]{3}$'))::int % 2 = 0
       and exists (
         select 1 from courses p
         where p.id <> c.id
           and upper(btrim(p.code)) =
               split_part(upper(btrim(c.code)), '-', 1) || '-' ||
               lpad(((substring(upper(btrim(c.code)) from '[0-9]{3}$'))::int - 1)::text, 3, '0')
           and regexp_replace(regexp_replace(lower(btrim(p.title)), '\s+', ' ', 'g'),
                              '\s+(theory|lab|laboratory)$', '')
             = regexp_replace(regexp_replace(lower(btrim(c.title)), '\s+', ' ', 'g'),
                              '\s+(theory|lab|laboratory)$', '')
       ) then 'lab'
      else 'theory'
    end as kind
  from courses c
  where c.credit is null
)
update courses c
set credit = case when k.kind = 'lab' then 1.5 else 3 end,
    type = case when k.kind = 'lab' and c.type = 'theory' then 'lab' else c.type end,
    updated_at = now()
from classified k
where k.id = c.id and c.credit is null;
