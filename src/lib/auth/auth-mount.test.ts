/**
 * Auth mount regression tests (Wave 1, fixes 1 + 6).
 *
 * `src/routes/api/auth/$.ts` cannot be imported under plain `node --test`
 * — it top-level-imports `@tanstack/react-router`. So the mount's
 * security wiring is pinned here by source-text tests (the same technique
 * as `grok-removal.test.ts` / `server.test.ts`), while the path
 * predicates it calls are unit-tested for real in
 * `src/lib/rate-limit.test.ts` (they live in `rate-limit.server.ts`
 * precisely so they are importable).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const mountSrc = readFileSync(
  join(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "..",
    "routes",
    "api",
    "auth",
    "$.ts",
  ),
  "utf8",
);

test("fix 1: any /sign-up/* request gets a 404 BEFORE Better Auth sees it", () => {
  // The guard must exist, return 404, and run before the handler
  // delegation — a sign-up that reaches auth.handler can create a user.
  assert.ok(
    mountSrc.includes("isSignUpPath(url.pathname)"),
    "the mount must classify sign-up paths with isSignUpPath",
  );
  assert.ok(
    mountSrc.includes("status: 404"),
    "the sign-up rejection must be a 404",
  );
  const guardAt = mountSrc.indexOf("isSignUpPath(url.pathname)");
  const delegateAt = mountSrc.indexOf("auth.handler(request)");
  assert.ok(guardAt >= 0 && delegateAt >= 0, "both sites must exist");
  assert.ok(
    guardAt < delegateAt,
    "the sign-up 404 must come before the auth.handler delegation",
  );
  // And before the rate-limit pre-checks too: a sign-up must not even
  // spend a limiter hit.
  const rateLimitAt = mountSrc.indexOf("checkLoginRateLimit(");
  assert.ok(
    guardAt < rateLimitAt,
    "the sign-up 404 must come before the login rate-limit pre-check",
  );
});

test("fix 6: change-password / update-user are IP-metered before delegating", () => {
  assert.ok(
    mountSrc.includes("isSensitiveAuthWritePath(url.pathname)"),
    "the mount must classify change-password / update-user paths",
  );
  assert.ok(
    mountSrc.includes("checkRateLimit(`auth-sensitive:ip:${ip ?? \"unknown\"}`, LOGIN_IP_LIMIT)"),
    "the sensitive-path pre-check must use the IP bucket (LOGIN_IP_LIMIT)",
  );
  const meterAt = mountSrc.indexOf("isSensitiveAuthWritePath(url.pathname)");
  const delegateAt = mountSrc.indexOf("auth.handler(request)");
  assert.ok(
    meterAt < delegateAt,
    "the sensitive-path meter must run before the auth.handler delegation",
  );
  // The sign-in pre-check must be untouched by the new branch.
  assert.ok(
    mountSrc.includes("checkLoginRateLimit(ip, email ?? \"\")"),
    "the sign-in email pre-check must remain",
  );
});

test("G4 (2026-12-02): the admin sign-in endpoint is login-rate-limited like the shared sign-in", () => {
  assert.ok(
    mountSrc.includes("isAdminSignInPath(url.pathname)"),
    "the mount must classify the admin sign-in path with isAdminSignInPath",
  );
  const adminAt = mountSrc.indexOf("isAdminSignInPath(url.pathname)");
  const delegateAt = mountSrc.indexOf("auth.handler(request)");
  assert.ok(adminAt >= 0 && delegateAt >= 0, "both sites must exist");
  assert.ok(
    adminAt < delegateAt,
    "the admin-endpoint limiter must run before the auth.handler delegation",
  );
});

test("G4 (2026-12-02): a hook-blocked admin sign-in is translated to the clear 403 after the handler", () => {
  // The translation must happen AFTER auth.handler returns (the hook's
  // FAILED_TO_CREATE_SESSION is what it translates), and only after
  // re-confirming the admin role by email — a wrong password never
  // reaches the hook, so the lookup cannot leak admin status.
  assert.ok(
    mountSrc.includes('"FAILED_TO_CREATE_SESSION"'),
    "the mount must detect the hook's FAILED_TO_CREATE_SESSION refusal",
  );
  assert.ok(
    mountSrc.includes("isAdminByEmail(signInEmail)"),
    "the mount must re-confirm the admin role by email before translating",
  );
  assert.ok(
    mountSrc.includes("translateBlockedSignInResponse("),
    "the mount must use the pure translation decision",
  );
  const delegateAt = mountSrc.indexOf("auth.handler(request)");
  const translateAt = mountSrc.indexOf("translateBlockedSignInResponse(");
  assert.ok(
    delegateAt < translateAt,
    "the translation must run after the auth.handler delegation",
  );
  // A role-lookup error must keep the original 401, never invent a 403.
  const translateBlock = mountSrc.slice(translateAt);
  assert.ok(
    translateBlock.includes("return response;"),
    "a failed role lookup must pass the original response through",
  );
});
