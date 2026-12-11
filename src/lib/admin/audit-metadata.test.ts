/**
 * Least-data anonymization metadata tests (Q-005).
 *
 * Covered: the warn-only PII scan (email / Bangladeshi phone /
 * titled name flagged; plain reasons clean; empty reason clean);
 * the warning never carries the PII itself; the anonymized-email
 * metadata helper accepts only the non-routable placeholder form
 * and refuses any real address.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  anonymizedEmailMetadata,
  warnIfReasonContainsPii,
} from "./audit-metadata.ts";

describe("audit metadata PII rules (Q-005)", () => {
  it("flags an email in the reason, without copying it", () => {
    const { warning } = warnIfReasonContainsPii("please delete user x@example.com now");
    assert.ok(warning);
    assert.ok(!warning.includes("x@example.com"), "the warning must not carry the PII");
  });

  it("flags a Bangladeshi phone in the reason", () => {
    assert.ok(warnIfReasonContainsPii("contact 01712345678 for confirmation").warning);
    assert.ok(warnIfReasonContainsPii("call +8801712345678").warning);
  });

  it("flags a titled personal name in the reason", () => {
    assert.ok(warnIfReasonContainsPii("delete Dr. Rahman's account").warning);
  });

  it("plain reasons are clean", () => {
    assert.equal(warnIfReasonContainsPii("duplicate account, confirmed by the registrar").warning, null);
    assert.equal(warnIfReasonContainsPii("").warning, null);
    assert.equal(warnIfReasonContainsPii("ID image does not match the submitted form").warning, null);
  });

  it("anonymizedEmailMetadata accepts only the placeholder form", () => {
    const placeholder = "deleted+11111111-2222-3333-4444-555555555555@invalid.local";
    assert.deepEqual(anonymizedEmailMetadata(placeholder), { anonymizedEmail: placeholder });
    for (const real of [
      "student@metrouni.edu.bd",
      "deleted+abc@invalid.local",
      "deleted+11111111-2222-3333-4444-555555555555@example.com",
    ]) {
      assert.throws(() => anonymizedEmailMetadata(real), /never a real address/);
    }
  });
});
