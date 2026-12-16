import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifyGate, type SessionGate } from "./session-gate.ts";
import {
  adminAreaRedirect,
  bfcacheRedirectForPath,
  facultyAreaRedirect,
  studentAreaRedirect,
} from "./gate-redirects.ts";
import {
  SESSION_EXPIRED_ADMIN_LOGIN_HREF,
  SESSION_EXPIRED_LOGIN_HREF,
} from "./session-expired.ts";
import {
  resolvePostLoginDecision,
  type PostLoginDecision,
} from "./login-destination.ts";
import {
  classifyFacultyGate,
  type FacultyGateInput,
  type FacultyStatus,
} from "../faculty/route-gate.server.ts";

/**
 * Full authorization matrix (owner report 2026-12-11): every session
 * type × every protected area -> the exact destination, composed from
 * the pure classifiers (`classifyGate`, `classifyFacultyGate`,
 * `resolvePostLoginDecision`) through the single redirect mapping
 * (`gate-redirects.ts`) the route guards use — so a route that maps a
 * decision to the wrong page fails here before it ships.
 *
 * Destination legend (null = the route renders):
 * - `/login?session=expired` — student login + "session expired" notice,
 *   ONLY when the visitor's session genuinely expired (a session
 *   credential was presented but no longer resolves)
 * - `/admin/login?session=expired` — admin login + notice (same rule)
 * - `/login`, `/admin/login` — plain login pages, no notice: a signed-out
 *   visitor, or one who deliberately signed out (owner directive
 *   2026-12-12 — after a logout nothing about expiry is shown)
 * - `/admin/login` — admin login, plain: the page detects the live
 *   student session and explains the account has no admin access
 * - `/` — the landing page: a wrong-role session (admin, faculty on a
 *   student page, or student on a faculty page) on a
 *   student/faculty page, or a presented credential whose session
 *   row is gone (account deleted/revoked) on any protected page —
 *   plain, no account-state notice (owner directive 2026-12-13)
 * - Post-login decisions are the `resolvePostLoginDecision` outcomes
 *   the `/login` page acts on: `dashboard` -> /dashboard,
 *   `faculty-dashboard` -> /faculty/dashboard, `register` -> /register,
 *   `sign-out-admin` / `sign-out-denial` -> stay on /login, session
 *   revoked, message shown.
 */

function gate(overrides: Partial<SessionGate>): SessionGate {
  return {
    mode: "live",
    devMode: false,
    signedIn: false,
    userId: null,
    studentStatus: null,
    isAdmin: false,
    ...overrides,
  };
}

function facultyInput(overrides: Partial<FacultyGateInput>): FacultyGateInput {
  return {
    devMode: false,
    signedIn: false,
    isAdmin: false,
    facultyStatus: null,
    ...overrides,
  };
}

function decidePostLogin(input: {
  signedIn: boolean;
  devMode: boolean;
  studentStatus: string | null;
  isAdmin: boolean;
  facultyStatus: FacultyStatus | null;
}): PostLoginDecision {
  return resolvePostLoginDecision(input);
}

describe("gate redirect mapping (each route guard's destination)", () => {
  it("admin area: allow renders; admin-login -> /admin/login; a signed-out visitor goes to the plain /admin/login, and only a genuinely expired session gets the notice flag", () => {
    assert.equal(adminAreaRedirect("allow"), null);
    assert.equal(adminAreaRedirect("admin-login"), "/admin/login");
    assert.equal(adminAreaRedirect("login"), "/admin/login");
    assert.equal(
      adminAreaRedirect("login", { sessionExpired: true }),
      SESSION_EXPIRED_ADMIN_LOGIN_HREF,
    );
    // Decisions the admin area never produces still fail closed
    // instead of admitting the visitor.
    assert.equal(adminAreaRedirect("wrong-role"), "/admin/login");
    assert.equal(
      adminAreaRedirect("wrong-role", { sessionExpired: true }),
      SESSION_EXPIRED_ADMIN_LOGIN_HREF,
    );
    assert.equal(adminAreaRedirect("admin"), "/admin/login");
    assert.equal(
      adminAreaRedirect("admin", { sessionExpired: true }),
      SESSION_EXPIRED_ADMIN_LOGIN_HREF,
    );
  });

  it("student area: allow renders; wrong-role -> landing page; admin -> landing page; a signed-out visitor goes to the plain /login, and only a genuinely expired session gets the notice flag", () => {
    assert.equal(studentAreaRedirect("allow"), null);
    assert.equal(studentAreaRedirect("wrong-role"), "/");
    assert.equal(studentAreaRedirect("admin"), "/");
    assert.equal(studentAreaRedirect("login"), "/login");
    assert.equal(studentAreaRedirect("login", { sessionExpired: true }), SESSION_EXPIRED_LOGIN_HREF);
    assert.equal(studentAreaRedirect("admin-login"), "/login");
    assert.equal(
      studentAreaRedirect("admin-login", { sessionExpired: true }),
      SESSION_EXPIRED_LOGIN_HREF,
    );
  });

  it("faculty area: allow renders; admin -> landing page; wrong-role -> landing page; a signed-out visitor goes to the plain /login, and only a genuinely expired session gets the notice flag", () => {
    assert.equal(facultyAreaRedirect("allow"), null);
    assert.equal(facultyAreaRedirect("admin"), "/");
    assert.equal(facultyAreaRedirect("wrong-role"), "/");
    assert.equal(facultyAreaRedirect("login"), "/login");
    assert.equal(facultyAreaRedirect("login", { sessionExpired: true }), SESSION_EXPIRED_LOGIN_HREF);
  });
});

