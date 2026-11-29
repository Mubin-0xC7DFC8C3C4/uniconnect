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

  it("signed-in non-admins go to /dashboard (which re-gates them)", () => {
    const route = read("src/routes/admin/index.tsx");
    assert.ok(route.includes('throw redirect({ to: "/dashboard" })'));
    assert.ok(route.includes('classifyGate(gate, "admin")'));
  });

  it("the gate's admin decision is 'login' for signed-out and 'dashboard' for non-admin", () => {
    const gate = read("src/lib/auth/session-gate.ts");
    const body = functionBody(gate, "classifyGate");
    assert.match(body, /area === "admin"/);
    assert.ok(body.includes('"login"'), "admin area must yield a login decision");
    assert.ok(body.includes('"dashboard"'), "admin area must yield a dashboard decision for non-admins");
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
    assert.ok(header.includes('signOut("/admin/login")'));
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
