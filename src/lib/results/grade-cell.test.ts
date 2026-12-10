/**
 * Grade-cell parsing repairs (Phase 2D).
 *
 * The printed LG/GP cells are OCR'd one cell at a time. Glyph
 * artifacts must be repaired ONLY when the repair is unambiguous,
 * and every repair is flagged `ambiguous` so Admin still reviews
 * it — an unparseable value is never silently corrected into a
 * grade, and a blank cell stays blank (null, never 0/F).
 * All fixtures are synthetic.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseGradeCell } from "./extract.server.ts";

describe("parseGradeCell repairs (Phase 2D)", () => {
  it("parses LG/GP order flips inside one cell (both tokens, flagged ambiguous)", () => {
    const flipped = parseGradeCell("A-3.5");
    assert.equal(flipped.letterGrade, "A-");
    assert.equal(flipped.gradePoint, "3.5");
    assert.equal(flipped.ambiguous, true);
    const flipped2 = parseGradeCell("3.25B+");
    assert.equal(flipped2.letterGrade, "B+");
    assert.equal(flipped2.gradePoint, "3.25");
    assert.equal(flipped2.ambiguous, true);
    const spaced = parseGradeCell("B+ 3.25");
    assert.equal(spaced.letterGrade, "B+");
    assert.equal(spaced.gradePoint, "3.25");
    assert.equal(spaced.ambiguous, true);
  });

  it("repairs a plus printed before the letter ('+ A' -> 'A+', flagged ambiguous)", () => {
    const fixed = parseGradeCell("+ A");
    assert.equal(fixed.letterGrade, "A+");
    assert.equal(fixed.ambiguous, true);
    const fixed2 = parseGradeCell("+B");
    assert.equal(fixed2.letterGrade, "B+");
    assert.equal(fixed2.ambiguous, true);
  });

  it("repairs a grade point with the decimal point lost ('325' -> 3.25, '25' -> 2.50, flagged ambiguous)", () => {
    assert.deepEqual(parseGradeCell("325"), {
      letterGrade: null,
      status: "regular",
      gradePoint: "3.25",
      ambiguous: true,
    });
    assert.equal(parseGradeCell("25").gradePoint, "2.50");
    assert.equal(parseGradeCell("25").ambiguous, true);
    assert.equal(parseGradeCell("375").gradePoint, "3.75");
    assert.equal(parseGradeCell("400").gradePoint, "4.00");
    assert.equal(parseGradeCell("200").gradePoint, "2.00");
    assert.equal(parseGradeCell("35").gradePoint, "3.50");
  });

  it("does NOT repair a digit string that is not a point on the scale", () => {
    const bad = parseGradeCell("999");
    assert.equal(bad.gradePoint, null);
    assert.equal(bad.letterGrade, null);
    assert.equal(bad.ambiguous, true);
    const bad2 = parseGradeCell("19");
    assert.equal(bad2.gradePoint, null);
    assert.equal(bad2.ambiguous, true);
  });

  it("keeps F*(R) and F*(S) distinct, including the '*(S)' glyph variants", () => {
    assert.deepEqual(parseGradeCell("F*(R)"), {
      letterGrade: "F",
      status: "retake",
      gradePoint: null,
      ambiguous: false,
    });
    assert.deepEqual(parseGradeCell("F*(S)"), {
      letterGrade: "F",
      status: "supplementary",
      gradePoint: null,
      ambiguous: false,
    });
    // "*(S)" with the digit misread as 5/8 is repaired but flagged.
    const s5 = parseGradeCell("F*(5)");
    assert.equal(s5.letterGrade, "F");
    assert.equal(s5.status, "supplementary");
    assert.equal(s5.ambiguous, true);
    // A bare "*(S)" with no letter cannot be assigned a grade.
    const bare = parseGradeCell("*(S)");
    assert.equal(bare.letterGrade, null);
    assert.equal(bare.ambiguous, true);
  });

  it("leaves blank cells blank (null, never 0/F) and unparseable text ambiguous", () => {
    assert.deepEqual(parseGradeCell(""), {
      letterGrade: null,
      status: "regular",
      gradePoint: null,
      ambiguous: false,
    });
    assert.deepEqual(parseGradeCell("   "), {
      letterGrade: null,
      status: "regular",
      gradePoint: null,
      ambiguous: false,
    });
    const junk = parseGradeCell("???");
    assert.equal(junk.letterGrade, null);
    assert.equal(junk.gradePoint, null);
    assert.equal(junk.ambiguous, true);
  });

  it("still parses clean grades without flagging them", () => {
    assert.deepEqual(parseGradeCell("A+"), {
      letterGrade: "A+",
      status: "regular",
      gradePoint: null,
      ambiguous: false,
    });
    assert.deepEqual(parseGradeCell("3.75"), {
      letterGrade: null,
      status: "regular",
      gradePoint: "3.75",
      ambiguous: false,
    });
  });
});