describe("authorization matrix: session type x student/admin area", () => {
  type Row = {
    label: string;
    gate: Partial<SessionGate>;
    studentArea: string | null;
    adminArea: string | null;
    postLogin: PostLoginDecision;
  };
  const rows: Row[] = [
    {
      label: "signed out",
      gate: {},
      studentArea: "/login",
      adminArea: "/admin/login",
      // The /login mount effect never calls the decision unsigned-in;
      // onSubmit keeps this historical default.
      postLogin: "dashboard",
    },
    {
      label: "signed out, session genuinely expired (stale credential presented)",
      gate: { sessionExpired: true },
      studentArea: SESSION_EXPIRED_LOGIN_HREF,
      adminArea: SESSION_EXPIRED_ADMIN_LOGIN_HREF,
      postLogin: "dashboard",
    },
    {
      label: "signed out, session row gone (account deleted/revoked)",
      gate: { sessionGone: true },
      studentArea: "/",
      adminArea: "/",
      postLogin: "dashboard",
    },
    {
      label: "active student",
      gate: { signedIn: true, userId: "u1", studentStatus: "active" },
      studentArea: null,
      adminArea: "/admin/login",
      postLogin: "dashboard",
    },
    {
      label: "pending_review student",
      gate: { signedIn: true, userId: "u1", studentStatus: "pending_review" },
      studentArea: "/login",
      adminArea: "/admin/login",
      postLogin: "sign-out-denial",
    },
    {
      label: "rejected student",
      gate: { signedIn: true, userId: "u1", studentStatus: "rejected" },
      studentArea: "/login",
      adminArea: "/admin/login",
      postLogin: "sign-out-denial",
    },
    {
      label: "suspended student",
      gate: { signedIn: true, userId: "u1", studentStatus: "suspended" },
      studentArea: "/login",
      adminArea: "/admin/login",
      postLogin: "sign-out-denial",
    },
    {
      label: "approved-but-not-activated student (profile still pending_review, request approved)",
      gate: {
        signedIn: true,
        userId: "u1",
        studentStatus: "pending_review",
        requestStatus: "approved",
      },
      studentArea: "/login",
      adminArea: "/admin/login",
      postLogin: "sign-out-denial",
    },
    {
      label: "faculty session on a student page (signed-in, no student profile)",
      gate: { signedIn: true, userId: "u1", studentStatus: null },
      studentArea: "/",
      adminArea: "/admin/login",
      postLogin: "register",
    },
    {
      label: "admin (no student profile)",
      gate: { signedIn: true, userId: "u1", isAdmin: true, studentStatus: null },
      studentArea: "/",
      adminArea: null,
      postLogin: "sign-out-admin",
    },
    {
      label: "admin who is also an active student",
      gate: {
        signedIn: true,
        userId: "u1",
        isAdmin: true,
        studentStatus: "active",
      },
      studentArea: null,
      adminArea: null,
      postLogin: "dashboard",
    },
    {
      label: "admin who is also a pending student",
      gate: {
        signedIn: true,
        userId: "u1",
        isAdmin: true,
        studentStatus: "pending_review",
      },
      studentArea: "/",
      adminArea: null,
      postLogin: "sign-out-admin",
    },
    {
      label: "dev mode (no VITE_DEV_ADMIN opt-in)",
      gate: { mode: "dev", devMode: true, signedIn: true, userId: "dev-user", studentStatus: "active" },
      studentArea: null,
      adminArea: "/admin/login",
      postLogin: "dashboard",
    },
    {
      label: "dev mode with the VITE_DEV_ADMIN opt-in",
      gate: {
        mode: "dev",
        devMode: true,
        devAdminAllowed: true,
        signedIn: true,
        userId: "dev-user",
        studentStatus: "active",
      },
      studentArea: null,
      adminArea: null,
      postLogin: "dashboard",
    },
    {
      label: "auth misconfigured (DB set, auth off) — fail closed",
      gate: { authMisconfigured: true, signedIn: true, userId: "dev-user" },
      studentArea: "/login",
      adminArea: "/admin/login",
      // The live gate resolves a misconfigured visitor as signed out,
      // so the decision is never reached signed-in; the default holds.
      postLogin: "dashboard",
    },
  ];

  for (const row of rows) {
    it(row.label, () => {
      const g = gate(row.gate);
      assert.equal(
        studentAreaRedirect(classifyGate(g, "student"), g),
        row.studentArea,
        `${row.label}: student area`,
      );
      assert.equal(
        adminAreaRedirect(classifyGate(g, "admin"), g),
        row.adminArea,
        `${row.label}: admin area`,
      );
      // A misconfigured visitor is resolved as signed OUT by the live
      // gate (`session.server.ts`), so the post-login decision is
      // never reached signed-in for them.
      const postLoginSignedIn = g.authMisconfigured ? false : g.signedIn;
      assert.equal(
        decidePostLogin({
          signedIn: postLoginSignedIn,
          devMode: g.devMode,
          studentStatus: g.studentStatus,
          isAdmin: g.isAdmin,
          facultyStatus: null,
        }),
        row.postLogin,
        `${row.label}: post-login`,
      );
    });
  }

  it("a signed-in non-admin NEVER lands on the student /login page from any /admin/* route", () => {
    // The owner report (2026-12-11): a student hitting /admin was
    // auto-sent to the student login page. The admin-area destination
    // for every non-admin standing is /admin/login — never /login, and
    // never /dashboard (which re-gated them to /login).
    for (const studentStatus of [
      "active",
      "pending_review",
      "rejected",
      "suspended",
      null,
    ] as const) {
      const href = adminAreaRedirect(
        classifyGate(
          gate({ signedIn: true, userId: "u1", studentStatus }),
          "admin",
        ),
      );
      assert.equal(href, "/admin/login", `studentStatus=${studentStatus}`);
    }
  });
});

