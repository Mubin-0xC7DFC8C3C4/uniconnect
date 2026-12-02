/**
 * Self-hosted Better Auth for THIS app (server-only).
 *
 * Email/password ONLY. The Grok auth broker federation (Google/X via the
 * generic-OAuth plugin, the shared live-preview client, and the sign-in
 * popup flow) was REMOVED 2026-11-28 — see `docs/GROK_REMOVAL.md`. There is no
 * federated sign-in path anymore: no broker, no OAuth callbacks, no baked-in
 * client secret. `GROK_AUTH_*` env vars, if still injected by the deployer,
 * are ignored (a warning is logged) — federation cannot come back by env
 * alone.
 *
 * The app runs its own Better Auth at `/api/auth/*`, so the session cookie stays
 * on this app's own origin.
 *
 * Modes:
 *   - Deployed: the deployer injects `BETTER_AUTH_URL` + `DATABASE_URL` (+
 *     `BETTER_AUTH_SECRET`), so real email/password auth is persisted in
 *     Postgres.
 *   - Sandbox live preview: no injection -> the preview's
 *     `https://*.grok-sandbox.com` origin is derived from the request, so
 *     email/password sign-in works (no demo users). Sessions and identities
 *     persist in the embedded PGLite DB (same DB as app data); the process
 *     restart wipes both. Live-preview iframe clients use a bearer token
 *     (partitioned cookies) — see `client.ts`.
 *   - Off (`VITE_AUTH_ENABLED=false`, the shipped default): `requireUserId`
 *     resolves a dev user with no database configured, and throws fail-closed
 *     once `DATABASE_URL` is set (see `verify.server.ts`).
 *
 * NEVER import this from client code — it pulls in `pg` + server-only Better
 * Auth internals. The client uses `@/lib/auth/client`; components read the
 * user via `@/lib/auth/use-current-user`; server functions get a verified id
 * via `@/lib/auth/middleware`.
 */
import { betterAuth } from "better-auth";
import { bearer } from "better-auth/plugins";
import { tanstackStartCookies } from "better-auth/tanstack-start";
import { getCookie } from "@tanstack/react-start/server";
import { randomBytes } from "node:crypto";
import { Pool } from "pg";
import { pgConnectionOptions, ensureDbReady, getPglite } from "../db";
import {
  isProductionEnvironment,
  type ProductionDetectionOptions,
} from "../health.server.ts";
import { emailAndPasswordEnabled } from "./email-password";
import {
  adminSignInPlugin,
  createAdminSessionBlockHook,
} from "./admin-sign-in.server";
import { gateIdentitySessions } from "./gate-session.server";
import { pgliteDialect } from "./pglite-dialect";

// Kick (and share) PGLite bootstrap as soon as the auth server module loads.
void ensureDbReady();

/**
 * Preview secret must outlive module reloads: PGLite (and its session rows) is
 * stored on `globalThis`, so an HMR re-eval of this file must NOT mint a new
 * signing secret or every existing session becomes invalid mid-dev. Process
 * restart clears both the secret and PGLite together.
 *
 * NOTE: this is the app's own Better Auth signing secret fallback (used by
 * `resolveAuthSecret()` below), NOT a Grok credential — it is random per
 * process and never the committed preview client secret. The
 * `__grokAuthPreviewSecret__` global name is a leftover from when the Grok
 * broker lived in this file; the value it holds has nothing to do with Grok.
 */
const globalAuthRef = globalThis as typeof globalThis & {
  __grokAuthPreviewSecret__?: string;
};
function previewAuthSecret(): string {
  globalAuthRef.__grokAuthPreviewSecret__ ??= randomBytes(32).toString("hex");
  return globalAuthRef.__grokAuthPreviewSecret__;
}

