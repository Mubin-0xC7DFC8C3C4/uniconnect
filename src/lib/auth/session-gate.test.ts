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

  it("student routes: active -> allow; admin -> allow; no profile -> /register", () => {
    assert.equal(
      classifyGate(gate({ signedIn: true, userId: "u1", studentStatus: "active" }), "student"),
      "allow",
    );
    assert.equal(
      classifyGate(gate({ signedIn: true, userId: "u1", studentStatus: null, isAdmin: true }), "student"),
      "allow",
    );
    assert.equal(
      classifyGate(gate({ signedIn: true, userId: "u1", studentStatus: null }), "student"),
      "register",
    );
  });

  it("student routes: pending / rejected / suspended -> /verification, never the dashboard", () => {
    for (const studentStatus of ["pending_review", "rejected", "suspended"]) {
      assert.equal(
        classifyGate(gate({ signedIn: true, userId: "u1", studentStatus }), "student"),
        "verification",
      );
    }
  });

  it("admin route: admin -> allow; signed-in non-admin -> /dashboard", () => {
    assert.equal(
      classifyGate(gate({ signedIn: true, userId: "u1", isAdmin: true }), "admin"),
      "allow",
    );
    assert.equal(
      classifyGate(gate({ signedIn: true, userId: "u1", studentStatus: "active" }), "admin"),
      "dashboard",
    );
    assert.equal(
      classifyGate(gate({ signedIn: true, userId: "u1", studentStatus: "pending_review" }), "admin"),
      "dashboard",
    );
  });
});
