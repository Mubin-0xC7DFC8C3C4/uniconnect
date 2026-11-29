/**
 * Grok OAuth removal regression tests (2026-11-28, docs/GROK_REMOVAL.md).
 *
 * Guards the removal: the shared live-preview client (and its secret) must
 * never come back into source, the broker federation must stay out of the
 * production auth config, and the S-11 session pinning must stay in place.
 *
 * NOTE: this file itself contains the forbidden *names* (e.g. the secret's
 * export name) as search strings — that is the point of the test. It never
 * contains, and must never contain, any credential *value*.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const authDir = join(dirname(fileURLToPath(import.meta.url)));
const read = (name: string): string =>
  readFileSync(join(authDir, name), "utf8");

test("preview.ts and providers.ts are gone (no baked-in broker client)", () => {
  assert.equal(existsSync(join(authDir, "preview.ts")), false);
  assert.equal(existsSync(join(authDir, "providers.ts")), false);
  // No other file in src/lib/auth may reintroduce the deleted modules.
  for (const file of readdirSync(authDir)) {
    if (!/\.(ts|tsx)$/.test(file)) continue;
    if (file === "grok-removal.test.ts") continue;
    const src = read(file);
    assert.doesNotMatch(src, /from\s+["']\.\/preview["']/);
    assert.doesNotMatch(src, /from\s+["']\.\/providers["']/);
  }
});

test("server.ts has no broker federation and no preview-client fallback", () => {
  const src = read("server.ts");
  for (const forbidden of [
    "genericOAuth",
    "PREVIEW_CLIENT_SECRET",
    "PREVIEW_CLIENT_ID",
    "GROK_PROVIDERS",
    "auth.grok.me",
    "grok-google",
    "grok-x",
    "grokClientSecret",
    "grokClientId",
    "grokIssuer",
  ]) {
    assert.ok(!src.includes(forbidden), `server.ts must not contain ${forbidden}`);
  }
  // GROK_AUTH_* may only appear in the ignore-with-warning guard (exactly the
  // three env names in the guard's list — nowhere else, and never as a value).
  const grokEnvMentions = src.match(/GROK_AUTH_[A-Z_]+/g) ?? [];
  assert.equal(
    grokEnvMentions.length,
    3,
    `GROK_AUTH_* must appear only in the warning guard, found: ${grokEnvMentions.join(", ")}`,
  );
  assert.ok(
    src.includes("Grok OAuth was removed"),
    "warning guard should say Grok OAuth was removed",
  );
  // No OAuth callback paths remain.
  assert.doesNotMatch(src, /oauth2\/callback/);
});

test("server.ts pins the session lifetime (S-11)", () => {
  const src = read("server.ts");
  assert.ok(
    src.includes("expiresIn: 60 * 60 * 24 * 7"),
    "session expiresIn must be pinned to 7 days",
  );
  assert.ok(
    src.includes("updateAge: 60 * 60 * 24"),
    "session updateAge must be pinned to 1 day",
  );
  assert.ok(src.includes("cookieCache"), "session cookieCache must be kept");
});

test("client.ts has no broker sign-in or popup flow", () => {
  const src = read("client.ts");
  for (const forbidden of [
    "genericOAuth",
    "GROK_PROVIDERS",
    "oauth2",
    "/auth/popup",
    "openSignInPopup",
    "waitForPopupToken",
    "grok-auth-popup",
  ]) {
    assert.ok(!src.includes(forbidden), `client.ts must not contain ${forbidden}`);
  }
  // Email/password path and sign-out stay.
  assert.ok(src.includes("createAuthClient"), "authClient must remain");
  assert.ok(src.includes("export async function signOut"), "signOut must remain");
  assert.ok(src.includes("getBearerToken"), "preview bearer transport must remain");
});

test("gates.tsx has no federated sign-in buttons", () => {
  const src = read("gates.tsx");
  for (const forbidden of [
    "GROK_PROVIDERS",
    "Continue with",
    "SignInButtons",
    "signIn(p.providerId",
  ]) {
    assert.ok(!src.includes(forbidden), `gates.tsx must not contain ${forbidden}`);
  }
  assert.ok(!src.includes("export function SignInButtons"));
  assert.ok(src.includes("RedirectToSignIn"), "SignInGate must fall back to /login");
});

test("popup.server.ts refuses every request (410, no OAuth init)", () => {
  const src = read("popup.server.ts");
  assert.ok(src.includes("410"), "popup handler must answer 410 Gone");
  assert.doesNotMatch(src, /signInWithOAuth2/);
  assert.doesNotMatch(src, /PREVIEW_CLIENT/);
  assert.doesNotMatch(src, /auth\.grok\.me/);
});