/**
 * G7 — resolve the Better Auth signing secret, fail-closed in production.
 *
 * - `BETTER_AUTH_SECRET` set (non-blank) → use it (trimmed).
 * - Unset + production → THROW at auth setup. A random per-process secret
 *   would mint sessions that break across Worker isolates and restarts, so
 *   a deployed build without the secret must fail loudly instead of
 *   silently issuing unusable sessions.
 * - Unset + dev/test → the process-stable dev fallback
 *   (`previewAuthSecret()`), which is safe there because dev/preview runs
 *   in a single process and PGLite is wiped on restart together with it.
 *
 * "Production" is the SINGLE shared predicate `isProductionEnvironment`
 * (`src/lib/health.server.ts`, see `docs/ENVIRONMENT_DETECTION.md`) — the same
 * one storage, email and health use. It is true when `NODE_ENV=production`
 * OR when `NODE_ENV` is unset in a production Vite build
 * (`import.meta.env.PROD` backstop); an explicit non-production `NODE_ENV`
 * is honoured. There must never be a second, divergent `NODE_ENV` check
 * in this file: that is exactly the hole G5 closed (the original G7 draft
 * used a bare NODE_ENV equality check, which would have missed a
 * production build whose deploy var was dropped). `opts.prodBuild` is the
 * test override for the build signal — production code never passes it.
 * Exported (and taking an env map, like `getStorage`/`getEmail`) so tests
 * can prove both branches without re-importing this module under
 * different env.
 */
export function resolveAuthSecret(
  envMap: Record<string, string | undefined> = process.env,
  opts: ProductionDetectionOptions = {},
): string {
  const configured = envMap.BETTER_AUTH_SECRET?.trim();
  if (configured) return configured;
  if (isProductionEnvironment(envMap, opts)) {
    throw new Error(
      "BETTER_AUTH_SECRET is not set in production — set it in the deploy environment; " +
        "refusing to mint a random per-process signing secret (sessions would break across Worker isolates and restarts)",
    );
  }
  return previewAuthSecret();
}

/** Read an env var, treating empty/whitespace as unset. */
const env = (key: string): string | undefined => {
  const value = process.env[key]?.trim();
  return value ? value : undefined;
};

// Explicit off-switch. The deployer sets `VITE_AUTH_ENABLED=true` when it
// provisions auth; set it to "false" to force auth off everywhere (dev user).
const authDisabled = env("VITE_AUTH_ENABLED") === "false";

/** True when real auth is active (email/password enforced). Re-exported by
 * `verify.server.ts` so server functions can branch on it without importing
 * this module. Previously this also required broker credentials; since the
 * Grok broker removal (2026-11-28) there is no federation, so "configured"
 * just means "not explicitly disabled". */
export const authConfigured = !authDisabled;
// still injects GROK_AUTH_* vars they are IGNORED — there is no federation
// code left for them to enable. Loud warning so a stale deploy config is
// noticed and cleaned up; never silently re-enable anything.
for (const key of [
  "GROK_AUTH_ISSUER",
  "GROK_AUTH_CLIENT_ID",
  "GROK_AUTH_CLIENT_SECRET",
] as const) {
  if (env(key)) {
    console.warn(
      `[auth] ${key} is set but Grok OAuth was removed — ignoring it. ` +
        "Remove the variable from the deploy environment.",
    );
  }
}

/**
 * Host patterns for the sandbox live preview (`*.grok-sandbox.com`). NOT
 * credential material — just the allowlist Better Auth uses to derive the
 * preview's dynamic origin per request (email/password sign-in inside the
 * preview iframe needs it). Moved here from the deleted `./preview` when the
 * Grok broker client was removed.
 */
const PREVIEW_ALLOWED_HOSTS: string[] = ["*.grok-sandbox.com"];

