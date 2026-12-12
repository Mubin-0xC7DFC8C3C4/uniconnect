-- 0048: owner ruling 2026-12-12 — CGPA is calculated on the standard
-- 4.00 scale (supersedes the Q-001 policy gate). Seed the three
-- grading policies so every reader (CGPA finalisation, control
-- centre, faculty summary) agrees. Existing admin-configured rows
-- are never overwritten.
insert into academic_policies (key, value) values
  ('grading_scale', '{"scale":[{"grade":"A+","point":4},{"grade":"A","point":3.75},{"grade":"A-","point":3.5},{"grade":"B+","point":3.25},{"grade":"B","point":3},{"grade":"B-","point":2.75},{"grade":"C+","point":2.5},{"grade":"C","point":2.25},{"grade":"D","point":2},{"grade":"F","point":0}],"passing_grades":["A+","A","A-","B+","B","B-","C+","C","D"],"retake":"latest","max_point":4}'::jsonb),
  ('pass_mark', '{"minimum_grade":"D"}'::jsonb),
  ('retake_policy', '{"mode":"latest"}'::jsonb)
on conflict (key) do nothing;
