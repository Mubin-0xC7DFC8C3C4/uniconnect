/**
 * Source pins for the session-expired notice scope (owner directive
 * 2026-12-12): the `?session=expired` notice appears ONLY when the
 * visitor's session genuinely expired; a deliberate logout shows
 * nothing, and a signed-out visitor who never had a session goes to
 * the plain login page.
 *
 * The server wiring (`session.server.ts`, `verify.server.ts`) cannot be
 * imported under plain `node --test` (TanStack Start server imports),
 * so the wiring is pinned here by source text — the same technique as
 * `session-functions.test.ts`. The redirect mapping itself IS pure and
 * is covered by behaviour tests in `gate-redirects.test.ts` and
 * `session-expired.test.ts`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = dirname(fileURLToPath(import.meta.url));
const read = (name: string) => readFileSync(join(dir, name), "utf8");

test("getSessionGateImpl reports sessionExpired only when a credential was presented but no longer resolves", () => {
  const src = read("session.server.ts");
  assert.ok(
    src.includes("sessionExpired: presentedSessionCredential(bearerToken)"),
    "the signed-out gate must carry sessionExpired from presentedSessionCredential",
  );
  // It must only appear on the signed-out branch (no user), never on
  // a signed-in gate — a live session is not "expired".
  const signedOutAt = src.indexOf("if (!user) {");
  const expiredAt = src.indexOf("sessionExpired: presentedSessionCredential");
  assert.ok(
    signedOutAt !== -1 && expiredAt !== -1 && expiredAt > signedOutAt,
    "sessionExpired must be set inside the !user branch",
  );
});

test("presentedSessionCredential checks the session-token cookie and the bearer token", () => {
  const src = read("verify.server.ts");
  assert.ok(
    src.includes("export function presentedSessionCredential"),
    "the helper must be exported",
  );
  assert.ok(
    src.includes("SESSION_TOKEN_COOKIE"),
    "the helper must check the session-token cookie by name",
  );
  assert.ok(
    src.includes('bearerToken && bearerToken.trim() !== ""'),
    "a forwarded bearer token counts as a presented credential",
  );
  // An empty cookie value (e.g. after a clear) must NOT count.
  assert.ok(
    src.includes('if (value !== "") return true;'),
    "only a non-empty session cookie counts as presented",
  );
});

test("a deliberate logout never redirects to a ?session=expired URL", () => {
  // Every deliberate sign-out in the app must land on a plain page.
  // (The login pages still SHOW the notice when ?session=expired is
  // present — that flag is now only ever set for a genuine expiry.)
  const sites: Array<[string, string]> = [
    ["../../components/admin/admin-header.tsx", "admin header Log out"],
    ["../../pages/admin-login-page.tsx", "admin login Sign out button"],
    ["../../pages/faculty/faculty-settings-page.tsx", "faculty settings sign out"],
    ["../../components/shell/app-shell.tsx", "student shell Sign out"],
  ];
  for (const [file, label] of sites) {
    const src = readFileSync(join(dir, file), "utf8");
    assert.ok(
      !src.includes("signOut(SESSION_EXPIRED"),
      `${label} must not sign out to a ?session=expired URL`,
    );
    assert.ok(
      !src.includes("serverSignOut(SESSION_EXPIRED"),
      `${label} must not sign out to a ?session=expired URL`,
    );
  }
});

test("the session-expired message says only that the session expired", () => {
  const src = read("session-expired.ts");
  assert.ok(
    src.includes('"Your session has expired. Please log in again."'),
    "the notice must not mention being logged out — logout never shows it",
  );
  assert.ok(
    !src.includes("or you have been logged out"),
    "the old combined wording must be gone",
  );
});
