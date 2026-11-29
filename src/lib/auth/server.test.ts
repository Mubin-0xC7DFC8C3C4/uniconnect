/**
 * G6 + G7 regression tests for `src/lib/auth/server.ts` (2026-11-28,
 * G6 reworked 2026-11-29 for Option 3).
 *
 * G6 — the Better Auth `pg` pool must validate the DATABASE_URL
 * (scheme + host + database, via `validatePostgresConnectionString`
 * in `src/lib/db.ts`) before the pool is built. Both Supabase
 * endpoints are accepted by validation — Session Pooler and direct —
 * because Render runs long-lived Node with a bounded pool, not
 * per-request Workers isolates. The DEPLOY value is the Session
 * Pooler (port 5432); Direct is forbidden for this service
 * (IPv6-only on Free vs IPv4-only Render). A malformed URL fails
 * closed.
 * G7 — a production build with no `BETTER_AUTH_SECRET` must fail closed
 * at auth setup instead of minting a random per-process signing secret.
 *
 * NOTE ON METHOD: `server.ts` cannot be imported under plain
 * `node --test` — its import graph uses extensionless relative imports
 * (`../db`, `./pglite-dialect`, `./email-password`, …) which Vite
 * resolves but Node's ESM loader does not. That is pre-existing, not
 * introduced by G6/G7. So the helpers are pinned here by wiring
 * (source-text) tests — the same technique as `grok-removal.test.ts` —
 * while the BEHAVIOUR of the two shared functions they call is tested
 * for real by importing them directly (`validatePostgresConnectionString`
 * from `../db.ts`, `isProductionEnvironment` from `./health.server.ts` —
 * both importable under plain node). Full module-level proof (import
 * `server.ts` under a production env and watch it throw) needs the Vite
 * dev server or a staging deploy, not plain `node --test`; see the report.
 *
 * All URLs below are synthetic — nothing here ever connects.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { validatePostgresConnectionString } from "../db.ts";
import { isProductionEnvironment } from "../health.server.ts";

const authDir = dirname(fileURLToPath(import.meta.url));
const src = readFileSync(join(authDir, "server.ts"), "utf8");
const readLib = (rel: string): string =>
  readFileSync(join(authDir, "..", rel), "utf8");

const SESSION_POOLER =
  "postgres://postgres.abcdefghijklm:pass@aws-0-ap-southeast-1.pooler.supabase.com:5432/postgres";
const DIRECT =
  "postgres://user:pass@db.abcdefghijklm.supabase.co:5432/postgres";
const MALFORMED = "https://user:pass@example.com/db";
const LOOPBACK = "postgres://user:pass@localhost:5432/uniconnect";
const LOOPBACK_IP = "postgres://user:pass@127.0.0.1:5432/uniconnect";

// ── G6: connection-string validation on the Better Auth pool ──────────────

test("G6 wiring: the auth pool is built by resolveAuthDatabase, which validates the URL", () => {
  assert.ok(
    src.includes("export function resolveAuthDatabase("),
    "resolveAuthDatabase must be exported (testable without importing the module)",
  );
  assert.ok(
    src.includes("...pgConnectionOptions(databaseUrl),"),
    "resolveAuthDatabase must build the pool from pgConnectionOptions (which validates the URL)",
  );
  assert.ok(
    src.includes("const database = resolveAuthDatabase(databaseUrl);"),
    "the Better Auth database must come from resolveAuthDatabase",
  );
  // Exactly one `pg` Pool construction in the file, and it lives inside
  // resolveAuthDatabase — no second, unasserted pool can sneak in.
  const poolSites = src.match(/new Pool\(/g) ?? [];
  assert.equal(poolSites.length, 1, `expected exactly one new Pool(, found ${poolSites.length}`);
  const fnBody = src.slice(
    src.indexOf("export function resolveAuthDatabase("),
    src.indexOf("const database = resolveAuthDatabase("),
  );
  assert.ok(fnBody.includes("new Pool({"));
  assert.ok(
    fnBody.includes("...pgConnectionOptions(databaseUrl),"),
    "the pool must be built from pgConnectionOptions (sslmode stripped, TLS set explicitly)",
  );
  // Pool limits (2026-11-28 final verification): the per-instance pool must
  // be bounded, not node-postgres defaults (max 10, no timeouts).
  for (const limit of [
    "max: 2,",
    "connectionTimeoutMillis: 5_000,",
    "idleTimeoutMillis: 10_000,",
    "statement_timeout: 5000,",
  ]) {
    assert.ok(fnBody.includes(limit), `resolveAuthDatabase pool must set ${limit}`);
  }
  // pgConnectionOptions validates the URL while building the Pool
  // arguments, so a malformed URL throws before any connection is
  // opened (the Pool constructor itself never connects).
  assert.ok(
    fnBody.indexOf("...pgConnectionOptions(databaseUrl),") <
      fnBody.indexOf("statement_timeout: 5000,"),
    "pgConnectionOptions must be spread into the Pool arguments",
  );
  assert.ok(
    src.includes("pgConnectionOptions"),
    "resolveAuthDatabase must build its connection through pgConnectionOptions (TLS for non-loopback hosts)",
  );
});

test("G6 behaviour (shared validation): session-pooler and direct Supabase URLs pass validation (direct accepted by validation only — not the deploy value), malformed fails closed", () => {
  assert.equal(validatePostgresConnectionString(SESSION_POOLER).pooled, true);
  assert.equal(validatePostgresConnectionString(DIRECT).pooled, false);
  assert.equal(validatePostgresConnectionString(LOOPBACK).local, true);
  assert.equal(validatePostgresConnectionString(LOOPBACK_IP).local, true);
  assert.throws(
    () => validatePostgresConnectionString(MALFORMED),
    /postgres:\/\//,
  );
});

test("G6 behaviour: the fail-closed error never leaks credentials", () => {
  try {
    validatePostgresConnectionString(MALFORMED);
    assert.fail("expected validatePostgresConnectionString to throw");
  } catch (err) {
    assert.ok(err instanceof Error);
    assert.ok(!err.message.includes("pass"), "error must not contain the password");
    assert.ok(!err.message.includes("user:pass"), "error must not contain userinfo");
  }
});

// ── G7: Better Auth secret fails closed in production ───────────────────────

test("G7 wiring: secret comes from resolveAuthSecret, which throws in production without one", () => {
  assert.ok(
    src.includes("export function resolveAuthSecret("),
    "resolveAuthSecret must be exported (testable without importing the module)",
  );
  assert.ok(
    src.includes("secret: resolveAuthSecret(),"),
    "betterAuth must be configured with resolveAuthSecret(), not a silent fallback",
  );
  // G7 must use the ONE shared predicate — never a second, divergent
  // NODE_ENV check of its own (G5: docs/ENVIRONMENT_DETECTION.md).
  assert.ok(
    src.includes("isProductionEnvironment"),
    "resolveAuthSecret must call the shared isProductionEnvironment predicate",
  );
  assert.ok(
    src.includes('from "../health.server.ts"'),
    "the shared predicate must be imported from ../health.server.ts",
  );
  assert.ok(
    src.includes("if (isProductionEnvironment(envMap, opts))"),
    "the production branch must be the shared predicate on the env map",
  );
  assert.ok(
    src.includes("BETTER_AUTH_SECRET is not set in production"),
    "the production branch must throw a fail-closed error naming the missing secret",
  );
  assert.ok(
    !src.includes('NODE_ENV === "production"'),
    "server.ts must not contain its own NODE_ENV production check — the shared predicate owns that",
  );
  // The old silent fallback must be gone: no `?? previewAuthSecret()`
  // anywhere in the secret wiring.
  assert.ok(
    !src.includes("?? previewAuthSecret()"),
    "the silent per-process fallback must not remain in the secret wiring",
  );
  // The dev fallback survives only as the non-production branch of
  // resolveAuthSecret (exactly one `return previewAuthSecret();`).
  const devFallbacks = src.match(/return previewAuthSecret\(\);/g) ?? [];
  assert.equal(devFallbacks.length, 1, `expected one dev-fallback return, found ${devFallbacks.length}`);
});

test("G7 behaviour (shared predicate): production detection, including the unset-NODE_ENV backstop", () => {
  // Explicit NODE_ENV=production → production, whatever the build.
  assert.equal(isProductionEnvironment({ NODE_ENV: "production" }), true);
  assert.equal(
    isProductionEnvironment({ NODE_ENV: "production" }, { prodBuild: false }),
    true,
  );
  // Explicit non-production NODE_ENV is honoured even in a prod build.
  assert.equal(
    isProductionEnvironment({ NODE_ENV: "development" }, { prodBuild: true }),
    false,
  );
  // Unset NODE_ENV in a production build → production (the G5 backstop:
  // a dropped deploy var can never re-open a dev-only path).
  assert.equal(isProductionEnvironment({}, { prodBuild: true }), true);
  // Unset NODE_ENV outside a production build (vite dev / node --test) → not production.
  assert.equal(isProductionEnvironment({}, { prodBuild: false }), false);
  assert.equal(isProductionEnvironment({}), false);
});

test("G7 wiring: storage / email / health use the same shared predicate", () => {
  // One definition across the codebase: every production refusal calls
  // isProductionEnvironment from ./health.server.ts — none reads NODE_ENV
  // directly for the decision.
  for (const rel of ["storage.server.ts", "email.server.ts", "health.server.ts"]) {
    assert.ok(
      readLib(rel).includes("isProductionEnvironment"),
      `${rel} must use the shared isProductionEnvironment predicate`,
    );
  }
  assert.ok(src.includes("isProductionEnvironment"));
});

// ── Wave 1 remediation ────────────────────────────────────────────────────
// Source pins (server.ts cannot be imported under plain node --test — see
// the note at the top of this file). Each pin names the Better Auth 1.7.7
// option it guards, verified against node_modules/better-auth.

test("Wave 1 fix 1: native email/password sign-up is disabled", () => {
  assert.ok(
    src.includes("disableSignUp: true"),
    "emailAndPassword must set disableSignUp: true (Better Auth 1.7.7 " +
      "rejects POST /api/auth/sign-up/email with EMAIL_PASSWORD_SIGN_UP_DISABLED)",
  );
  assert.ok(
    src.includes("requireEmailVerification: true"),
    "emailAndPassword must set requireEmailVerification: true (the " +
      "registration redesign: Better Auth denies sign-in for any user " +
      "whose emailVerified is false — pending, rejected, or " +
      "approved-but-unverified)",
  );
  assert.ok(
    !src.includes("emailAndPassword: { enabled: true }"),
    "the old sign-up-enabled config must not remain",
  );
});

test("Wave 1 fix 2: gate provider is untrusted and local email must be verified", () => {
  assert.ok(
    src.includes("trustedProviders: []"),
    "the gate provider must not be a trusted provider (no implicit " +
      "linking to a local user by email)",
  );
  assert.ok(
    !src.includes("GATE_PROVIDER_ID"),
    "server.ts must not reference GATE_PROVIDER_ID at all",
  );
  assert.ok(
    src.includes("requireLocalEmailVerified: true"),
    "account linking must require the local email to be verified",
  );
  assert.ok(
    !src.includes("requireLocalEmailVerified: false"),
    "the old requireLocalEmailVerified: false must not remain",
  );
});

test("Wave 1 fix 3: session cookie cache is disabled (revocations apply immediately)", () => {
  assert.ok(
    src.includes("cookieCache: { enabled: false }"),
    "session.cookieCache must be disabled — a revoked session must not " +
      "stay valid for the cache TTL via the signed session_data cookie",
  );
  assert.ok(
    !src.includes("cookieCache: { enabled: true"),
    "the old cookieCache: { enabled: true, maxAge: 300 } must not remain",
  );
});

test("Wave 1 fix 4: loopback origins are trusted only without an explicit BETTER_AUTH_URL", () => {
  assert.ok(
    src.includes("? [explicitBaseURL, RENDER_ORIGIN]"),
    "with BETTER_AUTH_URL set, trustedOrigins must be that URL plus the app's own Render origin",
  );
  assert.ok(
    src.includes('const RENDER_ORIGIN = "https://uniconnect-ur0m.onrender.com"'),
    "the Render origin must be the service's own deployment URL",
  );
  assert.ok(
    !src.includes("[explicitBaseURL, ...LOCAL_DEV_ORIGINS]"),
    "loopback origins must not be trusted alongside a deployed URL",
  );
  // The unset branch still needs loopback (local dev + preview).
  assert.ok(
    src.includes("...LOCAL_DEV_ORIGINS,"),
    "without BETTER_AUTH_URL, loopback origins must still be trusted",
  );
});

test("Wave 1 fix 5: HttpOnly is set explicitly on auth cookies", () => {
  assert.ok(
    src.includes('defaultCookieAttributes: { secure: true, httpOnly: true, sameSite: "lax", path: "/" }'),
    "defaultCookieAttributes must set httpOnly: true explicitly",
  );
});

test("Wave 1 follow-up: implicit account linking is disabled entirely", () => {
  assert.ok(
    src.includes("disableImplicitLinking: true"),
    "accountLinking must set disableImplicitLinking: true so a gate token " +
      "asserting a victim's email cannot link to that account even when " +
      "both emails are verified (Better Auth 1.7.7 link-account.mjs:139)",
  );
});
