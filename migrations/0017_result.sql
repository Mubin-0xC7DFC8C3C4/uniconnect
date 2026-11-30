-- UniConnect result tables (0017).
--
-- Phase 2 Stage A. Design doc §6. Cumulative storage — never erase
-- previous semesters. A retake is a NEW attempt (attempt_no), never an
-- overwrite. An F grade stays in history and does NOT count as completed
-- credit under the configured passing policy. CGPA is finalized ONLY
-- when grading_scale + pass_mark + retake_policy are all configured in
-- academic_policies (0014) — the grading scale is NOT invented here.
--
-- Additive only, IF NOT EXISTS, idempotent. Depends on 0014 (academic
-- core) and 0001 ("user").

-- ---------------------------------------------------------------------------
-- result_uploads: one row per Admin result-PDF upload.
-- ---------------------------------------------------------------------------
create table if not exists result_uploads (
  id text primary key default gen_random_uuid()::text,
  uploaded_by text not null references "user" (id),
  original_filename text not null,
  storage_key text not null,
  academic_session_id text references academic_sessions (id),
  semester_id text references semesters (id),
  status text not null default 'uploaded'
    check (status in ('uploaded', 'processing', 'extracted', 'validated', 'published', 'failed')),
  extraction_summary jsonb not null default '{}'::jsonb,
  published_at timestamptz,
  published_by text references "user" (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists result_uploads_session_idx on result_uploads (academic_session_id, semester_id);
create index if not exists result_uploads_status_idx on result_uploads (status);

-- ---------------------------------------------------------------------------
-- result_records: one row per (student, course) cell. student_user_id /
-- course_id stay NULL until matched by unique Student ID (Roll Number).
-- attempt_no distinguishes a retake from the first attempt; the unique
-- constraint below is the backstop that a retake can never overwrite.
-- ---------------------------------------------------------------------------
create table if not exists result_records (
  id text primary key default gen_random_uuid()::text,
  result_upload_id text not null references result_uploads (id) on delete cascade,
  student_user_id text references "user" (id) on delete cascade,
  student_id_raw text not null,
  course_id text references courses (id),
  course_code_raw text,
  course_title_raw text,
  credit numeric(4, 2) check (credit is null or credit >= 0),
  letter_grade text,
  grade_point numeric(4, 2) check (grade_point is null or (grade_point >= 0 and grade_point <= 4)),
  status text not null default 'regular'
    check (status in ('regular', 'retake', 'supplementary')),
  semester_id text references semesters (id),
  academic_session_id text references academic_sessions (id),
  attempt_no integer not null default 1 check (attempt_no > 0),
  ocr_confidence numeric(5, 2) check (ocr_confidence is null or (ocr_confidence >= 0 and ocr_confidence <= 100)),
  match_status text not null default 'ambiguous'
    check (match_status in ('matched', 'unknown_student', 'duplicate', 'missing_field', 'invalid_course', 'wrong_semester', 'ambiguous', 'inconsistent')),
  match_notes text,
  is_published boolean not null default false,
  published_at timestamptz,
  corrected_by text references "user" (id) on delete set null,
  corrected_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- NULLS NOT DISTINCT: semester/session are nullable until matched, and
  -- two NULLs must still collide — otherwise the same attempt could be
  -- inserted twice before matching. (PostgreSQL 15+; Supabase + PGLite
  -- both support it.)
  unique nulls not distinct (student_user_id, course_id, semester_id, academic_session_id, attempt_no)
);
create index if not exists result_records_upload_idx on result_records (result_upload_id);
create index if not exists result_records_student_idx on result_records (student_user_id, academic_session_id, semester_id);
create index if not exists result_records_raw_idx on result_records (student_id_raw);
create index if not exists result_records_match_idx on result_records (match_status);
create index if not exists result_records_published_idx on result_records (is_published, academic_session_id, semester_id);

-- ---------------------------------------------------------------------------
-- result_publications: publication/version history per session+semester.
-- ---------------------------------------------------------------------------
create table if not exists result_publications (
  id text primary key default gen_random_uuid()::text,
  academic_session_id text not null references academic_sessions (id),
  semester_id text references semesters (id),
  result_upload_id text not null references result_uploads (id),
  published_by text references "user" (id) on delete set null,
  published_at timestamptz not null default now(),
  is_current boolean not null default false
);
create unique index if not exists result_publications_current_idx
  on result_publications (academic_session_id, semester_id) nulls not distinct where is_current;
create index if not exists result_publications_upload_idx on result_publications (result_upload_id);

-- ---------------------------------------------------------------------------
-- result_corrections: Admin correction history (audit trail for every
-- corrected field).
-- ---------------------------------------------------------------------------
create table if not exists result_corrections (
  id text primary key default gen_random_uuid()::text,
  result_record_id text not null references result_records (id) on delete cascade,
  corrected_by text not null references "user" (id),
  field text not null,
  old_value text,
  new_value text,
  reason text,
  created_at timestamptz not null default now()
);
create index if not exists result_corrections_record_idx on result_corrections (result_record_id, created_at);

-- ---------------------------------------------------------------------------
-- cgpa_records: one row per (student, session, semester). Finalization is
-- blocked until the grading policy is configured (enforced in
-- src/lib/results/cgpa.server.ts, not by a DB constraint — the policy
-- lives in academic_policies and can change).
-- ---------------------------------------------------------------------------
create table if not exists cgpa_records (
  id text primary key default gen_random_uuid()::text,
  student_user_id text not null references "user" (id) on delete cascade,
  academic_session_id text not null references academic_sessions (id),
  semester_id text references semesters (id),
  credits_attempted numeric(6, 2) not null default 0,
  credits_completed numeric(6, 2) not null default 0,
  gpa numeric(4, 2),
  cgpa numeric(4, 2),
  is_finalized boolean not null default false,
  finalized_by text references "user" (id) on delete set null,
  finalized_at timestamptz,
  policy_version text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (student_user_id, academic_session_id, semester_id)
);
create index if not exists cgpa_records_student_idx on cgpa_records (student_user_id);