describe("authorization matrix: session type x faculty area", () => {
  type Row = {
    label: string;
    input: Partial<FacultyGateInput>;
    sessionExpired?: boolean;
    sessionGone?: boolean;
    facultyArea: string | null;
    postLogin: PostLoginDecision;
  };
  const rows: Row[] = [
    {
      label: "signed out",
      input: {},
      facultyArea: "/login",
      postLogin: "dashboard",
    },
    {
      label: "signed out, session genuinely expired (stale credential presented)",
      input: {},
      sessionExpired: true,
      facultyArea: SESSION_EXPIRED_LOGIN_HREF,
      postLogin: "dashboard",
    },
    {
      label: "signed out, session row gone (account deleted/revoked)",
      input: {},
      sessionGone: true,
      facultyArea: "/",
      postLogin: "dashboard",
    },
    ...(["PENDING", "APPROVED", "REJECTED", "SUSPENDED"] as const).map(
      (facultyStatus): Row => ({
        label: `faculty ${facultyStatus}`,
        input: { signedIn: true, facultyStatus },
        facultyArea: null,
        postLogin: "faculty-dashboard",
      }),
    ),
    {
      label: "admin with no faculty profile",
      input: { signedIn: true, isAdmin: true },
      facultyArea: "/",
      postLogin: "sign-out-admin",
    },
    {
      label: "student session on a faculty page (signed-in, no faculty profile)",
      input: { signedIn: true },
      facultyArea: "/",
      postLogin: "register",
    },
    {
      label: "faculty APPROVED who is also an admin",
      input: { signedIn: true, isAdmin: true, facultyStatus: "APPROVED" },
      facultyArea: null,
      postLogin: "faculty-dashboard",
    },
    {
      label: "dev mode",
      input: { devMode: true },
      facultyArea: null,
      postLogin: "dashboard",
    },
    {
      label: "auth misconfigured — fail closed",
      input: { authMisconfigured: true, signedIn: true },
      facultyArea: "/login",
      // The live gate resolves a misconfigured visitor as signed out,
      // so the post-login decision is never reached signed-in.
      postLogin: "dashboard",
    },
  ];

  for (const row of rows) {
    it(row.label, () => {
      const input = facultyInput(row.input);
      assert.equal(
        facultyAreaRedirect(classifyFacultyGate(input), { sessionExpired: row.sessionExpired ?? false, sessionGone: row.sessionGone ?? false }),
        row.facultyArea,
        `${row.label}: faculty area`,
      );
      // A misconfigured visitor is resolved as signed OUT by the live
      // gate, so the post-login decision is never reached signed-in
      // for them.
      const postLoginSignedIn = input.authMisconfigured ? false : input.signedIn;
      assert.equal(
        decidePostLogin({
          signedIn: postLoginSignedIn,
          devMode: input.devMode,
          studentStatus: null,
          isAdmin: input.isAdmin,
          facultyStatus: input.facultyStatus,
        }),
        row.postLogin,
        `${row.label}: post-login`,
      );
    });
  }

  it("faculty APPROVED who is also an active student: admitted to both student and faculty areas, never to /admin from /login", () => {
    const input = facultyInput({
      signedIn: true,
      facultyStatus: "APPROVED",
    });
    assert.equal(facultyAreaRedirect(classifyFacultyGate(input)), null);
    assert.equal(
      studentAreaRedirect(
        classifyGate(
          gate({ signedIn: true, userId: "u1", studentStatus: "active" }),
          "student",
        ),
      ),
      null,
    );
    assert.equal(
      adminAreaRedirect(
        classifyGate(
          gate({ signedIn: true, userId: "u1", studentStatus: "active" }),
          "admin",
        ),
      ),
      "/admin/login",
    );
    assert.equal(
      decidePostLogin({
        signedIn: true,
        devMode: false,
        studentStatus: "active",
        isAdmin: false,
        facultyStatus: "APPROVED",
      }),
      "faculty-dashboard",
    );
  });
});

