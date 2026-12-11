# Admin TOTP (Q-006)

Two-factor authentication for the Platform Admin, using RFC 6238
TOTP (authenticator apps). Student and faculty accounts are
unaffected — TOTP is admin-only.

## Why not the Better Auth two-factor plugin?

Evaluated and rejected: the plugin encrypts the TOTP secret with
the Better Auth secret itself (`secretConfig`), which violates the
design rule that the TOTP key must be a dedicated env-held key,
never the Better Auth secret; and its flow is generic (all users,
trust-device cookies), not admin-only. The implementation is a
custom RFC 6238 verifier over custom storage (migration 0035).

## Setup

1. Provision the admin first (`docs/ADMIN_PROVISIONING.md`).
2. Set `TOTP_ENCRYPTION_KEY` on the Render service (and locally in
   `.env` for dev): a 256-bit key, base64 or hex. Generate one with:
   `node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"`
   The key is env-held only ($0, no paid KMS). **Key rotation =
   re-enrollment**: changing the key makes existing secrets
   undecryptable, so every admin must re-enroll after a rotation.
   There is no key-rotation migration.
3. The admin signs in at `/admin/login`, then enrolls TOTP from the
   Admin settings (begin → scan the QR → confirm with a code).
   The QR is served as a PNG; the raw secret is NEVER displayed
   and never leaves the server. The pending enrollment expires
   after 24 hours.

## Behaviour

- Required on every NEW admin login once enrolled. Not required
  during a valid session (session unchanged for v1).
- ±1-step window (30 s steps, 6 digits). Replay protection: a code
  is single-use per step (`last_used_step`).
- 5 failed attempts → 15-minute lockout (mirrors the OTP pattern);
  failures and lockouts are audited.
- 10 single-use recovery codes (format `XXXX-XXXX-XXXX`),
  scrypt-hashed at rest, shown once at enrollment. A recovery code
  signs in exactly once and is then consumed.
- A missing code returns `TOTP_REQUIRED` (the login page prompts
  for it); a wrong code returns the generic invalid-credentials
  error (never distinguishing password from code); a lockout
  returns `TOTP_LOCKED`.
- If `TOTP_ENCRYPTION_KEY` is missing while an admin is enrolled,
  sign-in fails CLOSED (500 `ADMIN_TOTP_UNAVAILABLE`) — it never
  silently drops to password-only. An unenrolled admin is
  unaffected by a missing key.

## Lockout

If the authenticator is lost, use a recovery code. If all recovery
codes are lost too, the owner runs the offline recovery procedure
(`docs/ADMIN_LOCKOUT_RECOVERY.md`) — there is no self-service
reset and no public endpoint. **TOTP must not be usable until the
recovery procedure exists — it does (same release).**

## Tables (migration 0035)

- `admin_totp_secrets` — encrypted secret (AES-256-GCM,
  `v1.iv.tag.ciphertext` base64url), state
  (`pending_enrollment` / `enrolled` / `disabled`), `last_used_step`,
  `failed_attempts`, `locked_until`. One live secret per admin
  (partial unique index).
- `admin_totp_recovery_codes` — scrypt-hashed codes, `consumed_at`.

## Tests

`src/lib/auth/totp.test.ts` (RFC 6238 vectors, window, base32),
`totp-crypto.test.ts` (cipher, fail-closed keys),
`totp.server.test.ts` (enrollment, verification, replay, lockout,
recovery codes, role isolation, 15 tests). Sign-in integration is
covered in the admin sign-in tests.
