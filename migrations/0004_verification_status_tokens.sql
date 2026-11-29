-- Verification status tokens (0004, Stream A).
--
-- A pending applicant has no Better Auth session yet, so the status page
-- cannot use the session lookup. Instead, registration issues a
-- single-application status token (see
-- `src/lib/registration/verification-status.server.ts`):
--   - the plaintext token (32 random bytes, base64url) is returned ONCE in
--     the registration response and stored in the applicant's browser;
--   - only its SHA-256 hash is stored here — the plaintext is never stored
--     or logged, so a database read alone cannot impersonate an applicant;
--   - the token is scoped to exactly one `verification_requests` row, expires
--     7 days after issue, and is consumed (consumed_at set) the first time
--     it delivers a TERMINAL decision (approved / rejected / auto_verified /
--     verification_failed). While the request is undecided it stays usable
--     for polling; after the terminal read the applicant must sign in to
--     see anything further.
--   - guessing another application's id is useless: status lookup is by
--     token hash only, and an unknown/expired/consumed token returns the
--     same 404 as an unknown application.
--
-- No plaintext token, user id, or application id is a credential on its own
-- in this table: the hash is the lookup key and the request id is only the
-- scope. Rows are deleted automatically with their verification request
-- (ON DELETE CASCADE).

create table if not exists verification_status_tokens (
  token_hash text primary key,
  verification_request_id text not null
    references verification_requests (id) on delete cascade,
  expires_at timestamptz not null,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists verification_status_tokens_request_idx
  on verification_status_tokens (verification_request_id);
