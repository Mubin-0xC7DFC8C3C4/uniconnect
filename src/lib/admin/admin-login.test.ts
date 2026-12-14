import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Admin login + backend authorization pins (Req 3, scenarios 1–4, 8).
 *
 * Why source pins: the admin server functions (`review.server.ts`,
 * `suspend.server.ts`) cannot be imported under plain `node --test`
 * (no `@/` alias support), so — following the precedent in
 * `review.server.test.ts` — these tests pin the behaviour by reading
 * the source. The live behaviour is proven end-to-end separately in
 * `scripts/e2e-proxy-built.mjs` (scenarios B-09–B-13) and
 * `scripts/e2e-proxy.mjs` (scenarios 4 + 8), which exercise the real
 * handlers through the proxy with a real browser and a real database.
 */
const ROOT = join(import.meta.dirname, "..", "..", "..");

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), "utf8");
}

/** Body of an exported function, from its `export ... function NAME` line to the next top-level export. */
function functionBody(src: string, name: string): string {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `function ${name} not found`);
  const rest = src.slice(start);
  const next = rest.indexOf("\nexport ", 1);
  return next === -1 ? rest : rest.slice(0, next);
}

describe("admin route guard — /admin redirects to the dedicated admin login", () => {
  it("signed-out visitors go to /admin/login (never the student /login)", () => {
    const route = read("src/routes/admin/index.tsx");
    assert.ok(
      route.includes('throw redirect({ to: "/admin/login" })'),
      "the /admin beforeLoad must redirect the login decision to /admin/login",
    );
    assert.ok(
      !route.includes('throw redirect({ to: "/login" })'),
      "the /admin guard must NOT redirect to the student /login page",
    );
  });

  it("signed-in non-admins go to /admin/login (never /dashboard or the student /login)", () => {
    const route = read("src/routes/admin/index.tsx");
    // The guard maps the gate decision through the shared redirect
    // helper — a signed-in non-admin lands on the admin sign-in page,
    // where the page detects the live session and explains the account
    // has no admin access (owner report 2026-12-11). Part 1
    // (2026-12-12): the helper also takes the genuine-expiry flag, so
    // a signed-out visitor with a genuinely expired session is told
    // so, while a deliberate logout shows no notice. 2026-12-13: the
    // flag became the gate's notice flags (expiry vs gone/deleted —
    // a gone session lands on / plain, never here with a notice).
    assert.ok(route.includes('adminAreaRedirect(classifyGate(gate, "admin"), gate)'));
    assert.ok(
      !route.includes('throw redirect({ to: "/dashboard" })'),
      "the /admin guard must NOT bounce a signed-in user to /dashboard (which re-gated them to /login)",
    );
    assert.ok(
      !route.includes('throw redirect({ to: "/login" })'),
      "the /admin guard must NOT redirect to the student /login page",
    );
  });

  it("the gate's admin decision is 'login' for signed-out and 'admin-login' for non-admin", () => {
    const gate = read("src/lib/auth/session-gate.ts");
    const body = functionBody(gate, "classifyGate");
    assert.match(body, /area === "admin"/);
    assert.ok(body.includes('"login"'), "admin area must yield a login decision");
    assert.ok(body.includes('"admin-login"'), "admin area must yield an admin-login decision for non-admins");
    // Dev mode alone NEVER opens admin — it needs the explicit opt-in.
    assert.ok(body.includes("devAdminAllowed"), "dev-mode admin access must require the VITE_DEV_ADMIN opt-in");
  });
});

