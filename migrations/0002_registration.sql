-- UniConnect registration schema (0002).
--
-- Activation fix: the Better Auth identity schema lives in
-- migrations/auth/0001_auth.sql, but neither migration applier descends into
-- subdirectories (scripts/migrate.mjs uses a non-recursive readdir; the PGLite
-- bootstrap in src/lib/db.ts uses a non-recursive import.meta.glob). That file
-- was therefore never applied. The fix is a byte-identical copy at
-- migrations/0001_auth.sql (this file's predecessor); do NOT edit either copy's
-- contents and do NOT make the appliers' globs recursive. This file (0002)
-- depends on 0001: its foreign keys reference the "user" table it creates.
--
-- Conventions: snake_case, timestamptz timestamps, TEXT ids (Better Auth user
-- ids are TEXT, not UUIDs). All tables are CREATE TABLE IF NOT EXISTS and all
-- indexes are CREATE ... IF NOT EXISTS, so re-running is safe. Applied files
-- are recorded by basename in _migrations and never run again.

-- ---------------------------------------------------------------------------
-- student_profiles: one row per registered student, keyed by Better Auth user.
-- ---------------------------------------------------------------------------
create table if not exists student_profiles (
  user_id text primary key references "user" (id) on delete cascade,
  full_name text not null,
  phone text not null,
  personal_email text not null,
  university text not null default 'Metropolitan University',
  department text,
  batch text,
  student_id text not null unique,
  address text,
  status text not null default 'pending_review'
    check (status in ('pending_review', 'active', 'rejected', 'suspended')),
  rejection_reason text,
  activated_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Case/whitespace-insensitive student-ID uniqueness: ' MU-123 ' and 'mu-123'
-- must collide even though the plain UNIQUE constraint above is case-sensitive.
create unique index if not exists student_profiles_student_id_ci_idx
  on student_profiles (upper(btrim(student_id)));
create index if not exists student_profiles_status_idx
  on student_profiles (status);
create index if not exists student_profiles_department_idx
  on student_profiles (department);

-- ---------------------------------------------------------------------------
-- verification_requests: one open request per student at a time (see the
-- partial unique index below); history is kept after a decision.
-- (Created before id_documents: id_documents references this table.)
-- ---------------------------------------------------------------------------
create table if not exists verification_requests (
  id text primary key default gen_random_uuid()::text,
  user_id text not null references "user" (id) on delete cascade,
  status text not null default 'pending_review'
    check (status in ('pending_review', 'manual_review', 'auto_verified',
                      'verification_failed', 'rejected', 'approved')),
  decision_reason text,
  ocr_json jsonb,
  confidence numeric(5, 4) check (confidence is null or (confidence >= 0 and confidence <= 1)),
  submitted_at timestamptz not null default now(),
  decided_at timestamptz,
  decided_by text references "user" (id) on delete set null
);

-- At most one undecided request per student.
create unique index if not exists verification_requests_one_open_per_user_idx
  on verification_requests (user_id)
  where status in ('pending_review', 'manual_review');
create index if not exists verification_requests_status_submitted_idx
  on verification_requests (status, submitted_at);

-- ---------------------------------------------------------------------------
-- id_documents: front/back ID card images for one verification request.
-- The image bytes live in object storage (see src/lib/storage.server.ts);
-- only the storage key, size and SHA-256 live here. Never store image bytes,
-- base64 or signed URLs in the database.
-- ---------------------------------------------------------------------------
create table if not exists id_documents (
  id text primary key default gen_random_uuid()::text,
  user_id text not null references "user" (id) on delete cascade,
  verification_request_id text not null
    references verification_requests (id) on delete cascade,
  side text not null check (side in ('front', 'back')),
  storage_key text not null unique,
  content_type text not null
    check (content_type in ('image/jpeg', 'image/png', 'image/webp')),
  byte_size integer not null check (byte_size > 0 and byte_size <= 5242880),
  sha256_hex text not null check (char_length(sha256_hex) = 64),
  uploaded_at timestamptz not null default now(),
  unique (verification_request_id, side)
);

-- ---------------------------------------------------------------------------
-- otp_codes: hashed one-time codes. Plaintext codes are NEVER stored or
-- logged; only the scrypt hash + salt live here (see src/lib/otp.server.ts).
-- ---------------------------------------------------------------------------
create table if not exists otp_codes (
  id text primary key default gen_random_uuid()::text,
  user_id text references "user" (id) on delete cascade,
  identifier text not null,
  channel text not null check (channel in ('email', 'sms')),
  purpose text not null
    check (purpose in ('signup_email', 'password_reset', 'phone_change', 'login')),
  code_hash text not null,
  code_salt text not null,
  expires_at timestamptz not null,
  attempts integer not null default 0 check (attempts >= 0),
  max_attempts integer not null default 5 check (max_attempts > 0),
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists otp_codes_identifier_purpose_created_idx
  on otp_codes (identifier, purpose, created_at desc);
create index if not exists otp_codes_expires_unconsumed_idx
  on otp_codes (expires_at)
  where consumed_at is null;

-- ---------------------------------------------------------------------------
-- admin_reviews: the human decision trail for verification requests.
-- ---------------------------------------------------------------------------
create table if not exists admin_reviews (
  id text primary key default gen_random_uuid()::text,
  verification_request_id text not null
    references verification_requests (id) on delete cascade,
  reviewer_id text not null references "user" (id),
  decision text not null
    check (decision in ('approved', 'rejected', 'requested_resubmission')),
  note text,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- admin_roles: platform admins (no university) vs university moderators
-- (exactly one university). Enforced by the CHECK below, not by convention.
-- ---------------------------------------------------------------------------
create table if not exists admin_roles (
  user_id text primary key references "user" (id) on delete cascade,
  role text not null check (role in ('platform_admin', 'university_moderator')),
  university text,
  granted_by text references "user" (id) on delete set null,
  granted_at timestamptz not null default now(),
  check (
    (role = 'platform_admin' and university is null)
    or (role = 'university_moderator' and university is not null)
  )
);

-- ---------------------------------------------------------------------------
-- audit_logs: append-only administrative audit trail.
-- ---------------------------------------------------------------------------
create table if not exists audit_logs (
  id text primary key default gen_random_uuid()::text,
  actor_user_id text references "user" (id) on delete set null,
  action text not null,
  target_user_id text references "user" (id) on delete set null,
  target_type text,
  target_id text,
  metadata jsonb not null default '{}'::jsonb,
  ip_address text,
  user_agent text,
  created_at timestamptz not null default now()
);

create index if not exists audit_logs_actor_idx on audit_logs (actor_user_id);
create index if not exists audit_logs_target_user_idx on audit_logs (target_user_id);
create index if not exists audit_logs_action_idx on audit_logs (action);
