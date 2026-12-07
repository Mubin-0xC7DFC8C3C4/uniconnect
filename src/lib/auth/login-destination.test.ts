import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  resolvePostLoginDecision,
  type PostLoginDecision,
} from "./login-destination.ts";
import type { FacultyStatus } from "@/lib/faculty/route-gate.server";

type Input = {
  signedIn: boolean;
  devMode: boolean;
  studentStatus: string | null;
  isAdmin: boolean;
  facultyStatus: FacultyStatus | null;
};

function decide(overrides: Partial<Input>): PostLoginDecision {
  return resolvePostLoginDecision({
    signedIn: true,
    devMode: false,
    studentStatus: null,
    isAdmin: false,
    facultyStatus: null,
    ...overrides,
  });
}

describe("resolvePostLoginDecision", () => {
  it("signed-out keeps the onSubmit default of /dashboard (the mount effect never calls it unsigned-in)", () => {
    assert.equal(decide({ signedIn: false }), "dashboard");
  });

  it("dev mode always goes to /dashboard, even with a faculty profile or an admin", () => {
    assert.equal(decide({ devMode: true, facultyStatus: "APPROVED" }), "dashboard");
    assert.equal(decide({ devMode: true, isAdmin: true }), "dashboard");
  });

  it("BUG 1: an activated faculty member (no student profile) goes to /faculty/dashboard, never /register", () => {
    assert.equal(decide({ facultyStatus: "APPROVED", studentStatus: null }), "faculty-dashboard");
  });

  it("any faculty state counts, exactly as the faculty route guard admits it", () => {
    for (const status of ["PENDING", "APPROVED", "REJECTED", "SUSPENDED"] as const) {
      assert.equal(decide({ facultyStatus: status, studentStatus: null }), "faculty-dashboard");
    }
  });

  it("a faculty profile wins over the admin branch (mirrors classifyFacultyGate precedence)", () => {
    assert.equal(
      decide({ facultyStatus: "APPROVED", isAdmin: true, studentStatus: null }),
      "faculty-dashboard",
    );
  });

  it("an active student goes to /dashboard, including an admin who is also an active student", () => {
    assert.equal(decide({ studentStatus: "active" }), "dashboard");
    assert.equal(decide({ studentStatus: "active", isAdmin: true }), "dashboard");
  });

  it("an admin who is not an active student is signed out with the admin entry-point message", () => {
    assert.equal(decide({ isAdmin: true, studentStatus: null }), "sign-out-admin");
    assert.equal(decide({ isAdmin: true, studentStatus: "pending_review" }), "sign-out-admin");
  });

  it("a signed-in user with neither profile goes to /register", () => {
    assert.equal(decide({ studentStatus: null }), "register");
  });

  it("a signed-in non-active student is signed out with the specific denial", () => {
    for (const status of ["pending_review", "rejected", "suspended"] as const) {
      assert.equal(decide({ studentStatus: status }), "sign-out-denial");
    }
  });
});
