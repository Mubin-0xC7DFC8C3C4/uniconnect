/**
 * Local email/password sign-in (this app's Better Auth DB — not the broker).
 *
 * ENABLED. Gated by `VITE_AUTH_ENABLED` (auth as a whole stays off unless the
 * deployer sets it — see `./server.ts`) and requires `DATABASE_URL` plus the
 * applied migrations (Better Auth `0001_auth.sql` + the registration tables)
 * — without a real database there is nowhere for credential users to live,
 * and `verify.server.ts` fails closed in that case.
 *
 * Sign-up / sign-in forms use `authClient.signUp.email` /
 * `authClient.signIn.email` from `@/lib/auth/client`. Passwords are hashed
 * by Better Auth itself (scrypt via `better-auth/crypto`); see
 * `register.server.ts` / `password-reset.server.ts` for the server-side flows
 * that write those hashes.
 *
 * Do NOT edit `server.ts` for this — that file is frozen pre-wired config.
 * The Grok Google/X broker is GONE: the owner ruled on 2026-11-28 to
 * remove Grok sign-in from production; `providers.ts` was deleted and
 * the broker plugin removed from `server.ts` (see `docs/GROK_REMOVAL.md`).
 */
export const emailAndPasswordEnabled = true;
