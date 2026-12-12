/**
 * Faculty short form derivation (owner directive 2026-12-12,
 * superseding Q-002): first letter of each name word, upper-cased,
 * capped at 4, at least 2 — prefixes count as words, admin fixes
 * mismatches at approval.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { deriveShortFormFromName } from "./short-form.ts";

describe("deriveShortFormFromName", () => {
  it("two-word and three-word names give two/three letters", () => {
    assert.equal(deriveShortFormFromName("Tajbin Jahan"), "TJ");
    assert.equal(deriveShortFormFromName("Sara Ahmed Siddiqui"), "SAS");
    assert.equal(deriveShortFormFromName("tajbin jahan"), "TJ");
  });

  it("extra spaces and punctuation are handled", () => {
    assert.equal(deriveShortFormFromName("  Tajbin   Jahan  "), "TJ");
    assert.equal(deriveShortFormFromName("Md. Ariful Islam"), "MAI");
    assert.equal(deriveShortFormFromName("(Dr.) Tajbin Jahan"), "DTJ");
    assert.equal(deriveShortFormFromName("Al-Amin Chowdhury"), "AC");
  });

  it("prefixes count as ordinary words (admin corrects mismatches)", () => {
    assert.equal(deriveShortFormFromName("Dr Test Faculty"), "DTF");
    assert.equal(deriveShortFormFromName("Md Tajbin Jahan"), "MTJ");
  });

  it("caps at four letters", () => {
    assert.equal(
      deriveShortFormFromName("One Two Three Four Five"),
      "OTTF",
    );
  });

  it("fewer than two letters derives nothing", () => {
    assert.equal(deriveShortFormFromName("Madonna"), null);
    assert.equal(deriveShortFormFromName(""), null);
    assert.equal(deriveShortFormFromName("   "), null);
    assert.equal(deriveShortFormFromName(null), null);
    assert.equal(deriveShortFormFromName(undefined), null);
    assert.equal(deriveShortFormFromName("123 456"), null);
  });
});
