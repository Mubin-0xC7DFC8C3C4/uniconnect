/**
 * Owner credit rule (2026-12-12): lab courses credit 1.5, theory
 * courses credit 3. Detection: Lab/Laboratory as a whole word in
 * the title, else the even official code paired with an odd
 * same-title partner, else theory.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  classifyCourseCredit,
  hasLabWord,
  normalizeTitleForPartner,
  oddPartnerCode,
} from "./course-credit.ts";

describe("course credit classification (owner rule: lab 1.5, theory 3)", () => {
  it("Lab as a whole word in the name is a lab (routine short forms + official titles)", () => {
    for (const title of [
      "MP&I Lab",
      "OS Lab",
      "SP Lab",
      "Data Structure Lab",
      "Database Management System Lab",
      "Physics Laboratory",
      "lab",
      "LAB SESSION",
    ]) {
      const result = classifyCourseCredit({ code: title, title });
      assert.deepEqual(
        result,
        { kind: "lab", credit: 1.5, reason: "lab-in-name" },
        title,
      );
    }
  });

  it("Lab inside another word does not count", () => {
    assert.equal(hasLabWord("Elaborate Systems"), false);
    assert.equal(hasLabWord("Collaboration Tools"), false);
    assert.equal(
      classifyCourseCredit({ code: "ELAB", title: "ELAB" }).kind,
      "theory",
    );
  });

  it("even official code with an odd same-title partner is the lab", () => {
    // The result sheet prints both without a Lab/Theory suffix.
    const known = [
      { code: "CSE-223", title: "Database Management System" },
      { code: "CSE-224", title: "Database Management System" },
      { code: "CSE-237", title: "Microprocessor and Interfacing" },
      { code: "CSE-238", title: "Microprocessor and Interfacing" },
    ];
    assert.deepEqual(
      classifyCourseCredit({ code: "CSE-224", title: "Database Management System" }, known),
      { kind: "lab", credit: 1.5, reason: "even-partner" },
    );
    assert.deepEqual(
      classifyCourseCredit(
        { code: "CSE-238", title: "Microprocessor and Interfacing" },
        known,
      ),
      { kind: "lab", credit: 1.5, reason: "even-partner" },
    );
    // The odd partners themselves stay theory.
    assert.equal(
      classifyCourseCredit({ code: "CSE-223", title: "Database Management System" }, known)
        .kind,
      "theory",
    );
  });

  it("partner match ignores case, spacing and a trailing Theory/Lab word", () => {
    const known = [{ code: "cse-223", title: "Database  Management System Theory" }];
    assert.equal(
      classifyCourseCredit({ code: "CSE-224", title: "database management system" }, known)
        .reason,
      "even-partner",
    );
    assert.equal(
      normalizeTitleForPartner("  Database Management System Theory "),
      "database management system",
    );
    assert.equal(
      normalizeTitleForPartner("Database Management System Lab"),
      "database management system",
    );
    // A title that is only the suffix word keeps it (no leading space).
    assert.equal(normalizeTitleForPartner("Lab"), "lab");
  });

  it("even code without a same-title odd partner stays theory", () => {
    // Partner exists but a different title: not a pair.
    assert.equal(
      classifyCourseCredit({ code: "CSE-224", title: "Database Management System" }, [
        { code: "CSE-223", title: "Something Else" },
      ]).kind,
      "theory",
    );
    // No partner known at all.
    assert.equal(
      classifyCourseCredit({ code: "CSE-224", title: "Database Management System" }).kind,
      "theory",
    );
    // Different prefix is not a partner.
    assert.equal(
      classifyCourseCredit({ code: "CSE-224", title: "Database Management System" }, [
        { code: "MAT-223", title: "Database Management System" },
      ]).kind,
      "theory",
    );
    // The course is never its own partner.
    assert.equal(
      classifyCourseCredit({ code: "CSE-224", title: "Database Management System" }, [
        { code: "CSE-224", title: "Database Management System" },
      ]).kind,
      "theory",
    );
  });

  it("everything else is theory with credit 3", () => {
    for (const course of [
      { code: "AD&A", title: "AD&A" },
      { code: "CSE-123", title: "Basic Electrical Engineering" },
      { code: "MAT-235", title: "Numerical Methods" },
      { code: "PHY-111", title: "Physics" },
      { code: "PHY-123", title: "Physics II" },
      { code: "ENG", title: "ENG" },
    ]) {
      assert.deepEqual(
        classifyCourseCredit(course),
        { kind: "theory", credit: 3, reason: "theory-default" },
        course.code,
      );
    }
  });

  it("oddPartnerCode only fires for even official codes", () => {
    assert.equal(oddPartnerCode("CSE-224"), "CSE-223");
    assert.equal(oddPartnerCode(" cse-238 "), "CSE-237");
    assert.equal(oddPartnerCode("CSE-223"), null);
    assert.equal(oddPartnerCode("DBMS Lab"), null);
    assert.equal(oddPartnerCode("CSE224"), null);
  });
});
