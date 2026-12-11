# First-Admin / replacement-Admin provisioning (Q-009)

Owner-controlled, out-of-band procedure for creating the Platform
Admin. This REPLACES the removed `ADMIN_*` bootstrap:
`scripts/bootstrap-admin.mjs` is now a fail-closed guard — there is
no in-repo way to create the first admin except this procedure.

## Why this exists

The build runs `db:bootstrap-admin`, which fails loudly when no
admin exists. Run this procedure BEFORE that build step (or before
the first deploy) — it is the documented path to create the first
admin.

## Procedure (first admin)

1. The owner verifies the request out-of-band (the person asking
   must be the platform owner — this is a human check, not a code
   check; there is no self-promotion path anywhere in the app).
2. On the owner's own machine with `DATABASE_URL` access:
   `DATABASE_URL=postgres://... node scripts/provision-first-admin.mjs --email <email> --name "<name>"`
   The script first prints a DRY RUN of what it would do.
3. Re-run with `--yes`. The password is prompted twice (hidden
   input, min 8 chars, never logged, never from argv).
4. In ONE transaction the script creates the `"user"` row, the
   credential `account` row (scrypt hash, same as the app), the
   `admin_roles` row (`platform_admin`), and the `admin.provisioned`
   audit row.
5. The new admin signs in at `/admin/login` and enrolls TOTP
   immediately (`docs/ADMIN_TOTP.md`).

## Rules

- **Exactly one active Platform Admin, always.** The script
  refuses if ANY `platform_admin` already exists (checked before
  and inside the transaction), and migration 0037 enforces the
  same rule at the DB level (partial unique index
  `uq_admin_roles_one_platform_admin`).
- No public registration, no self-promotion, no break-glass
  account, no hardcoded credentials, no `ADMIN_*` shortcuts.
- A replacement admin is provisioned the same way ONLY after
  out-of-band owner verification. The OLD admin's account is
  handled separately: a locked-out admin uses the recovery
  procedure (`docs/ADMIN_LOCKOUT_RECOVERY.md`); a departing admin
  is removed by the owner through the same supervised SQL path —
  this script never deletes or disables an existing admin.
- Lost authenticator: use a recovery code, or the offline recovery
  procedure. Never provision a second admin to work around a lost
  authenticator — the script refuses while one exists.

## Tests

`scripts/admin-recovery-provision.test.mjs` (refusal when an admin
exists, taken email, one-transaction creation, dry-run, DATABASE_URL
required). The `pg` connection in `main()` is only used when the
owner runs the script with `--yes`; tests use a fake DB port.
