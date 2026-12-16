import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifyGate, type SessionGate } from "./session-gate.ts";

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

describe("classifyGate", () => {
  it("dev mode allows student pages but NEVER the admin area without the VITE_DEV_ADMIN opt-in", () => {
    const dev = gate({ devMode: true, mode: "dev", signedIn: true, userId: "dev-user", studentStatus: "active" });
    assert.equal(classifyGate(dev, "student"), "allow");
    // No flag (default off) -> /login, like a signed-out visitor.
    assert.equal(classifyGate(dev, "admin"), "login");
    assert.equal(classifyGate(gate({ ...dev, devAdminAllowed: false }), "admin"), "login");
    // Explicit opt-in AND devMode -> the demo admin shell renders.
    assert.equal(
      classifyGate(gate({ ...dev, devAdminAllowed: true }), "admin"),
      "allow",
    );
  });

  it("the VITE_DEV_ADMIN opt-in alone (no devMode) never opens the admin area", () => {
    // A live gate with the flag set but no session still goes to /login;
    // the flag is only meaningful together with devMode.
    const live = gate({ devAdminAllowed: true });
    assert.equal(classifyGate(live, "admin"), "login");
    assert.equal(classifyGate(live, "student"), "login");
  });

  it("auth misconfigured (DB set, auth off) fails closed to /login", () => {
    const bad = gate({ authMisconfigured: true, signedIn: true, userId: "dev-user" });
    assert.equal(classifyGate(bad, "student"), "login");
    assert.equal(classifyGate(bad, "admin"), "login");
  });

  it("signed out -> /login on both areas", () => {
    assert.equal(classifyGate(gate({}), "student"), "login");
    assert.equal(classifyGate(gate({}), "admin"), "login");
  });

  it("student routes: active -> allow; admin -> /admin; no profile -> wrong-role (landing page, never sign-up)", () => {
    assert.equal(
      classifyGate(gate({ signedIn: true, userId: "u1", studentStatus: "active" }), "student"),
      "allow",
    );
    // An admin is NOT admitted to the student area: admins must not open
    // or navigate to any student's personal portal/dashboard, and must
    // not impersonate students. They are sent back to /admin.
    assert.equal(
      classifyGate(gate({ signedIn: true, userId: "u1", studentStatus: null, isAdmin: true }), "student"),
      "admin",
    );
    assert.equal(
      classifyGate(gate({ signedIn: true, userId: "u1", studentStatus: "pending_review", isAdmin: true }), "student"),
      "admin",
    );
    assert.equal(
      classifyGate(gate({ signedIn: true, userId: "u1", studentStatus: null }), "student"),
      "wrong-role",
    );
  });

  it("student routes: an admin who is also an active student is admitted as a student", () => {
    // Unreachable through registration (no role field) or bootstrap
    // (it refuses to promote an existing student), but the gate stays
    // correct if the combination ever arises.
    assert.equal(
      classifyGate(gate({ signedIn: true, userId: "u1", studentStatus: "active", isAdmin: true }), "student"),
      "allow",
    );
  });

  it("student routes: pending / rejected / suspended -> /login, never the dashboard", () => {
    // The /verification page was removed in the 2026-11-29 redesign:
    // a signed-in non-active student is sent back to sign in, where
    // the login page signs the stale session out with a specific denial.
    for (const studentStatus of ["pending_review", "rejected", "suspended"]) {
      assert.equal(
        classifyGate(gate({ signedIn: true, userId: "u1", studentStatus }), "student"),
        "login",
      );
    }
  });

  it("admin route: admin -> allow; signed-in non-admin -> /admin/login, never /dashboard or /login", () => {
    assert.equal(
      classifyGate(gate({ signedIn: true, userId: "u1", isAdmin: true }), "admin"),
      "allow",
    );
    // A signed-in non-admin is sent to the admin sign-in page, where
    // the page detects the live session and explains the account has
    // no admin access — never bounced to the student /login page, and
    // never via /dashboard (owner report 2026-12-11). This holds for
    // every student standing, including an active student.
    for (const studentStatus of [
      "active",
      "pending_review",
      "rejected",
      "suspended",
      null,
    ] as const) {
      assert.equal(
        classifyGate(gate({ signedIn: true, userId: "u1", studentStatus }), "admin"),
        "admin-login",
        `studentStatus=${studentStatus}`,
      );
    }
    // An admin is admitted whatever their student standing is.
    assert.equal(
      classifyGate(
        gate({ signedIn: true, userId: "u1", isAdmin: true, studentStatus: "pending_review" }),
        "admin",
      ),
      "allow",
    );
  });
});
