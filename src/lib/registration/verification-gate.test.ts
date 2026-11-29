/**
 * Tests for the Gemini gate (2026-11-29, owner decision).
 *
 * Gemini may be called for a verification request ONLY when BOTH hold:
 *   1. `GEMINI_ID_VERIFICATION_ENABLED=true` (explicit opt-in flag,
 *      default OFF — it must stay OFF in production unless an
 *      appropriately authorized data-protection arrangement exists).
 *   2. The student's explicit consent, recorded with the registration
 *      (`verification_requests.gemini_consent`).
 * Consent is NECESSARY but NOT sufficient: it never authorises a
 * Gemini send on its own, because Google's Free Tier terms prohibit
 * submitting sensitive/personal information to the Unpaid Services
 * and a student's consent to the university does not waive Google's
 * terms. When the gate is closed the callers pass a `null` runner to
 * `attemptVerification` and the request stays `pending_review` for
 * MANUAL university review — the production verification path.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { isGeminiIdVerificationEnabled } from "../verification/gemini.server.ts";
import {
  resolveVerificationRunner,
  shouldRunGeminiVerification,
  type VerificationRunnerFn,
} from "./verification-runner.server.ts";

const FLAG = "GEMINI_ID_VERIFICATION_ENABLED";
const savedFlag = process.env[FLAG];

afterEach(() => {
  if (savedFlag === undefined) delete process.env[FLAG];
  else process.env[FLAG] = savedFlag;
});

const dummyRunner = (() => {}) as unknown as VerificationRunnerFn;

describe("isGeminiIdVerificationEnabled (default OFF)", () => {
  it("is off when the flag is unset", () => {
    delete process.env[FLAG];
    assert.equal(isGeminiIdVerificationEnabled(), false);
  });

  it("is off for 'false' and any non-'true' value", () => {
    for (const value of ["false", "0", "yes", "1", "on", ""]) {
      process.env[FLAG] = value;
      assert.equal(isGeminiIdVerificationEnabled(), false, `flag=${JSON.stringify(value)}`);
    }
  });

  it("is on only for 'true' (case-insensitive, trimmed)", () => {
    for (const value of ["true", "TRUE", " True "]) {
      process.env[FLAG] = value;
      assert.equal(isGeminiIdVerificationEnabled(), true, `flag=${JSON.stringify(value)}`);
    }
  });
});

describe("shouldRunGeminiVerification (flag AND consent)", () => {
  it("is false when the flag is off, even with consent", () => {
    process.env[FLAG] = "false";
    assert.equal(shouldRunGeminiVerification(true), false);
    delete process.env[FLAG];
    assert.equal(shouldRunGeminiVerification(true), false);
  });

  it("is false without consent, even when the flag is on", () => {
    process.env[FLAG] = "true";
    assert.equal(shouldRunGeminiVerification(false), false);
  });

  it("is true only when the flag is on AND consent was recorded", () => {
    process.env[FLAG] = "true";
    assert.equal(shouldRunGeminiVerification(true), true);
  });
});

describe("resolveVerificationRunner (null runner = manual review)", () => {
  it("returns the runner only when the gate is open", () => {
    process.env[FLAG] = "true";
    assert.equal(resolveVerificationRunner(true, dummyRunner), dummyRunner);
  });

  it("returns null when the flag is off (consent recorded or not)", () => {
    process.env[FLAG] = "false";
    assert.equal(resolveVerificationRunner(true, dummyRunner), null);
    assert.equal(resolveVerificationRunner(false, dummyRunner), null);
    delete process.env[FLAG];
    assert.equal(resolveVerificationRunner(true, dummyRunner), null);
  });

  it("returns null without consent (flag on or off)", () => {
    process.env[FLAG] = "true";
    assert.equal(resolveVerificationRunner(false, dummyRunner), null);
    process.env[FLAG] = "false";
    assert.equal(resolveVerificationRunner(false, dummyRunner), null);
  });

  it("a null runner stays null even when the gate is open", () => {
    process.env[FLAG] = "true";
    assert.equal(resolveVerificationRunner(true, null), null);
  });
});
