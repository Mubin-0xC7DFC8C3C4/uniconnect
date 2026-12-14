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

import {
  claimableInitials,
  resolveInitialHolder,
  shortFormCandidates,
} from "./short-form.ts";

describe("shortFormCandidates (variant matching, 2026-12-13)", () => {
  it("two-word names try both the 2-letter and the last-letter 3-letter form", () => {
    // Owner example: Tajbin Jahan is TJ, but the routine may print
    // TJN (first letters + last letter of JahaN).
    assert.deepEqual(shortFormCandidates("Tajbin Jahan", "TJ"), ["TJ", "TJN"]);
    assert.deepEqual(shortFormCandidates("Tajbin Jahan", null), ["TJ", "TJN"]);
  });

  it("three-word names keep the 3-letter first-letters form", () => {
    assert.deepEqual(shortFormCandidates("Golam Mostofa Nayem", "GMN"), ["GMN"]);
  });

  it("prefix words are also tried stripped (Md. Ariful Islam -> MAI, AI, AIM)", () => {
    assert.deepEqual(shortFormCandidates("Md. Ariful Islam", "MAI"), [
      "MAI",
      "AI",
      "AIM",
    ]);
    assert.deepEqual(shortFormCandidates("Dr. Tajbin Jahan", null), [
      "DTJ",
      "TJ",
      "TJN",
    ]);
  });

  it("a name word that merely starts like a prefix is not stripped", () => {
    // "Mostofa" is a name, not the prefix "Mst".
    assert.deepEqual(shortFormCandidates("Mostofa Kamal", null), ["MK", "MKL"]);
  });

  it("four-or-more-word names also try the first three initials", () => {
    assert.deepEqual(
      shortFormCandidates("One Two Three Four Five", "OTTF"),
      ["OTTF", "OTT"],
    );
  });

  it("an admin-set short form is authoritative on its own", () => {
    // Stored differs from the derivation: the admin chose it, so
    // variant matching must not second-guess it.
    assert.deepEqual(shortFormCandidates("Tajbin Jahan", "TJN"), ["TJN"]);
    assert.deepEqual(shortFormCandidates("Tajbin Jahan", "XYZ"), ["XYZ"]);
  });

  it("a one-word name derives nothing; only an admin-set value matches", () => {
    assert.deepEqual(shortFormCandidates("Itteswaf", null), []);
    assert.deepEqual(shortFormCandidates("Itteswaf", "IT"), ["IT"]);
  });
});

describe("claimableInitials / resolveInitialHolder (sole-holder guard)", () => {
  const tajbin = { userId: "u1", fullName: "Tajbin Jahan", storedShortForm: "TJ" };
  const golam = {
    userId: "u2",
    fullName: "Golam Mostofa Nayem",
    storedShortForm: "GMN",
  };

  it("TJ and TJN both resolve to Tajbin Jahan", () => {
    assert.equal(resolveInitialHolder("TJ", [tajbin, golam]), "u1");
    assert.equal(resolveInitialHolder("TJN", [tajbin, golam]), "u1");
    assert.equal(resolveInitialHolder("GMN", [tajbin, golam]), "u2");
    assert.deepEqual(claimableInitials("u1", [tajbin, golam]), ["TJ", "TJN"]);
  });

  it("an initial two approved faculty could claim is claimed by neither", () => {
    // Tanvir Jaman also derives TJ/TJN variants (TJ, TJN).
    const tanvir = {
      userId: "u3",
      fullName: "Tanvir Jaman",
      storedShortForm: "TJ",
    };
    assert.equal(resolveInitialHolder("TJ", [tajbin, tanvir]), null);
    assert.equal(resolveInitialHolder("TJN", [tajbin, tanvir]), null);
    assert.deepEqual(claimableInitials("u1", [tajbin, tanvir]), []);
    assert.deepEqual(claimableInitials("u3", [tajbin, tanvir]), []);
  });

  it("a variant collision blocks only the colliding form", () => {
    // Tasnim Jahan Nila derives TJN as her primary; Tajbin's TJN
    // variant collides, but TJ stays claimable by Tajbin alone.
    const tasnim = {
      userId: "u4",
      fullName: "Tasnim Jahan Nila",
      storedShortForm: "TJN",
    };
    assert.deepEqual(claimableInitials("u1", [tajbin, tasnim]), ["TJ"]);
    assert.equal(resolveInitialHolder("TJN", [tajbin, tasnim]), null);
    assert.equal(resolveInitialHolder("TJ", [tajbin, tasnim]), "u1");
  });

  it("unknown initials resolve to nobody", () => {
    assert.equal(resolveInitialHolder("ZZZ", [tajbin, golam]), null);
    assert.equal(resolveInitialHolder("", [tajbin, golam]), null);
  });
});
