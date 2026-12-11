import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  decisionToStatus,
  isAdminRole,
  isDecidableStatus,
  isReviewStatus,
  isTerminalStatus,
  validateClaim,
  validateDecision,
} from "./review-decisions.ts";

describe("decision transition validation", () => {
  it("allows APPROVED and REJECTED from pending_review", () => {
    assert.deepEqual(validateDecision("pending_review", "APPROVED", ""), { ok: true });
    assert.deepEqual(validateDecision("pending_review", "REJECTED", "ID is unreadable."), {
      ok: true,
    });
  });

  it("allows decisions from manual_review (claimed / in review)", () => {
    assert.deepEqual(validateDecision("manual_review", "APPROVED", "Looks good."), {
      ok: true,
    });
    assert.deepEqual(validateDecision("manual_review", "REJECTED", "Name mismatch."), {
      ok: true,
    });
  });

  it("terminal statuses are immutable", () => {
    for (const status of ["approved", "rejected", "auto_verified", "verification_failed"]) {
      const result = validateDecision(status, "APPROVED", "");
      assert.equal(result.ok, false);
      assert.equal(result.code, "ALREADY_DECIDED");
      const rejected = validateDecision(status, "REJECTED", "Second look.");
      assert.equal(rejected.ok, false);
      assert.equal(rejected.code, "ALREADY_DECIDED");
    }
  });

  it("reject requires a reason, approve does not", () => {
    assert.deepEqual(validateDecision("pending_review", "REJECTED", ""), {
      ok: false,
      code: "REASON_REQUIRED",
      error: "A reason is required to reject an application.",
    });
    assert.deepEqual(validateDecision("pending_review", "REJECTED", "   "), {
      ok: false,
      code: "REASON_REQUIRED",
      error: "A reason is required to reject an application.",
    });
    assert.deepEqual(validateDecision("pending_review", "REJECTED", undefined), {
      ok: false,
      code: "REASON_REQUIRED",
      error: "A reason is required to reject an application.",
    });
    assert.deepEqual(validateDecision("pending_review", "APPROVED", ""), { ok: true });
    assert.deepEqual(validateDecision("pending_review", "APPROVED", undefined), { ok: true });
  });

  it("rejects unknown decisions and unknown statuses", () => {
    const badDecision = validateDecision("pending_review", "MAYBE", "");
    assert.equal(badDecision.ok, false);
    assert.equal(badDecision.code, "INVALID_DECISION");

    const badStatus = validateDecision("archived", "APPROVED", "");
    assert.equal(badStatus.ok, false);
    assert.equal(badStatus.code, "INVALID_STATUS");
  });

  it("rejects an over-long reason", () => {
    const result = validateDecision("pending_review", "REJECTED", "x".repeat(1001));
    assert.equal(result.ok, false);
    assert.equal(result.code, "REASON_TOO_LONG");
  });

  it("maps decisions to stored statuses", () => {
    assert.equal(decisionToStatus("APPROVED"), "approved");
    assert.equal(decisionToStatus("REJECTED"), "rejected");
  });
});

describe("claim transitions", () => {
  it("allows pending_review -> manual_review and back", () => {
    assert.deepEqual(validateClaim("pending_review", true), { ok: true });
    assert.deepEqual(validateClaim("manual_review", false), { ok: true });
  });

  it("refuses claim/unclaim from the wrong state", () => {
    assert.equal(validateClaim("manual_review", true).ok, false);
    assert.equal(validateClaim("pending_review", false).ok, false);
  });

  it("refuses claims on terminal applications", () => {
    for (const status of ["approved", "rejected", "auto_verified", "verification_failed"]) {
      const result = validateClaim(status, true);
      assert.equal(result.ok, false);
      assert.equal(result.code, "ALREADY_DECIDED");
    }
  });
});

describe("status helpers", () => {
  it("classifies decidable vs terminal statuses", () => {
    assert.equal(isDecidableStatus("pending_review"), true);
    assert.equal(isDecidableStatus("manual_review"), true);
    assert.equal(isDecidableStatus("approved"), false);
    assert.equal(isTerminalStatus("approved"), true);
    assert.equal(isTerminalStatus("rejected"), true);
    assert.equal(isTerminalStatus("auto_verified"), true);
    assert.equal(isTerminalStatus("verification_failed"), true);
    assert.equal(isTerminalStatus("pending_review"), false);
    assert.equal(isTerminalStatus("manual_review"), false);
  });

  it("recognises only the contracted statuses", () => {
    assert.equal(isReviewStatus("pending_review"), true);
    assert.equal(isReviewStatus("in_review"), false);
    assert.equal(isReviewStatus(""), false);
    assert.equal(isReviewStatus(undefined), false);
  });
});

describe("admin role classification (DB role string only)", () => {
  it("accepts only the one contracted role (moderator removed)", () => {
    assert.equal(isAdminRole("platform_admin"), true);
    // Absence: the `university_moderator` role was removed (Master
    // Specification v1.1.2; migration 0034) — it must never classify
    // as an admin role again.
    assert.equal(isAdminRole("university_moderator"), false);
    assert.equal(isAdminRole("student"), false);
    assert.equal(isAdminRole("admin"), false);
    assert.equal(isAdminRole(true), false);
    assert.equal(isAdminRole(undefined), false);
    assert.equal(isAdminRole(null), false);
  });

  it("never treats a client flag as an admin role", () => {
    // A truthy client-side value (e.g. `isAdmin: true` from a store) is
    // not a role string, so it must never pass this check. The server
    // reads the role from admin_roles and only then calls isAdminRole.
    assert.equal(isAdminRole({ isAdmin: true }), false);
    assert.equal(isAdminRole("true"), false);
  });
});