describe("bfcache restore destinations (Back behaves like refresh)", () => {
  const signedOut = gate({});
  const expired = gate({ sessionExpired: true });
  const gone = gate({ sessionGone: true });
  const admin = gate({ signedIn: true, userId: "admin1", isAdmin: true });
  const student = gate({ signedIn: true, userId: "u1", studentStatus: "active" });
  const faculty = gate({ signedIn: true, userId: "u2", studentStatus: null });

  it("public pages never redirect", () => {
    for (const path of ["/", "/login", "/admin/login", "/register", "/faculty/register"]) {
      assert.equal(bfcacheRedirectForPath(path, gone), null, path);
      assert.equal(bfcacheRedirectForPath(path, admin), null, path);
    }
  });

  it("owner report 2026-12-13: admin session restored onto a faculty page goes to the landing page, not /admin", () => {
    assert.equal(
      bfcacheRedirectForPath("/faculty/dashboard", admin, "admin"),
      "/",
    );
    assert.equal(
      bfcacheRedirectForPath("/faculty/attendance", admin, "admin"),
      "/",
    );
  });

  it("deleted account: gone session restored onto any protected page goes to the plain landing page", () => {
    assert.equal(bfcacheRedirectForPath("/faculty/dashboard", gone, "login"), "/");
    assert.equal(bfcacheRedirectForPath("/dashboard", gone), "/");
    assert.equal(bfcacheRedirectForPath("/admin", gone), "/");
    assert.equal(bfcacheRedirectForPath("/bogus", gone), "/");
  });

  it("genuine expiry keeps the notice; deliberate logout stays plain", () => {
    assert.equal(
      bfcacheRedirectForPath("/faculty/dashboard", expired, "login"),
      SESSION_EXPIRED_LOGIN_HREF,
    );
    assert.equal(bfcacheRedirectForPath("/dashboard", expired), SESSION_EXPIRED_LOGIN_HREF);
    assert.equal(
      bfcacheRedirectForPath("/admin", expired),
      SESSION_EXPIRED_ADMIN_LOGIN_HREF,
    );
    assert.equal(bfcacheRedirectForPath("/faculty/dashboard", signedOut, "login"), "/login");
    assert.equal(bfcacheRedirectForPath("/dashboard", signedOut), "/login");
    assert.equal(bfcacheRedirectForPath("/admin", signedOut), "/admin/login");
  });

  it("admitted sessions stay; wrong-role sessions follow the guard mapping", () => {
    assert.equal(bfcacheRedirectForPath("/dashboard", student), null);
    assert.equal(bfcacheRedirectForPath("/faculty/dashboard", faculty, "allow"), null);
    assert.equal(bfcacheRedirectForPath("/admin", admin), null);
    // Student session restored onto an admin page: the preserved
    // 2026-12-11 behaviour — /admin/login explains no admin access.
    assert.equal(bfcacheRedirectForPath("/admin", student), "/admin/login");
    // Admin session restored onto a student page: landing page.
    assert.equal(bfcacheRedirectForPath("/dashboard", admin), "/");
    // Owner report 2026-12-16: one browser holds one session cookie,
    // so logging in as faculty replaces the student session. Refresh
    // or Back on the student page must land on `/`, never sign-up;
    // the reverse wrong-role restore behaves the same.
    assert.equal(bfcacheRedirectForPath("/dashboard", faculty), "/");
    assert.equal(
      bfcacheRedirectForPath("/faculty/dashboard", student, "wrong-role"),
      "/",
    );
    // Signed-in restore of an unknown path stays (guards re-check
    // on the next navigation); signed-out fails closed to /login.
    assert.equal(bfcacheRedirectForPath("/bogus", student), null);
    assert.equal(bfcacheRedirectForPath("/bogus", signedOut), "/login");
  });
});