// This app's own Better Auth origin. When deployed the deployer injects the
// public URL. In the sandbox live preview there's no fixed URL (each preview gets
// a dynamic `*.grok-sandbox.com` host), so we hand Better Auth a dynamic baseURL:
// it derives the origin per-request from the (proxied) host, validated against the
// preview allowlist.
const explicitBaseURL = env("BETTER_AUTH_URL");
// Explicit `string[]` (not a readonly tuple) — Better Auth's DynamicBaseURLConfig
// requires a mutable `allowedHosts: string[]`.
const previewAllowedHosts: string[] = [...PREVIEW_ALLOWED_HOSTS];
// Local `npm run dev` (port 8080 contract). Browsers may send Origin as any of
// these for the same server — trusting only `localhost` rejects `127.0.0.1` and
// breaks email/password with "Invalid origin".
const LOCAL_DEV_ORIGINS: string[] = [
  "http://localhost:8080",
  "http://127.0.0.1:8080",
  "http://[::1]:8080",
];
const baseURL = explicitBaseURL ?? {
  // Include loopback hosts so dynamic baseURL resolves for local email/password
  // (not only the preview wildcard).
  allowedHosts: [...previewAllowedHosts, "localhost", "127.0.0.1", "[::1]"],
  // `auto` → trust both http:// and https:// expansions of allowedHosts
  // (preview is https; local dev is http).
  protocol: "auto" as const,
  fallback: "http://localhost:8080",
};

// The app's own Render origin (its deployment URL on Render Free).
// Render serves the app directly on this origin as well as behind the
// Cloudflare Workers proxy (workers.dev). Better Auth must trust it, or
// sign-in from the Render origin fails with "Invalid origin" — the app
// is directly reachable there (health checks, direct-origin access),
// and it is the app's own deployment origin, not a third-party origin.
// The workers.dev origin (BETTER_AUTH_URL) stays the public origin.
const RENDER_ORIGIN = "https://uniconnect-ur0m.onrender.com";

// Origins Better Auth accepts on credentialed POSTs (sign-in, etc.).
// Missing entries here surface as FORBIDDEN "Invalid origin".
// Wave 1: loopback origins are trusted ONLY when no explicit
// BETTER_AUTH_URL is deployed. When the deployer injects a public URL,
// localhost/127.0.0.1/[::1] must not be trusted origins in production —
// a loopback Origin against the deployed app is not local dev.
const trustedOrigins: string[] = explicitBaseURL
  ? [explicitBaseURL, RENDER_ORIGIN]
  : [
      // Host wildcards (matched against Origin's host)
      ...previewAllowedHosts,
      // Full-origin wildcards (matched against Origin)
      ...previewAllowedHosts.flatMap((host) => [`https://${host}`, `http://${host}`]),
      ...LOCAL_DEV_ORIGINS,
    ];

const databaseUrl = env("DATABASE_URL");

// Real Postgres when `DATABASE_URL` is set (deployed apps), else the app's
// embedded PGLite (preview) via a Kysely dialect — so Better Auth persists to the
// SAME DB as app data, including email/password users. Both use the Better Auth
// schema from `migrations/auth/0001_auth.sql`, copied into `migrations/` when
// the app turns sign-in on.
//
// G6 — the pg pool below is validated, not left to fail obscurely:
// Better Auth needs a pg-compatible pool (`database` accepts a `pg`
// Pool or a Kysely dialect). The URL is checked by
// `validatePostgresConnectionString` in `../db.ts` (scheme + host +
// database; a malformed URL fails closed before the pool is built).
// Both Supabase endpoints are accepted by validation — the Session
// Pooler (`*.pooler.supabase.com`, port 5432) and the direct host —
// because Render runs long-lived Node with a bounded pool (max 2
// connections here), not per-request Workers isolates. The DEPLOY
// value is the Session Pooler: Direct is IPv6-only on Free and
// Render is IPv4-only, so Direct is forbidden for this service
// (see render.yaml). Residual risk: the pool holds up to 2 direct
// TCP connections per instance; the Supabase pooler bounds the
// total across instances. Exported so tests can prove the validation
// without importing this module under different env.
//
// Pool limits (2026-11-28 final verification, kept 2026-11-29): per-instance
// `pg` pools previously used node-postgres defaults (max 10, no timeouts), so one
// busy instance could hold 10 connections indefinitely. The pool is
// now bounded: at most 2 connections per instance, a 5 s wait for a free
// connection, idle clients closed after 10 s, and a 5 s statement timeout
// (all app queries are indexed lookups/inserts; nothing here legitimately
// runs longer). The Supabase pooler remains the global bound.
export function resolveAuthDatabase(databaseUrl: string | undefined) {
  if (!databaseUrl) {
    return { dialect: pgliteDialect(() => getPglite()), type: "postgres" as const };
  }
  return new Pool({
    ...pgConnectionOptions(databaseUrl),
    max: 2,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 10_000,
    statement_timeout: 5000,
  });
}