describe("admin login page — dedicated /admin/login", () => {
  it("the /admin/login route exists and renders the admin login page", () => {
    const route = read("src/routes/admin/login.tsx");
    assert.ok(route.includes('createFileRoute("/admin/login")'));
    assert.ok(route.includes("AdminLoginPage"));
    assert.ok(route.includes("@/pages/admin-login-page"));
  });

  it("after sign-in, the page verifies the ADMIN role server-side before navigating to /admin", () => {
    const page = read("src/pages/admin-login-page.tsx");
    assert.ok(page.includes("getSessionGate()"), "must re-check the gate after sign-in");
    assert.ok(page.includes("gate.isAdmin"), "must read the server-side isAdmin flag");
    assert.ok(page.includes('navigate({ to: "/admin"'), "admins navigate to /admin");
    assert.ok(
      page.includes("authClient.signOut()"),
      "a signed-in non-admin must be signed out again (session revoked)",
    );
    assert.match(page, /does not have admin access/);
  });

  it("the admin login page has NO sign-up path — admins are provisioned, never self-registered", () => {
    const page = read("src/pages/admin-login-page.tsx");
    assert.ok(!page.includes('to="/register"'), "no registration link on the admin login page");
    assert.ok(!page.includes('to="/signup"'));
    assert.ok(!/sign up/i.test(page), "no sign-up copy on the admin login page");
  });

  it("the admin header has a Log out button that revokes the session and returns to /admin/login", () => {
    const header = read("src/components/admin/admin-header.tsx");
    assert.ok(header.includes("Log out"));
    // Part 1 (owner directive 2026-12-12 ~01:11 +06): a deliberate
    // logout goes to the plain /admin/login — never the
    // ?session=expired URL. The expired notice is shown only when the
    // session genuinely expired; after a logout it must not appear.
    // (This supersedes the 2026-12-07 BUG 2 design, which sent every
    // logout to the expired-notice URL.)
    assert.ok(header.includes('signOut("/admin/login")'));
    assert.ok(
      !header.includes("SESSION_EXPIRED"),
      "a deliberate logout must never use the session-expired href",
    );
    assert.ok(header.includes("from \"@/lib/auth/client\""));
  });
});

describe("backend authorization — every admin server function enforces the ADMIN role", () => {
  const REVIEW_IMPLS = [
    "checkAdminAccessImpl",
    "getReviewQueueImpl",
    "getApplicationImpl",
    "getIdImageImpl",
    "getIdImageBytesImpl",
    "decideApplicationImpl",
    "claimApplicationImpl",
    "getAuditLogImpl",
    "drainEmailOutboxImpl",
    "resendActivationLinkImpl",
  ];

  it("all 10 review.server.ts admin impls call requireAdmin(userId) in their own body", () => {
    const src = read("src/lib/admin/review.server.ts");
    for (const name of REVIEW_IMPLS) {
      const body = functionBody(src, name);
      assert.ok(
        body.includes("requireAdmin("),
        `${name} must call requireAdmin — a missing check is a failure, not a TODO`,
      );
    }
  });

  it("suspendStudentImpl calls its own requireAdminRole in its own body", () => {
    const src = read("src/lib/admin/suspend.server.ts");
    const body = functionBody(src, "suspendStudentImpl");
    assert.ok(body.includes("requireAdminRole("));
  });

  it("requireAdmin reads the role from the DATABASE (admin_roles), it does not trust the session or the client", () => {
    const src = read("src/lib/admin/review.server.ts");
    const body = functionBody(src, "requireAdmin");
    assert.match(body, /from admin_roles/);
    assert.match(body, /isValidAdminScope/);
    assert.ok(body.includes("AdminForbiddenError"));
  });

  it("every admin server function runs behind authMiddleware (401 when signed out)", () => {
    const fns = read("src/lib/admin/review.functions.ts");
    assert.ok(fns.includes("authMiddleware"));
    // Each of the 11 wrapped functions (9 review + suspend +
    // resendActivationLink) declares a .middleware(...) line, and every
    // one of them includes authMiddleware (decideApplication
    // additionally runs waitUntilMiddleware first).
    const middlewareLines = fns.split("\n").filter((l) => l.includes(".middleware(["));
    assert.equal(middlewareLines.length, 11, `expected 11 .middleware lines, got ${middlewareLines.length}`);
    for (const line of middlewareLines) {
      assert.ok(line.includes("authMiddleware"), `middleware line missing authMiddleware: ${line.trim()}`);
    }
  });
});

