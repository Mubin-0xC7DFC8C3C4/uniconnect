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

test("getSessionGateImpl classifies a presented credential: expired row -> notice, gone row -> landing", () => {
  const src = read("session.server.ts");
  // Classification runs BEFORE session resolution, so resolving an
  // expired session cannot clean its row up and erase the evidence
  // that distinguishes expiry from deletion (2026-12-13).
  const classifyAt = src.indexOf("classifyPresentedSession(bearerToken");
  const resolveAt = src.indexOf("await getSessionUser(bearerToken)");
  assert.ok(
    classifyAt !== -1 && resolveAt !== -1 && classifyAt < resolveAt,
    "the presented credential must be classified before getSessionUser",
  );
  assert.ok(
    src.includes('sessionExpired:') && src.includes('presentedState === "expired"'),
    "sessionExpired only for a surviving-but-expired session row",
  );
  assert.ok(
    src.includes('sessionGone: presentedState === "gone"'),
    "a gone session row (deleted/revoked account) must set sessionGone",
  );
  // Both flags only on the signed-out branch — a live session is
  // neither expired nor gone.
  const signedOutAt = src.indexOf("if (!user) {");
  const goneAt = src.indexOf("sessionGone: presentedState");
  assert.ok(
    signedOutAt !== -1 && goneAt !== -1 && goneAt > signedOutAt,
    "sessionGone must be set inside the !user branch",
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
    src.includes('if (value !== "") return value;'),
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

test("no account-deleted notice anywhere: plain /login after self-deletion (owner directive 2026-12-12)", () => {
  const helpers = read("session-expired.ts");
  assert.ok(!helpers.includes("ACCOUNT_DELETED"), "deleted-notice helpers must be gone");
  assert.ok(!helpers.includes("hasAccountDeletedNotice"), "deleted-notice check must be gone");
  assert.ok(!helpers.includes("deleted=1"), "no ?deleted=1 flag may be minted");
  assert.ok(
    !helpers.includes("Your account has been deleted"),
    "no account-deleted message may exist",
  );

  const login = readFileSync(join(dir, "../../pages/login-page.tsx"), "utf8");
  assert.ok(!login.includes("ACCOUNT_DELETED"), "login page must not show a deleted notice");
  assert.ok(!login.includes("hasAccountDeletedNotice"), "login page must not read ?deleted=1");
  // A failed sign-in stays generic — never reveals account state.
  assert.ok(
    login.includes("Incorrect email or password. Please check your credentials and try again."),
    "generic incorrect-credentials message stays",
  );

  const dashboard = readFileSync(join(dir, "../../pages/dashboard-page.tsx"), "utf8");
  assert.ok(!dashboard.includes("ACCOUNT_DELETED"), "deletion must not redirect with a notice flag");
  assert.ok(
    dashboard.includes('await signOut("/login")'),
    "after self-deletion the student lands on the plain /login",
  );
  assert.ok(
    !dashboard.includes("Your account has been deleted"),
    "no deletion flash/toast message",
  );
});
