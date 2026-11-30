-- UniConnect faculty module tables (0015).
--
-- Phase 2 Stage A. Adaptation of the Faculty System module's migrations
-- 001..005 (backend/migrations/001_faculty_core.sql .. 005_audit.sql) to
-- PostgreSQL. The module's SQL is NOT applied as-is:
--   * TEXT timestamps -> TIMESTAMPTZ (created_at/updated_at/reviewed_at,
--     expires_at, used_at, last_synced_at, synced_at, submitted_at,
--     cancelled_at, reopened_at, started_at, finished_at,
--     access_token_expires_at). session_date stays TEXT (YYYY-MM-DD) and
--     start_time/end_time stay TEXT (HH:MM) — the services compare them
--     as strings.
--   * TEXT JSON -> JSONB (attachments, stats, snapshot, metadata).
--   * SMALLINT flags -> BOOLEAN (active, category_overridden).
--   * Opaque TEXT host refs -> real FOREIGN KEYs: user_id -> "user"(id),
--     batch_ref -> batches(id), section_ref -> sections(id),
--     student_ref -> "user"(id) (the student's Better Auth id; the
--     DirectoryAdapter returns student_user_id as studentRef).
-- All unique constraints + CHECKs from the module are kept — they carry
-- business rules (one faculty per course/batch/section, one session per
-- course/date, one record per session/student, sheet states, submit lock
-- via status, single RUNNING sync per section).
--
-- The module's own fac_faculty_profiles table is the approval record the
-- module services read/write (department is free TEXT there, as in the
-- module). The host faculty_profiles table (0014) is the shared academic
-- record; the AuthAdapter treats an APPROVED row in EITHER table as the
-- faculty role. A future Stage B step may unify the two; do not merge
-- them silently here.
--
-- Additive only, IF NOT EXISTS, idempotent. Depends on 0014 (batches,
-- sections) and 0001 ("user").

