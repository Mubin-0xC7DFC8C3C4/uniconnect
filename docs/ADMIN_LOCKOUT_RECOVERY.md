# Admin lockout recovery (Q-008)

Owner-controlled, offline, audited recovery for a locked-out
Platform Admin. There is no public endpoint, no self-service
reset, no break-glass account, and no `ADMIN_*` dependency.

## When to use it

| Case | What happened | Recovery |
| --- | --- | --- |
| L1 | Password forgotten, authenticator + recovery codes OK | Reset the password only (template step 1). TOTP stays enrolled. |
| L2 | Authenticator lost, password + recovery codes OK | Use a recovery code to sign in, then re-enroll TOTP. No SQL needed. |
| L3 | Authenticator + all recovery codes lost, password OK | Reset the password + disable the TOTP secret (template steps 1–2), sign in, re-enroll TOTP immediately. |
| L4 | Email access lost as well | As L3, plus `--email-verified` so the template also restores `emailVerified` (step 3). This is the ONLY case where the flag is touched. |
| L5 | No admin can be reached at all | Provision a replacement admin (`docs/ADMIN_PROVISIONING.md`) after out-of-band owner verification. |

## Procedure

1. On the owner's own machine (never on a shared screen, never
   in chat), run:
   `node scripts/admin-recovery.mjs --email <admin-email> [--email-verified]`
2. Enter a new password twice (hidden input, min 8 chars). The
   script derives the scrypt hash with the same `hashPassword` the
   app uses and prints the SQL template — it NEVER connects to the
   database and NEVER stores anything.
3. In the Supabase SQL editor (or `psql`), verify the email is the
   platform admin's, then run the printed SQL as ONE transaction.
   It updates the credential password hash, disables the TOTP
   secret, optionally restores `emailVerified` (L4 only), and
   writes the `admin.recovery` audit row in the same transaction.
4. Sign in with the new password and re-enroll TOTP immediately
   (`docs/ADMIN_TOTP.md`). Rotate any recovery codes.
5. Keep the printed output private — it contains a password hash
   (a verifier, not a password, but still sensitive). Do not paste
   it into chat, files, or tickets.

## Rules

- The recovery SQL is owner-supervised: the owner reads it before
  running it. The script never runs SQL itself.
- The password is read from the terminal only — never from argv,
  never from an environment variable, never logged.
- TOTP must not be usable until this procedure exists — it exists
  alongside TOTP in the same release.

## Tests

`scripts/admin-recovery-provision.test.mjs` (template shape,
L4 flag, mismatched-password abort, no password in output).
A scratch-DB dry run of the printed SQL is required before the
procedure is approved for production use — see the final
implementation report.