describe("student/faculty login page — an admin signing in here is refused + signed out", () => {
  it("the page defines the admin entry-point message naming /admin/login", () => {
    const page = read("src/pages/login-page.tsx");
    assert.ok(
      page.includes('const ADMIN_ENTRY_POINT_MESSAGE = "Admin accounts must sign in at /admin/login"'),
      "the admin refusal must name the dedicated /admin/login entry point",
    );
  });

  it("an admin landing here with a live session is signed OUT and shown the error — never sent to /admin", () => {
    const page = read("src/pages/login-page.tsx");
    // The admin branch lives in `resolvePostLoginDecision` now (shared
    // with the mount effect so the two sites cannot diverge): an admin
    // who is not an active student gets "sign-out-admin", and the page
    // revokes the session and shows the entry-point error for it.
    const decision = read("src/lib/auth/login-destination.ts");
    assert.ok(
      decision.includes('if (input.isAdmin) return "sign-out-admin";'),
      "the decision must sign out an admin who is not an active student",
    );
    assert.ok(
      page.includes("resolvePostLoginDecision("),
      "the login page must consult the shared post-login decision",
    );
    assert.ok(
      page.includes('if (decision === "sign-out-admin")'),
      "the page must branch on the sign-out-admin decision",
    );
    assert.ok(
      page.includes("setErrors({ form: ADMIN_ENTRY_POINT_MESSAGE })"),
      "the admin branch must show the entry-point error",
    );
    assert.ok(
      page.includes("await authClient.signOut();"),
      "the admin session must be revoked server-side",
    );
    assert.ok(
      !page.includes('navigate({ to: "/admin"'),
      "the student/faculty login page must NEVER navigate to /admin",
    );
    assert.ok(
      page.includes('navigate({ to: "/dashboard"'),
      "only an active student is navigated onward (to /dashboard)",
    );
  });

  it("a signed-in non-active student is signed out here too (stale session after rejection / before activation)", () => {
    const page = read("src/pages/login-page.tsx");
    // The fall-through after the admin branch revokes the stale session
    // and shows the gate-specific denial — an approved-but-not-yet-
    // activated student lands here, not on the dashboard.
    assert.ok(
      page.includes("denialMessageForGate(gate)"),
      "a stale non-active session must be shown the gate-specific denial",
    );
    assert.ok(
      page.includes('"register" and "sign-out-denial" both revoke here'),
      "the stale-session branch must be documented as a revocation",
    );
  });
});

