/**
 * Session/semester derivation from PDF headers (owner ruling 2026-12-11).
 *
 * The session must come from inside the PDF — never a manual selector.
 * A PDF without an unambiguous session is an extraction error.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  deriveSession,
  deriveSessionFromResultHeader,
} from "./session-from-pdf.ts";

describe("deriveSession", () => {
  it("derives Autumn 2026 from the routine header values", () => {
    assert.deepEqual(deriveSession("Autumn", "2026"), {
      term: "Autumn",
      year: 2026,
      name: "Autumn 2026",
    });
  });

  it("accepts Spring and Summer, and a numeric year", () => {
    assert.deepEqual(deriveSession("Spring", 2027), {
      term: "Spring",
      year: 2027,
      name: "Spring 2027",
    });
    assert.equal(deriveSession("Summer", "2026").name, "Summer 2026");
  });

  it("trims whitespace around the term and year", () => {
    assert.equal(deriveSession(" Autumn ", " 2026 ").name, "Autumn 2026");
  });

  it("throws when the header states no term", () => {
    assert.throws(() => deriveSession(null, "2026"), /states no term/);
    assert.throws(() => deriveSession("Fall", "2026"), /states no term/);
  });

  it("throws when the header states no usable year", () => {
    assert.throws(() => deriveSession("Autumn", null), /no usable year/);
    assert.throws(() => deriveSession("Autumn", "twenty"), /no usable year/);
    assert.throws(() => deriveSession("Autumn", "1999"), /no usable year/);
    assert.throws(() => deriveSession("Autumn", "2101"), /no usable year/);
  });
});

describe("deriveSessionFromResultHeader", () => {
  it("derives the session from the examination and the semester from yearTerm", () => {
    const out = deriveSessionFromResultHeader({
      examination: "Autumn Term Final Examination - 2026",
      academicYear: "Autumn 2026",
      yearTerm: "3rd year 1st term",
    });
    assert.deepEqual(out.session, { term: "Autumn", year: 2026, name: "Autumn 2026" });
    assert.deepEqual(out.semester, { name: "3rd year 1st term", yearNo: 3, termNo: 1 });
  });

  it("the examination wins over a different academic year (real sheet: exam Spring 2026, academic year Spring 2024)", () => {
    // The header's academic year is the batch's academic year, not
    // the examination's session — it must never override the exam.
    const out = deriveSessionFromResultHeader({
      examination: "Spring Term Final Examination - 2026",
      academicYear: "Spring 2024",
      yearTerm: "3rd year 1st term",
    });
    assert.deepEqual(out.session, { term: "Spring", year: 2026, name: "Spring 2026" });
  });

  it("accepts the short examination form (term + year only)", () => {
    const out = deriveSessionFromResultHeader({
      examination: "Spring 2026",
      academicYear: "2026",
      yearTerm: "1st year 2nd term",
    });
    assert.deepEqual(out.session, { term: "Spring", year: 2026, name: "Spring 2026" });
    assert.deepEqual(out.semester, { name: "1st year 2nd term", yearNo: 1, termNo: 2 });
  });

  it("throws when the header states no examination (an academic year alone is not a session)", () => {
    assert.throws(
      () =>
        deriveSessionFromResultHeader({
          examination: null,
          academicYear: "Spring 2026",
          yearTerm: "3rd year 1st term",
        }),
      /states no examination/,
    );
    assert.throws(
      () =>
        deriveSessionFromResultHeader({
          examination: null,
          academicYear: null,
          yearTerm: "3rd year 1st term",
        }),
      /states no examination/,
    );
  });

  it("throws when the semester (yearTerm) is missing", () => {
    assert.throws(
      () =>
        deriveSessionFromResultHeader({
          examination: "Autumn Term Final Examination - 2026",
          academicYear: "Autumn 2026",
          yearTerm: null,
        }),
      /no year and term/,
    );
  });

  it("keeps a non-standard semester name with null year/term numbers", () => {
    const out = deriveSessionFromResultHeader({
      examination: "Autumn Term Final Examination - 2026",
      academicYear: "Autumn 2026",
      yearTerm: "Final",
    });
    assert.deepEqual(out.semester, { name: "Final", yearNo: null, termNo: null });
  });
});
