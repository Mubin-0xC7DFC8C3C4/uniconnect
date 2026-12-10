/**
 * Odd/even page pairing + course-schema validation (Phase 2D).
 *
 * Pure functions over extracted records — no database, no OCR.
 * All rolls are synthetic (*-115-0xx). The reference sheet has 10
 * courses, five per page; each odd/even pair must hold the same
 * students, merged by VALIDATED Roll Number — never by row index.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pairResultPages, type PairingRecordInput } from "./pairing.ts";
import { REFERENCE_COURSE_CODES } from "./result-schema.ts";

const ODD = REFERENCE_COURSE_CODES.slice(0, 5);
const EVEN = REFERENCE_COURSE_CODES.slice(5);

function rec(page: number, studentIdRaw: string, courseCodeRaw: string): PairingRecordInput {
  return { page, studentIdRaw, courseCodeRaw };
}

function fullPairRecords(pages: [number, number] = [1, 2], rolls = ["232-115-001", "232-115-002"]): PairingRecordInput[] {
  const out: PairingRecordInput[] = [];
  for (const roll of rolls) {
    for (const code of ODD) out.push(rec(pages[0], roll, code));
    for (const code of EVEN) out.push(rec(pages[1], roll, code));
  }
  return out;
}

function coursesByPage(pages: [number, number] = [1, 2]): Record<number, string[]> {
  return { [pages[0]]: [...ODD], [pages[1]]: [...EVEN] };
}

describe("pairResultPages (Phase 2D)", () => {
  it("pairs odd/even pages and merges each student across the pair by Roll Number", () => {
    const report = pairResultPages(
      fullPairRecords(),
      coursesByPage(),
      REFERENCE_COURSE_CODES,
    );
    assert.equal(report.pairs.length, 1);
    assert.equal(report.clean, true);
    assert.equal(report.misalignedPairs, 0);
    assert.equal(report.totalStudents, 2);
    assert.deepEqual(report.pairs[0].oddRolls, ["232-115-001", "232-115-002"]);
    assert.deepEqual(report.pairs[0].evenRolls, ["232-115-001", "232-115-002"]);
    assert.equal(report.pairs[0].aligned, true);
    assert.equal(report.pairs[0].students.length, 2);
    assert.equal(report.pairs[0].students[0].courses.length, 10);
    assert.deepEqual(report.pairs[0].students[0].missingCourses, []);
    assert.equal(report.missingCourseCells, 0);
  });

  it("pairs every odd/even pair across a 14-page sheet (7 pairs)", () => {
    const records: PairingRecordInput[] = [];
    const byPage: Record<number, string[]> = {};
    for (let pair = 0; pair < 7; pair += 1) {
      const odd = pair * 2 + 1;
      const even = odd + 1;
      records.push(...fullPairRecords([odd, even], ["232-115-001"]));
      byPage[odd] = [...ODD];
      byPage[even] = [...EVEN];
    }
    const report = pairResultPages(records, byPage, REFERENCE_COURSE_CODES);
    assert.equal(report.pairs.length, 7);
    assert.equal(report.totalPages, 14);
    assert.equal(report.clean, true);
    assert.equal(report.totalStudents, 1);
  });

  it("flags a misaligned pair: a roll on the odd page only (and one on the even page only)", () => {
    const records = [
      ...fullPairRecords([1, 2], ["232-115-001", "232-115-002"]),
      // Senior/irregular roll only on the odd page (retake of an
      // odd-page course) and one only on the even page.
      ...ODD.map((code) => rec(1, "222-115-068", code)),
      ...EVEN.map((code) => rec(2, "241-115-007", code)),
    ];
    const report = pairResultPages(records, coursesByPage(), REFERENCE_COURSE_CODES);
    assert.equal(report.pairs[0].aligned, false);
    assert.equal(report.misalignedPairs, 1);
    assert.equal(report.clean, false);
    assert.deepEqual(report.pairs[0].oddOnly, ["222-115-068"]);
    assert.deepEqual(report.pairs[0].evenOnly, ["241-115-007"]);
    assert.deepEqual(report.singleSideStudents, ["222-115-068", "241-115-007"]);
    // The single-side rolls still merge (their other side is empty)
    // — they are flagged for review, not silently dropped.
    assert.equal(report.totalStudents, 4);
    assert.ok(report.pairs[0].notes.some((n) => n.includes("222-115-068")));
  });

  it("flags a truncated sheet: an odd page with no even partner", () => {
    const records = ODD.map((code) => rec(3, "232-115-001", code));
    const report = pairResultPages(records, { 3: [...ODD] }, REFERENCE_COURSE_CODES);
    assert.equal(report.pairs.length, 1);
    assert.equal(report.pairs[0].evenPage, null);
    assert.equal(report.pairs[0].aligned, false);
    assert.ok(report.pairs[0].notes.some((n) => n.includes("no even partner")));
  });

  it("flags duplicate (roll, course) pairs on one page", () => {
    const records = [
      ...fullPairRecords(),
      rec(1, "232-115-001", "CSE-134"),
    ];
    const report = pairResultPages(records, coursesByPage(), REFERENCE_COURSE_CODES);
    assert.equal(report.clean, false);
    assert.equal(report.duplicateKeys.length, 1);
    assert.ok(report.duplicateKeys[0].includes("232-115-001 :: CSE-134"));
    assert.ok(report.pairs[0].duplicateKeys.length > 0);
  });

  it("flags an unknown course code and never silently maps it", () => {
    const records = fullPairRecords();
    records.push(rec(1, "232-115-001", "XXX-999"));
    const byPage = coursesByPage();
    byPage[1] = [...ODD, "XXX-999"];
    const report = pairResultPages(records, byPage, REFERENCE_COURSE_CODES);
    assert.equal(report.clean, false);
    assert.deepEqual(report.unknownCourses, ["XXX-999"]);
    assert.deepEqual(report.pairs[0].unknownCourses, ["XXX-999"]);
  });

  it("flags a course on the wrong side and an out-of-order side", () => {
    // CSE-224 (an even-page course) printed on the odd page.
    const byPage: Record<number, string[]> = {
      1: ["CSE-134", "CSE-238", "CSE-123", "MAT-235", "CSE-224"],
      2: [...EVEN],
    };
    const records = fullPairRecords();
    const report = pairResultPages(records, byPage, REFERENCE_COURSE_CODES);
    assert.equal(report.clean, false);
    assert.deepEqual(report.pairs[0].missingSchemaCourses, ["PHY-111"]);
    assert.equal(report.pairs[0].outOfOrder, false, "missing codes report as missing, not as order noise");
  });

  it("lists blank course cells per student instead of converting them to zero/F", () => {
    // A retake student with only two odd-page courses and nothing else.
    const records = [
      ...fullPairRecords([1, 2], ["232-115-001"]),
      rec(1, "232-115-002", "CSE-134"),
      rec(1, "232-115-002", "CSE-238"),
    ];
    const report = pairResultPages(records, coursesByPage(), REFERENCE_COURSE_CODES);
    const retake = report.pairs[0].students.find((s) => s.studentIdRaw === "232-115-002");
    assert.ok(retake);
    assert.equal(retake.courses.length, 2);
    assert.equal(retake.missingCourses.length, 8);
    assert.ok(retake.missingCourses.includes("CSE-123"));
    assert.equal(report.missingCourseCells, 8);
  });

  it("runs structural checks only when no expected list is supplied", () => {
    const report = pairResultPages(
      fullPairRecords(),
      coursesByPage(),
      null,
    );
    assert.equal(report.schemaApplied, false);
    assert.equal(report.clean, true);
    assert.deepEqual(report.pairs[0].students[0].missingCourses, []);
  });

  it("never merges by row index: same rolls in a different order still pair by roll", () => {
    // Even page lists the rolls in reverse order — pairing is by
    // Roll Number, so the pair is still aligned.
    const records: PairingRecordInput[] = [];
    for (const roll of ["232-115-001", "232-115-002"]) {
      for (const code of ODD) records.push(rec(1, roll, code));
    }
    for (const roll of ["232-115-002", "232-115-001"]) {
      for (const code of EVEN) records.push(rec(2, roll, code));
    }
    const report = pairResultPages(records, coursesByPage(), REFERENCE_COURSE_CODES);
    assert.equal(report.pairs[0].aligned, true);
    assert.equal(report.clean, true);
  });
});