-- ---------------------------------------------------------------------------
-- fac_faculty_profiles + fac_approval_history (module 001).
-- ---------------------------------------------------------------------------
create table if not exists fac_faculty_profiles (
  id text primary key,
  user_id text not null unique references "user" (id) on delete cascade,
  designation text not null,
  department text not null,
  phone text,
  approval_status text not null check (approval_status in ('PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED')),
  reviewed_by text references "user" (id) on delete set null,
  reviewed_at timestamptz,
  review_reason text,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index if not exists idx_fac_profiles_status on fac_faculty_profiles (approval_status);
create index if not exists idx_fac_profiles_department on fac_faculty_profiles (department);

create table if not exists fac_approval_history (
  id text primary key,
  faculty_profile_id text not null references fac_faculty_profiles (id) on delete cascade,
  from_status text,
  to_status text not null check (to_status in ('PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED')),
  actor_user_id text not null references "user" (id),
  reason text,
  created_at timestamptz not null
);
create index if not exists idx_fac_approval_history_profile on fac_approval_history (faculty_profile_id, created_at);

-- A faculty member teaches a course to one batch+section. Maxima have NO
-- defaults on purpose (spec gives none — module assumption A1).
create table if not exists fac_section_courses (
  id text primary key,
  faculty_profile_id text not null references fac_faculty_profiles (id),
  course_code text not null,
  course_title text not null,
  batch_ref text not null references batches (id),
  batch_label text not null,
  section_ref text not null references sections (id),
  section_label text not null,
  max_assignment_marks numeric(7, 2) not null check (max_assignment_marks >= 0),
  max_project_marks numeric(7, 2) not null check (max_project_marks >= 0),
  max_others_marks numeric(7, 2) not null check (max_others_marks >= 0),
  max_attendance_marks numeric(7, 2) not null check (max_attendance_marks >= 0),
  active boolean not null default true,
  created_by text not null references "user" (id),
  created_at timestamptz not null,
  updated_at timestamptz not null,
  unique (course_code, batch_ref, section_ref)
);
create index if not exists idx_fac_section_courses_faculty on fac_section_courses (faculty_profile_id);
create index if not exists idx_fac_section_courses_batch on fac_section_courses (batch_ref, section_ref);

-- Weekly schedule. Day 0=Sunday .. 4=Thursday.
create table if not exists fac_section_schedules (
  id text primary key,
  section_course_id text not null references fac_section_courses (id) on delete cascade,
  day_of_week smallint not null check (day_of_week between 0 and 4),
  start_time text not null,
  end_time text not null,
  room text not null,
  unique (section_course_id, day_of_week, start_time)
);
create index if not exists idx_fac_schedules_course on fac_section_schedules (section_course_id);

-- ---------------------------------------------------------------------------
-- Google Classroom (module 002).
-- ---------------------------------------------------------------------------
create table if not exists fac_google_connections (
  id text primary key,
  user_id text not null unique references "user" (id) on delete cascade,
  google_email text not null,
  encrypted_refresh_token text not null,
  encrypted_access_token text,
  access_token_expires_at timestamptz,
  granted_scopes text not null,
  status text not null check (status in ('CONNECTED', 'REVOKED', 'ERROR')),
  last_error text,
  last_synced_at timestamptz,
  created_at timestamptz not null,
  updated_at timestamptz not null
);

create table if not exists fac_oauth_states (
  state_hash text primary key,
  user_id text not null references "user" (id) on delete cascade,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null
);
create index if not exists idx_fac_oauth_states_expiry on fac_oauth_states (expires_at);

create table if not exists fac_classroom_mappings (
  id text primary key,
  section_course_id text not null unique references fac_section_courses (id) on delete cascade,
  google_connection_id text not null references fac_google_connections (id) on delete cascade,
  classroom_course_id text not null,
  classroom_course_name text not null,
  created_at timestamptz not null,
  unique (google_connection_id, classroom_course_id)
);

create table if not exists fac_coursework_items (
  id text primary key,
  section_course_id text not null references fac_section_courses (id) on delete cascade,
  classroom_coursework_id text not null,
  title text not null,
  category text not null check (category in ('ASSIGNMENT', 'PROJECT', 'OTHERS')),
  category_overridden boolean not null default false,
  max_points numeric(7, 2),
  due_at text,
  source text not null check (source in ('GOOGLE', 'DEMO')),
  synced_at timestamptz not null,
  unique (section_course_id, classroom_coursework_id)
);
create index if not exists idx_fac_coursework_course on fac_coursework_items (section_course_id, category);

create table if not exists fac_student_submissions (
  id text primary key,
  coursework_item_id text not null references fac_coursework_items (id) on delete cascade,
  student_ref text not null references "user" (id) on delete cascade,
  classroom_submission_id text not null,
  classroom_state text not null,
  status text not null check (status in ('SUBMITTED', 'NOT_SUBMITTED')),
  submitted_at timestamptz,
  attachments jsonb not null default '[]'::jsonb,
  source text not null check (source in ('GOOGLE', 'DEMO')),
  synced_at timestamptz not null,
  unique (coursework_item_id, student_ref)
);
create index if not exists idx_fac_submissions_student on fac_student_submissions (student_ref);

create table if not exists fac_sync_runs (
  id text primary key,
  section_course_id text not null references fac_section_courses (id) on delete cascade,
  started_by text not null references "user" (id),
  status text not null check (status in ('RUNNING', 'SUCCESS', 'FAILED')),
  stats jsonb,
  error text,
  started_at timestamptz not null,
  finished_at timestamptz
);
-- Only one RUNNING sync per section (race protection).
create unique index if not exists uq_fac_sync_running on fac_sync_runs (section_course_id) where status = 'RUNNING';

-- ---------------------------------------------------------------------------
-- Attendance (module 003).
-- ---------------------------------------------------------------------------
create table if not exists fac_attendance_sessions (
  id text primary key,
  section_course_id text not null references fac_section_courses (id) on delete cascade,
  session_date text not null,
  status text not null check (status in ('HELD', 'CANCELLED')),
  cancel_reason text,
  cancelled_by text references "user" (id) on delete set null,
  cancelled_at timestamptz,
  reopened_by text references "user" (id) on delete set null,
  reopened_at timestamptz,
  created_by text not null references "user" (id),
  created_at timestamptz not null,
  updated_at timestamptz not null,
  unique (section_course_id, session_date)
);
create index if not exists idx_fac_sessions_course_date on fac_attendance_sessions (section_course_id, session_date);

create table if not exists fac_attendance_records (
  id text primary key,
  session_id text not null references fac_attendance_sessions (id) on delete cascade,
  student_ref text not null references "user" (id) on delete cascade,
  status text not null check (status in ('PRESENT', 'ABSENT')),
  unique (session_id, student_ref)
);
create index if not exists idx_fac_att_records_student on fac_attendance_records (student_ref);

-- ---------------------------------------------------------------------------
-- Marks sheets (module 004).
-- ---------------------------------------------------------------------------
create table if not exists fac_submission_marks (
  id text primary key,
  coursework_item_id text not null references fac_coursework_items (id) on delete cascade,
  student_ref text not null references "user" (id) on delete cascade,
  marks numeric(7, 2) not null check (marks >= 0),
  graded_by text not null references "user" (id),
  updated_at timestamptz not null,
  unique (coursework_item_id, student_ref)
);

create table if not exists fac_marks_sheets (
  id text primary key,
  section_course_id text not null unique references fac_section_courses (id) on delete cascade,
  status text not null check (status in ('DRAFT', 'SUBMITTED_TO_ADMIN', 'RETURNED_FOR_CORRECTION')),
  version integer not null default 1,
  submitted_at timestamptz,
  submitted_by text references "user" (id) on delete set null,
  created_at timestamptz not null,
  updated_at timestamptz not null
);
create index if not exists idx_fac_marks_sheets_status on fac_marks_sheets (status, submitted_at);

create table if not exists fac_marks_sheet_entries (
  id text primary key,
  marks_sheet_id text not null references fac_marks_sheets (id) on delete cascade,
  student_ref text not null references "user" (id) on delete cascade,
  student_number text not null,
  student_name text not null,
  assignment_marks numeric(7, 2),
  project_marks numeric(7, 2),
  others_marks numeric(7, 2),
  assignment_source text not null default 'SYNCED' check (assignment_source in ('SYNCED', 'MANUAL')),
  project_source text not null default 'SYNCED' check (project_source in ('SYNCED', 'MANUAL')),
  others_source text not null default 'SYNCED' check (others_source in ('SYNCED', 'MANUAL')),
  attendance_marks numeric(7, 2),
  total_marks numeric(8, 2) not null default 0,
  updated_at timestamptz not null,
  unique (marks_sheet_id, student_ref)
);

create table if not exists fac_marks_submission_history (
  id text primary key,
  marks_sheet_id text not null references fac_marks_sheets (id) on delete cascade,
  action text not null check (action in ('SUBMITTED', 'RETURNED_FOR_CORRECTION')),
  actor_user_id text not null references "user" (id),
  reason text,
  snapshot jsonb,
  created_at timestamptz not null
);
create index if not exists idx_fac_marks_history_sheet on fac_marks_submission_history (marks_sheet_id, created_at);

-- ---------------------------------------------------------------------------
-- Audit (module 005). The UniConnect AuditSink writes to the host
-- audit_logs table instead; fac_audit_logs is kept as the module's
-- fallback sink so the module's DbAuditSink still works if wired.
-- ---------------------------------------------------------------------------
create table if not exists fac_audit_logs (
  id text primary key,
  actor_user_id text references "user" (id) on delete set null,
  actor_role text,
  action text not null,
  entity_type text not null,
  entity_id text,
  metadata jsonb,
  created_at timestamptz not null
);
create index if not exists idx_fac_audit_entity on fac_audit_logs (entity_type, entity_id, created_at);
create index if not exists idx_fac_audit_actor on fac_audit_logs (actor_user_id, created_at);
