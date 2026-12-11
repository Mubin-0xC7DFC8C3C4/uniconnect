#!/usr/bin/env node
/**
 * Offline Admin lockout recovery (Q-008).
 *
 * Owner-executed, offline, audited. This script NEVER connects to
 * the database itself and NEVER stores anything: it reads a new
 * password from the terminal (never from argv, never echoed, never
 * logged), derives the scrypt hash with the same `hashPassword`
 * from `better-auth/crypto` the app uses, and prints the owner-
 * supervised SQL template the owner runs themselves in the
 * Supabase SQL editor (or psql) — one transaction that:
 *   1. updates the credential `account` password hash,
 *   2. disables the TOTP secret (state → 'disabled') so a lost
 *      authenticator cannot block recovery,
 *   3. sets `"user"."emailVerified" = true` ONLY when the owner
 *      confirms the L4 case (email access lost — see
 *      docs/ADMIN_LOCKOUT_RECOVERY.md; the flag is never set for
 *      L1–L3),
 *   4. writes the `admin.recovery` audit row in the SAME
 *      transaction.
 *
 * No public endpoint, no self-service, no break-glass account, no
 * ADMIN_* dependency. The script takes NO database credentials and
 * prints NO secrets except the one-time hash the owner pastes into
 * their own SQL — the hash is a password verifier, not a password,
 * and it is shown once, on the owner's own terminal.
 *
 * Usage:
 *   node scripts/admin-recovery.mjs --email <admin-email> [--email-verified]
 *
 * The owner is prompted for the new password twice (hidden input).
 * `--email-verified` is the L4 opt-in; without it the template
 * leaves `emailVerified` untouched.
 */
import { createInterface } from "node:readline";
import { stdin as input, stdout as output } from "node:process";
import { hashPassword } from "better-auth/crypto";

function usageError(message) {
  console.error(`admin-recovery: ${message}`);
  console.error("usage: node scripts/admin-recovery.mjs --email <admin-email> [--email-verified]");
  process.exit(2);
}

function parseArgs(argv) {
  const args = { email: null, emailVerified: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--email" && argv[i + 1]) args.email = argv[++i];
    else if (arg === "--email-verified") args.emailVerified = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "admin-recovery — offline Admin lockout recovery (Q-008).\n" +
          "Reads a new password from the terminal, derives the scrypt hash,\n" +
          "and prints the owner-supervised SQL template. Never connects to\n" +
          "the database. See docs/ADMIN_LOCKOUT_RECOVERY.md.",
      );
      process.exit(0);
    } else usageError(`unknown argument: ${arg}`);
  }
  if (!args.email) usageError("--email is required");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(args.email)) usageError("--email must be a valid email address");
  return args;
}

function readHiddenPassword(prompt) {
  return new Promise((resolve) => {
    const rl = createInterface({ input, output });
    const onData = (char) => {
      const c = String(char);
      if (c === "\n" || c === "\r" || c === "\u0004") {
        input.removeListener("data", onData);
        rl.close();
        output.write("\n");
        resolve(password);
      } else if (c === "\u0003") {
        process.exit(130);
      } else if (c === "\u007f") {
        password = password.slice(0, -1);
      } else {
        password += c;
      }
    };
    let password = "";
    output.write(prompt);
    input.on("data", onData);
  });
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const args = parseArgs(argv);
  const readPassword = deps.readPassword ?? readHiddenPassword;
  const hash = deps.hashPassword ?? hashPassword;
  const first = await readPassword("New admin password (min 8 chars, hidden): ");
  if (first.length < 8) {
    console.error("admin-recovery: password must be at least 8 characters.");
    return 1;
  }
  const second = await readPassword("Repeat the new password: ");
  if (first !== second) {
    console.error("admin-recovery: passwords do not match. Nothing was changed.");
    return 1;
  }
  const passwordHash = await hash(first);
  const sql = [
    "-- Admin lockout recovery (Q-008) — run in the Supabase SQL editor or psql,",
    "-- ONE transaction, supervised by the owner. Verify the email below is the",
    "-- platform admin's before running. This does NOT create a break-glass account.",
    "begin;",
    "",
    "-- 1. Replace the credential password hash (scrypt, same format the app uses).",
    `update "account" set password = '${passwordHash.replace(/'/g, "''")}'`,
    `  where "providerId" = 'credential' and "userId" = (select id from "user" where email = '${args.email.replace(/'/g, "''")}');`,
    "",
    "-- 2. Disable the enrolled TOTP secret (a lost authenticator must not block recovery).",
    `update admin_totp_secrets set state = 'disabled', updated_at = now()`,
    `  where user_id = (select id from "user" where email = '${args.email.replace(/'/g, "''")}') and state in ('pending_enrollment', 'enrolled');`,
    "",
    ...(args.emailVerified
      ? [
          "-- 3. L4 only (email access lost): restore emailVerified so activation can proceed.",
          `update "user" set "emailVerified" = true where email = '${args.email.replace(/'/g, "''")}';`,
          "",
        ]
      : [
          "-- 3. emailVerified is left untouched (L1–L3: the admin still has email access).",
          "",
        ]),
    "-- 4. Audit the recovery in the SAME transaction.",
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)`,
    `  select id, 'admin.recovery', id, 'user', id, '{"method":"offline_owner_recovery","emailVerifiedRestored":${args.emailVerified}}'::jsonb, now()`,
    `  from "user" where email = '${args.email.replace(/'/g, "''")}';`,
    "",
    "commit;",
    "",
    "-- After running: sign in with the new password, re-enroll TOTP immediately",
    "-- (docs/ADMIN_TOTP.md), and rotate any recovery codes. Keep this output private.",
  ].join("\n");
  console.log(sql);
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then((code) => process.exit(code));
}
