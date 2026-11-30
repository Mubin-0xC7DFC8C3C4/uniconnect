-- UniConnect routine tables (0016).
--
-- Phase 2 Stage A. Design doc §5. The original PDF is kept as the
-- official source (private storage); the DB is the structured source of
-- truth. Nothing is auto-published: entries stay unmatched/ambiguous
-- until an Admin corrects + publishes them.
--
-- Additive only, IF NOT EXISTS, idempotent. Depends on 0014 (academic
-- core) and 0001 ("user").

-- ---------------------------------------------------------------------------
-- routine_uploads: one row per Admin PDF upload.
-- ---------------------------------------------------------------------------
create table if not exists routine_uploads (
  id text primary key default gen_random_uuid()::text,
  uploaded_by text not null references "user" (id),
  original_filename text not null,
  storage_key text not null,
  academic_session_id text references academic_sessions (id),
  status text not null default 'uploaded'
    check (status in ('uploaded', 'processing', 'extracted', 'validated', 'published', 'failed')),
  extraction_summary jsonb not null default '{}'::jsonb,
  published_at timestamptz,
  published_by text references "user" (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists routine_uploads_session_idx on routine_uploads (academic_session_id);
create index if not exists routine_uploads_status_idx on routine_uploads (status);

-- ---------------------------------------------------------------------------
-- routine_entries: one row per (batch+section, day, time slot) class.
-- course_offering_id / faculty_profile_id stay NULL until matched;
-- match_status records why. Raw fields are kept verbatim so an Admin can
-- see exactly what the PDF said.
-- ---------------------------------------------------------------------------
create table if not exists routine_entries (
  id text primary key default gen_random_uuid()::text,
  routine_upload_id text not null references routine_uploads (id) on delete cascade,
  course_offering_id text references course_offerings (id),
  day_of_week smallint not null check (day_of_week between 0 and 4),
  start_time text not null,
  end_time text not null,
  room text,
  batch_id text references batches (id),
  section_id text references sections (id),
  faculty_profile_id text references faculty_profiles (id),
  course_code_raw text,
  course_short_form_raw text,
  faculty_short_form_raw text,
  room_raw text,
  match_status text not null default 'ambiguous'
    check (match_status in ('matched', 'unknown_course', 'unknown_faculty', 'missing_batch_section', 'duplicate', 'overlap', 'ambiguous', 'invalid_time', 'conflict')),
  match_notes text,
  corrected_by text references "user" (id) on delete set null,
  corrected_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists routine_entries_upload_idx on routine_entries (routine_upload_id);
create index if not exists routine_entries_offering_idx on routine_entries (course_offering_id);
create index if not exists routine_entries_batch_section_idx on routine_entries (batch_id, section_id, day_of_week);
create index if not exists routine_entries_match_idx on routine_entries (match_status);

-- ---------------------------------------------------------------------------
-- routine_versions: version history per session; only one current version
-- per session.
-- ---------------------------------------------------------------------------
create table if not exists routine_versions (
  id text primary key default gen_random_uuid()::text,
  academic_session_id text not null references academic_sessions (id),
  routine_upload_id text not null references routine_uploads (id),
  version_no integer not null check (version_no > 0),
  published_by text references "user" (id) on delete set null,
  published_at timestamptz not null default now(),
  is_current boolean not null default false,
  unique (academic_session_id, version_no)
);
create unique index if not exists routine_versions_current_idx
  on routine_versions (academic_session_id) where is_current;
-- (academic_session_id is NOT NULL here, so plain uniqueness suffices.)
create index if not exists routine_versions_upload_idx on routine_versions (routine_upload_id);
