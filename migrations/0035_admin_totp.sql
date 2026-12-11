-- 0035: Admin TOTP secrets + recovery codes (Q-006).
--
-- Proposal: proposal-totp-secure-design-q006-2026-12-10.md,
-- decisions D1–D8 as implemented in `src/lib/auth/totp.server.ts`.
--
-- D1 (library): the Better Auth `two-factor` plugin was EVALUATED
-- first and NOT adopted: it encrypts the TOTP secret with the Better
-- Auth secret itself (`secretConfig`), which violates D3 (a dedicated
-- env-held key, never the Better Auth secret), and its flow is generic
-- (all users, trust-device cookies), not admin-only. TOTP is custom
-- RFC 6238 verification over custom storage (this migration).
-- D2: separate `admin_totp_secrets` table — never a column on
-- `admin_roles` or `"user"`, never in a session.
-- D3: AES-256-GCM at rest (per-secret random IV + auth tag, `v1` format
-- shared with the faculty `AesGcmTokenCipher` precedent); key from the
-- dedicated env secret `TOTP_ENCRYPTION_KEY` (32 bytes, base64).
-- No secret is ever stored plaintext; no secret is ever backfilled:
-- this migration creates empty tables, enrollment is an explicit
-- admin act afterwards.
-- D5: enrollment state is a first-class column (`state`), never
-- inferred from "a secret row exists". A `pending_enrollment` secret
-- expires after 24h (`expires_at`) and can never authenticate.
-- D6: ±1-step window, replay protection (`last_used_step`), 5-attempt
-- lockout (`failed_attempts` / `locked_until`, mirroring the OTP
-- 5-attempt pattern) — all enforced in code, columns here.
-- D7: 10 single-use scrypt-hashed recovery codes per enrollment
-- (`admin_totp_recovery_codes`, same hash pattern as `otp_codes`).
-- D8: session unchanged for v1 (7-day sliding session).
--
-- At most one live (pending or enrolled) secret per admin: the
-- partial unique index below. A `disabled` secret stays as history.
-- NUMBERING: 0035 is the first migration above 0034; it lands only
-- AFTER 0029, 0031 and 0032 exist (Q-014 reserved order). Additive
-- only; re-applying is safe.
create table if not exists admin_totp_secrets (
  id text primary key default gen_random_uuid()::text,
  user_id text not null references "user" (id) on delete cascade,
  encrypted_secret text not null,
  state text not null check (state in ('pending_enrollment', 'enrolled', 'disabled')),
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  last_used_step bigint,
  failed_attempts integer not null default 0,
  locked_until timestamptz,
  updated_at timestamptz not null default now()
);

create unique index if not exists uq_admin_totp_secrets_live_user
  on admin_totp_secrets (user_id)
  where state in ('pending_enrollment', 'enrolled');

create table if not exists admin_totp_recovery_codes (
  id text primary key default gen_random_uuid()::text,
  user_id text not null references "user" (id) on delete cascade,
  code_hash text not null,
  code_salt text not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists admin_totp_recovery_codes_user_idx
  on admin_totp_recovery_codes (user_id);