describe("G4 server-side admin sign-in separation (2026-12-02) — direct-API bypass closed", () => {
  it("server.ts registers the session-block databaseHooks and the admin plugin", () => {
    const server = read("src/lib/auth/server.ts");
    assert.ok(
      server.includes("databaseHooks: createAdminSessionBlockHook()"),
      "server.ts must register the session.create.before hook",
    );
    assert.ok(
      server.includes("adminSignInPlugin()"),
      "server.ts must register the dedicated admin sign-in plugin",
    );
    assert.ok(
      server.includes('from "./admin-sign-in.server"'),
      "server.ts must import the hook + plugin from admin-sign-in.server",
    );
    // The tanstackStartCookies plugin must stay last (its own doc says so).
    const adminAt = server.indexOf("adminSignInPlugin()");
    const cookiesAt = server.indexOf("tanstackStartCookies()");
    assert.ok(adminAt < cookiesAt, "tanstackStartCookies must stay last");
  });

  it("the hook blocks ONLY the shared endpoint, fails closed, and audits the block", () => {
    const src = read("src/lib/auth/admin-sign-in.server.ts");
    assert.ok(
      src.includes('SHARED_SIGN_IN_PATH = "/sign-in/email"'),
      "the hook scope must be the shared sign-in endpoint path",
    );
    assert.ok(
      src.includes('ADMIN_SIGN_IN_PATH = "/admin/sign-in"'),
      "the admin endpoint must be a distinct path",
    );
    assert.ok(
      src.includes("ADMIN_SIGN_IN_BLOCKED_ACTION"),
      "the blocked attempt must be audited under a new audit action",
    );
    assert.ok(
      src.includes("select user_id from admin_roles where user_id = $1"),
      "the role lookup must read admin_roles from the database",
    );
    // Fail closed: a lookup error returns false (refuse the session).
    assert.ok(
      src.includes("Fail closed") || src.includes("fail closed"),
      "the fail-closed behaviour must be documented",
    );
  });

  it("the admin plugin verifies the credential BEFORE the role, and refuses non-admins generically", () => {
    const src = read("src/lib/auth/admin-sign-in.server.ts");
    const pluginAt = src.indexOf("export function adminSignInPlugin(");
    assert.ok(pluginAt >= 0, "adminSignInPlugin must exist");
    const body = src.slice(pluginAt);
    const verifyAt = body.indexOf("password.verify(");
    const lookupAt = body.indexOf("lookup(user.id)");
    const createAt = body.indexOf("internalAdapter.createSession(");
    assert.ok(verifyAt >= 0 && lookupAt >= 0 && createAt >= 0);
    assert.ok(
      verifyAt < lookupAt,
      "credential verification must precede the admin-role check (no oracle for wrong passwords)",
    );
    assert.ok(
      lookupAt < createAt,
      "the admin-role check must precede session creation",
    );
    assert.ok(
      body.includes("ADMIN_SIGN_IN_DENIED_ACTION"),
      "a denied non-admin attempt must be audited",
    );
    assert.ok(
      body.includes("setSessionCookie("),
      "an admin session must be issued with the session cookie",
    );
  });

  it("the admin login page uses the dedicated endpoint, never the shared sign-in", () => {
    const page = read("src/pages/admin-login-page.tsx");
    assert.ok(
      page.includes('fetch("/api/auth/admin/sign-in"'),
      "the admin page must POST to the dedicated admin endpoint",
    );
    assert.ok(
      !page.includes("authClient.signIn.email"),
      "the admin page must NOT use the shared sign-in (which refuses admins)",
    );
    // Defence-in-depth stays: the gate is still checked after sign-in.
    assert.ok(page.includes("getSessionGate()"), "must re-check the gate after sign-in");
    assert.ok(page.includes("gate.isAdmin"), "must read the server-side isAdmin flag");
  });

  it("the student/faculty login page still uses the shared sign-in and keeps post-sign-in revocation", () => {
    const page = read("src/pages/login-page.tsx");
    assert.ok(
      page.includes("authClient.signIn.email"),
      "the student/faculty page still signs in via the shared endpoint",
    );
    assert.ok(
      page.includes('const ADMIN_ENTRY_POINT_MESSAGE = "Admin accounts must sign in at /admin/login"'),
      "the admin refusal message must stay",
    );
    assert.ok(
      page.includes("await authClient.signOut();"),
      "post-sign-in revocation stays as defence-in-depth",
    );
  });
});

describe("registration can never assign ADMIN (escalation, scenario 8)", () => {
  it("the Zod registration schema has no role field (step1 + step2)", () => {
    const src = read("src/lib/registration/register.server.ts");
    const step1 = src.slice(src.indexOf("export const step1Schema"), src.indexOf("export const step2Schema"));
    const step2 = src.slice(src.indexOf("export const step2Schema"), src.indexOf("export const registrationSchema"));
    assert.ok(step1.length > 0 && step2.length > 0);
    assert.ok(!/^\s*role\s*:/m.test(step1), "step1Schema must not contain a role field");
    assert.ok(!/^\s*role\s*:/m.test(step2), "step2Schema must not contain a role field");
    assert.ok(src.includes("export const registrationSchema = step1Schema.and(step2Schema)"));
    // Zod strips unknown keys by default, so even a crafted `role` key
    // in the parsed input never reaches the insert.
    assert.ok(src.includes("registrationSchema.parse(rawInput)"));
  });

  it("the registration handler never writes to admin_roles", () => {
    const src = read("src/lib/registration/register.server.ts");
    assert.ok(!src.includes("admin_roles"), "registration must never touch admin_roles");
  });
});