const database = resolveAuthDatabase(databaseUrl);

/** Session token cookie name — also read by the live-preview popup completion page. */
export const SESSION_TOKEN_COOKIE = "__Host-grok-auth.session_token";

export const auth = betterAuth({
  baseURL,
  // Deployed apps inject BETTER_AUTH_SECRET. Dev/preview: process-stable
  // secret on globalThis so HMR doesn't invalidate PGLite-backed sessions
  // (see `previewAuthSecret`). G7: in production with no secret configured
  // this THROWS at auth setup instead of minting a per-process secret.
  secret: resolveAuthSecret(),
  database,

  // CSRF / origin check for credentialed auth POSTs (email sign-in, …).
  // See `trustedOrigins` construction above — must cover live preview hosts AND
  // local loopback variants, or clients get "Invalid origin".
  trustedOrigins,

  account: {
    encryptOAuthTokens: true,
    accountLinking: {
      enabled: true,
      // The gate provider is deliberately NOT a trusted provider: a gate
      // identity must never implicitly link to an existing local user by
      // email — a gate token asserting a victim's email would otherwise
      // take over that account. Gate sessions resolve by their gate
      // accountId (see gate-session.server.ts), never by email matching,
      // and no other providers exist (the broker was removed 2026-11-28).
      trustedProviders: [],
      // Refuse implicit linking when the local account's email is not
      // verified. Better Auth's default is already true; pinned
      // explicitly so a future default change cannot reopen the link.
      requireLocalEmailVerified: true,
      // Refuse implicit account linking entirely (Wave 1 follow-up):
      // even with requireLocalEmailVerified, Better Auth still links
      // when the token email AND the local email are both verified, so
      // a gate token asserting a victim's email could take over that
      // account in preview. Gate sessions resolve by gate accountId
      // (see gate-session.server.ts), never by email matching, so
      // nothing legitimate needs implicit linking.
      disableImplicitLinking: true,
    },
  },

  // Session cache: DISABLED (Wave 1). The short-lived signed
  // `session_data` cookie cache (5-min TTL) kept serving a revoked
  // session from the cookie without a DB read, so a revocation (or an
  // identity swap) stayed valid for up to 5 minutes. With the cache off,
  // every `/get-session` reads the session row, so a deleted session
  // stops working on the next request. Cost: one DB read per session
  // resolution (Supabase Postgres, pooled endpoint). The bearer plugin is unaffected:
  // it converts the Authorization header into a session cookie before
  // resolution and never reads the cache.
  //
  // S-11 (2026-11-28): session lifetime is pinned explicitly instead of
  // relying on Better Auth defaults — 7-day sessions (`expiresIn`), with the
  // sliding expiry refreshed at most once a day (`updateAge`). A stolen
  // session token is therefore usable for at most 7 days of inactivity, and
  // active use extends it by at most a day per refresh. Changing these values
  // changes the live session behaviour — update docs/GROK_REMOVAL.md too.
  session: {
    expiresIn: 60 * 60 * 24 * 7, // 7 days, in seconds
    updateAge: 60 * 60 * 24, // 1 day, in seconds
    cookieCache: { enabled: false },
  },

  // Local email/password sign-in ONLY — native sign-up is disabled
  // (Wave 1). Accounts are created exclusively by the registration flow
  // (`register.server.ts` + admin review), never by a public
  // POST /api/auth/sign-up/email: with `disableSignUp: true` Better Auth
  // 1.7.7 rejects that endpoint (`EMAIL_PASSWORD_SIGN_UP_DISABLED`) and
  // the auth mount (`src/routes/api/auth/$.ts`) 404s it before delegating.
  // `authClient.signUp.email` has no legitimate caller in this app.
  //
  // `requireEmailVerification: true` (registration-workflow redesign,
  // 2026-11-29; restored activation flow, owner brief 2026-11-30 §3):
  // Better Auth denies sign-in for any user whose `"emailVerified"`
  // is false — pending review, rejected, or approved-but-not-yet-
  // activated — and no session is created. Only an account activated
  // by the post-approval link + OTP (which sets `"emailVerified"` and
  // flips the profile to `active`) can sign in. The bootstrap admin
  // has `emailVerified = true` (`scripts/bootstrap-admin.mjs`), so the
  // admin is unaffected.
  ...(emailAndPasswordEnabled
    ? {
        emailAndPassword: {
          enabled: true,
          disableSignUp: true,
          requireEmailVerification: true,
        },
      }
    : {}),

  // Direct-API admin sign-in protection (G4 fix, 2026-12-02 — see
  // `./admin-sign-in.server.ts` for the full argument): the
  // `session.create.before` hook refuses a session for an admin on the
  // SHARED sign-in endpoint (`/sign-in/email`) BEFORE any session row,
  // cookie or token exists. It runs after password verification (the
  // sign-in route verifies the credential first), so a wrong password
  // never reaches it and learns nothing about admin status. A
  // role-lookup error fails closed (no session). The dedicated admin
  // endpoint (`/admin/sign-in`, `adminSignInPlugin` below) is exempt
  // by path, so admins can still sign in — only there.
  databaseHooks: createAdminSessionBlockHook(),

  // `__Host-` prefixed cookies: the browser REFUSES any same-named cookie that
  // carries a `Domain` attribute, so a sibling `*.grok.me` app cannot "toss" a
  // `Domain=.grok.me` session cookie onto this app. `__Host-` requires Secure +
  // Path=/ + no Domain; Better Auth otherwise uses `__Secure-` (which permits
  // Domain), so we drop its auto prefix (`useSecureCookies: false`) and set
  // Secure + the names ourselves. (Browsers allow Secure cookies on
  // `http://localhost`, so local dev still works.)
  advanced: {
    useSecureCookies: false,
    defaultCookieAttributes: { secure: true, httpOnly: true, sameSite: "lax", path: "/" },
    cookies: {
      session_token: { name: SESSION_TOKEN_COOKIE },
      session_data: { name: "__Host-grok-auth.session_data" },
      account_data: { name: "__Host-grok-auth.account_data" },
      dont_remember: { name: "__Host-grok-auth.dont_remember" },
    },
  },

  plugins: [
    gateIdentitySessions(),

    // Dedicated admin sign-in (`POST /api/auth/admin/sign-in`): the
    // ONLY server-side entry point that mints a session for an admin.
    // The shared endpoint refuses admins (databaseHooks above), so
    // without this plugin admins could not sign in at all. Verifies
    // the credential first, then the admin role — see
    // `./admin-sign-in.server.ts`.
    adminSignInPlugin(),

    // Accept `Authorization: Bearer <session-token>` as an alternative to the
    // cookie. Needed for the LIVE PREVIEW: the app runs in an embedded iframe
    // where cookies are partitioned, so server functions authenticate with a
    // bearer token instead (see `client.ts` / `verify.server.ts`). The hook
    // only fires when an Authorization header is present, so the cookie path
    // (deployed apps) is unaffected. Kept after the Grok OAuth removal: it
    // carries the app's own session tokens, not broker credentials, and the
    // preview's email/password flow still depends on it.
    bearer(),

    // Bridges Better Auth's Set-Cookie into TanStack Start responses. MUST be
    // last so it runs after every other plugin's hooks.
    tanstackStartCookies(),
  ],
});

export function readSessionToken(): string | null {
  return getCookie(SESSION_TOKEN_COOKIE) ?? null;
}
