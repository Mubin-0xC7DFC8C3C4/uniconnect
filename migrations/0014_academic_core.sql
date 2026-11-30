-- UniConnect academic core schema (0014).
--
-- Phase 2 Stage A. Additive only; every statement is IF NOT EXISTS, so
-- re-applying is safe. TEXT ids (gen_random_uuid()::text, matching
-- UniConnect's convention) and timestamptz throughout. No existing table
-- is altered. Validated on a fresh PGLite DB by
-- src/lib/academic/migrations.test.ts (the Phase 1 push delta owns
-- scripts/validate-migrations.mjs, so no change was made to it).
--
-- Design: ~/workspace/goals/uniconnect-platform-build/files/master-task-phase2-design.md §2.

-- ---------------------------------------------------------------------------
-- departments: e.g. CSE.
-- ---------------------------------------------------------------------------
create table if not exists departments (
  id text primary key default gen_random_uuid()::text,
  name text not null,
  code text not null unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- programs: e.g. B.Sc. in CSE, within a department.
-- ---------------------------------------------------------------------------
create table if not exists programs (
  id text primary key default gen_random_uuid()::text,
  department_id text not null references departments (id),
  name text not null,
  code text not null unique,
  degree text,
  duration_years integer check (duration_years is null or duration_years > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists programs_department_idx on programs (department_id);

-- ---------------------------------------------------------------------------
-- batches: one row per batch, e.g. 60 ("60th").
-- ---------------------------------------------------------------------------
create table if not exists batches (
  id text primary key default gen_random_uuid()::text,
  program_id text not null references programs (id),
  batch_no integer not null,
  name text not null,
  academic_year text,
  status text not null default 'active'
    check (status in ('active', 'completed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (program_id, batch_no)
);
create index if not exists batches_program_idx on batches (program_id);

-- ---------------------------------------------------------------------------
-- sections: e.g. "A" within batch 60. Unique (batch_id, name).
-- ---------------------------------------------------------------------------
create table if not exists sections (
  id text primary key default gen_random_uuid()::text,
  batch_id text not null references batches (id),
  name text not null,
  capacity integer check (capacity is null or capacity > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (batch_id, name)
);
create index if not exists sections_batch_idx on sections (batch_id);

-- ---------------------------------------------------------------------------
-- academic_sessions: e.g. "Autumn 2026". History is preserved when
-- sessions change — never delete a session row.
-- ---------------------------------------------------------------------------
create table if not exists academic_sessions (
  id text primary key default gen_random_uuid()::text,
  name text not null,
  term text not null check (term in ('Autumn', 'Spring', 'Summer')),
  year integer not null,
  start_date date,
  end_date date,
  status text not null default 'upcoming'
    check (status in ('upcoming', 'active', 'closed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (term, year)
);
create index if not exists academic_sessions_status_idx on academic_sessions (status);

-- ---------------------------------------------------------------------------
-- semesters: e.g. "3rd year 1st term" within a session.
-- ---------------------------------------------------------------------------
create table if not exists semesters (
  id text primary key default gen_random_uuid()::text,
  academic_session_id text not null references academic_sessions (id),
  name text not null,
  year_no integer check (year_no is null or year_no > 0),
  term_no integer check (term_no is null or term_no > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists semesters_session_idx on semesters (academic_session_id);

-- ---------------------------------------------------------------------------
-- courses: short_form is the Routine PDF's course key (unique, nullable).
-- ---------------------------------------------------------------------------
create table if not exists courses (
  id text primary key default gen_random_uuid()::text,
  code text not null unique,
  title text not null,
  short_form text unique,
  credit numeric(4, 2) check (credit is null or credit >= 0),
  type text not null default 'theory'
    check (type in ('theory', 'lab', 'project')),
  department_id text references departments (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists courses_department_idx on courses (department_id);
create index if not exists courses_short_form_idx on courses (short_form);

-- ---------------------------------------------------------------------------
-- faculty_profiles: the host faculty record. A faculty account is a
-- Better Auth user (created via the host's scrypt hashing); the profile
-- is the faculty record. Faculty role = an APPROVED row here (or in the
-- module's fac_faculty_profiles — see 0015; the AuthAdapter checks both).
-- ---------------------------------------------------------------------------
create table if not exists faculty_profiles (
  id text primary key default gen_random_uuid()::text,
  user_id text not null unique references "user" (id) on delete cascade,
  designation text,
  department_id text references departments (id),
  phone text,
  short_form text unique,
  approval_status text not null default 'PENDING'
    check (approval_status in ('PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED')),
  reviewed_by text references "user" (id) on delete set null,
  reviewed_at timestamptz,
  review_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists faculty_profiles_status_idx on faculty_profiles (approval_status);
create index if not exists faculty_profiles_short_form_idx on faculty_profiles (short_form);
create index if not exists faculty_profiles_department_idx on faculty_profiles (department_id);

-- ---------------------------------------------------------------------------
-- course_offerings: one row = one course taught to one batch+section in
-- one session. The stable ID that Routine entries, Faculty assignments,
-- attendance, marks, and results all reference.
-- ---------------------------------------------------------------------------
create table if not exists course_offerings (
  id text primary key default gen_random_uuid()::text,
  course_id text not null references courses (id),
  academic_session_id text not null references academic_sessions (id),
  semester_id text references semesters (id),
  batch_id text not null references batches (id),
  section_id text not null references sections (id),
  faculty_profile_id text references faculty_profiles (id),
  room text,
  status text not null default 'scheduled'
    check (status in ('scheduled', 'active', 'completed', 'cancelled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (course_id, academic_session_id, batch_id, section_id)
);
create index if not exists course_offerings_session_idx on course_offerings (academic_session_id);
create index if not exists course_offerings_batch_section_idx on course_offerings (batch_id, section_id);
create index if not exists course_offerings_faculty_idx on course_offerings (faculty_profile_id);

-- ---------------------------------------------------------------------------
-- enrollments: a student's batch/section assignment determines routine +
-- result access. Unique (student_user_id, course_offering_id).
-- ---------------------------------------------------------------------------
create table if not exists enrollments (
  id text primary key default gen_random_uuid()::text,
  student_user_id text not null references "user" (id) on delete cascade,
  course_offering_id text not null references course_offerings (id),
  batch_id text not null references batches (id),
  section_id text not null references sections (id),
  status text not null default 'enrolled'
    check (status in ('enrolled', 'dropped', 'completed')),
  enrolled_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (student_user_id, course_offering_id)
);
create index if not exists enrollments_student_idx on enrollments (student_user_id);
create index if not exists enrollments_offering_idx on enrollments (course_offering_id);
create index if not exists enrollments_batch_section_idx on enrollments (batch_id, section_id);

-- ---------------------------------------------------------------------------
-- academic_policies: Admin-configurable policy (grading_scale, pass_mark,
-- retake_policy, cgpa_rule, ...). CGPA finalization is BLOCKED until
-- grading_scale + pass_mark + retake_policy are all configured — the
-- grading scale is NOT invented here; it must come from this table.
-- ---------------------------------------------------------------------------
create table if not exists academic_policies (
  id text primary key default gen_random_uuid()::text,
  key text not null unique,
  value jsonb not null default '{}'::jsonb,
  updated_by text references "user" (id) on delete set null,
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- faculty_assignments: one faculty per offering (unique on
-- course_offering_id). The four maxima are REQUIRED with NO defaults
-- (module assumption A1 — the spec gives none). Entered by Admin when
-- assigning.
-- ---------------------------------------------------------------------------
create table if not exists faculty_assignments (
  id text primary key default gen_random_uuid()::text,
  faculty_profile_id text not null references faculty_profiles (id),
  course_offering_id text not null unique references course_offerings (id),
  max_assignment_marks numeric(7, 2) not null check (max_assignment_marks >= 0),
  max_project_marks numeric(7, 2) not null check (max_project_marks >= 0),
  max_others_marks numeric(7, 2) not null check (max_others_marks >= 0),
  max_attendance_marks numeric(7, 2) not null check (max_attendance_marks >= 0),
  active boolean not null default true,
  created_by text references "user" (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists faculty_assignments_faculty_idx on faculty_assignments (faculty_profile_id);
