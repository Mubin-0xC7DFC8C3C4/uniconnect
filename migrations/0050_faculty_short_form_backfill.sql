-- 0050: owner directive 2026-12-12 — faculty short form derived
-- from name initials (supersedes Q-002 verified-only). Backfill
-- existing faculty profiles whose short form is empty with the
-- derived value ("Tajbin Jahan" -> "TJ"); an admin-set value is
-- NEVER overwritten. New registrations derive at sign-up
-- (src/lib/faculty/short-form.ts) — keep the two in step.
--
-- Derivation (mirrors deriveShortFormFromName): first alphabetic
-- letter of each whitespace-separated name word, upper-cased,
-- prefixes such as Md./Dr. count as ordinary words, capped at 4
-- letters; fewer than 2 letters derives nothing (stays NULL for
-- the admin to set). Anonymised deleted accounts are skipped.
-- Idempotent: filled rows are no longer empty.
with derived as (
  select u.id as user_id,
         left(
           upper(string_agg(
             left(regexp_replace(w.word, '^[^A-Za-z]+', ''), 1), ''
             order by w.ord
           )),
           4
         ) as short_form
    from "user" u
    cross join lateral regexp_split_to_table(btrim(u.name), '\s+')
      with ordinality as w(word, ord)
   where u.email not like 'deleted+%@invalid.local'
     and regexp_replace(w.word, '^[^A-Za-z]+', '') <> ''
   group by u.id
  having length(
           left(
             upper(string_agg(
               left(regexp_replace(w.word, '^[^A-Za-z]+', ''), 1), ''
               order by w.ord
             )),
             4
           )
         ) >= 2
)
update fac_faculty_profiles f
   set short_form = d.short_form,
       updated_at = now()
  from derived d
 where d.user_id = f.user_id
   and btrim(coalesce(f.short_form, '')) = '';

with derived as (
  select u.id as user_id,
         left(
           upper(string_agg(
             left(regexp_replace(w.word, '^[^A-Za-z]+', ''), 1), ''
             order by w.ord
           )),
           4
         ) as short_form
    from "user" u
    cross join lateral regexp_split_to_table(btrim(u.name), '\s+')
      with ordinality as w(word, ord)
   where u.email not like 'deleted+%@invalid.local'
     and regexp_replace(w.word, '^[^A-Za-z]+', '') <> ''
   group by u.id
  having length(
           left(
             upper(string_agg(
               left(regexp_replace(w.word, '^[^A-Za-z]+', ''), 1), ''
               order by w.ord
             )),
             4
           )
         ) >= 2
)
update faculty_profiles f
   set short_form = d.short_form,
       updated_at = now()
  from derived d
 where d.user_id = f.user_id
   and btrim(coalesce(f.short_form, '')) = '';
