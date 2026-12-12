/**
 * Odd/even page pairing for Result PDFs (Phase 2D).
 *
 * The reference sheet prints each student's results across a PAIR of
 * pages: the odd page holds the first five courses, the even page the
 * remaining five, and the SAME students appear on both pages (24 +
 * 24 + 24 + 24 + 24 + 24 + 22 = 166 student records across 7 pairs).
 * Pages are therefore never trusted independently: each pair is
 * checked as a unit, and students are merged across the pair by
 * VALIDATED Roll Number — NEVER by row index alone (a row shift on
 * one page would otherwise silently attach another student's grades).
 *
 * What is checked per pair (pure functions over extracted records —
 * no database, no OCR):
 * - roll-set alignment: the odd and even pages must list the same
 *   roll numbers. Rolls on one side only are reported (`oddOnly` /
 *   `evenOnly`) for Admin review — a retake/irregular student may
 *   legitimately appear on one side only, so a difference is a
 *   review flag, not an automatic rejection; the pair is `aligned`
 *   only when the sets are equal.
 * - duplicate identities: the same (roll, course) twice on one page
 *   is a duplicate that blocks publication (the matcher flags it
 *   too; the pairing report surfaces it before matching).
 * - course schema: when an expected course list is supplied (the
 *   reference 10 for the Spring 2026 sheet — applied only when the
 *   header identifies that examination), the pair's courses must be
 *   exactly those 10, odd pages holding the first five in order and
 *   even pages the last five in order. Unknown codes are flagged,
 *   never silently mapped; a code on the wrong side or out of order
 *   is flagged. Without an expected list only structural checks run,
 *   so other semesters' sheets are not false-blocked by this list.
 * - missing course cells: for each student in a schema-matched pair,
 *   the courses of the 10 with no record — a blank cell stays blank
 *   (the student may not have taken that course); the report lists
 *   the gap so Admin can tell "not taken" from "not extracted".
 *
 * A failed parse must not damage previously published results: this
 * module only REPORTS. Publication is partial (only `matched`
 * records publish) and still goes through the pair gate in
 * `publishResultsImpl`.
 */
import {
  REFERENCE_COURSE_CODES,
  REFERENCE_EVEN_PAGE_CODES,
  REFERENCE_ODD_PAGE_CODES,
} from "./result-schema.ts";

export interface PairingRecordInput {
  page: number;
  studentIdRaw: string;
  courseCodeRaw: string;
}

export interface MergedStudentCourse {
  courseCode: string;
  page: number;
}

export interface MergedStudent {
  studentIdRaw: string;
  /** Courses with a record for this student in this pair, in schema order. */
  courses: MergedStudentCourse[];
  /** Expected courses with no record for this student (blank cells). */
  missingCourses: string[];
}

export interface PagePairReport {
  oddPage: number;
  /** Null when the odd page has no even partner (truncated sheet). */
  evenPage: number | null;
  oddRolls: string[];
  evenRolls: string[];
  commonRolls: string[];
  oddOnly: string[];
  evenOnly: string[];
  /** (roll, course) pairs appearing twice on one page. */
  duplicateKeys: string[];
  /** True only when both pages list exactly the same rolls. */
  aligned: boolean;
  coursesOdd: string[];
  coursesEven: string[];
  /** Course codes in this pair that are not on the expected list. */
  unknownCourses: string[];
  /** Expected courses absent from this pair. */
  missingSchemaCourses: string[];
  /** True when a side's courses are not the expected side in order. */
  outOfOrder: boolean;
  students: MergedStudent[];
  /** Total blank (missing) course cells across the pair's students. */
  missingCourseCells: number;
  notes: string[];
}

export interface PairingReport {
  pairs: PagePairReport[];
  totalPages: number;
  pairedPages: number;
  misalignedPairs: number;
  totalStudents: number;
  /** Rolls appearing on exactly one side of their pair. */
  singleSideStudents: string[];
  duplicateKeys: string[];
  unknownCourses: string[];
  missingCourseCells: number;
  /** True when the expected course list was applied to this report. */
  schemaApplied: boolean;
  /** True when every pair is aligned and no schema issue was found. */
  clean: boolean;
}

function sortedUnique(values: string[]): string[] {
  return [...new Set(values)].sort();
}

function codesInOrder(actual: string[], expected: string[]): boolean {
  if (actual.length !== expected.length) return false;
  return actual.every((c, i) => c === expected[i]);
}

/**
 * Pair extracted records by page. `coursesByPage` maps page number to
 * the course codes the extractor read from that page's header (fall
 * back: the distinct codes of the page's records). `expectedCourses`
 * is the reference 10 in order, or null for structural checks only.
 */
export function pairResultPages(
  records: PairingRecordInput[],
  coursesByPage: Record<number, string[]>,
  expectedCourses: string[] | null,
): PairingReport {
  const byPage = new Map<number, PairingRecordInput[]>();
  for (const r of records) {
    const list = byPage.get(r.page) ?? [];
    list.push(r);
    byPage.set(r.page, list);
  }
  const pages = [...byPage.keys()].sort((a, b) => a - b);
  const expected = expectedCourses ?? REFERENCE_COURSE_CODES;
  const schemaApplied = expectedCourses !== null;
  const oddExpected = schemaApplied ? expected.slice(0, 5) : REFERENCE_ODD_PAGE_CODES;
  const evenExpected = schemaApplied ? expected.slice(5) : REFERENCE_EVEN_PAGE_CODES;

  const pairs: PagePairReport[] = [];
  const seenPairStarts = new Set<number>();
  for (const page of pages) {
    if (page % 2 === 0) continue; // even pages join the pair started by the previous odd page
    if (seenPairStarts.has(page)) continue;
    seenPairStarts.add(page);
    const evenPage = pages.includes(page + 1) ? page + 1 : null;
    const oddRecs = byPage.get(page) ?? [];
    const evenRecs = evenPage === null ? [] : (byPage.get(evenPage) ?? []);
    const oddRolls = sortedUnique(oddRecs.map((r) => r.studentIdRaw));
    const evenRolls = sortedUnique(evenRecs.map((r) => r.studentIdRaw));
    const oddSet = new Set(oddRolls);
    const evenSet = new Set(evenRolls);
    const commonRolls = oddRolls.filter((r) => evenSet.has(r));
    const oddOnly = oddRolls.filter((r) => !evenSet.has(r));
    const evenOnly = evenRolls.filter((r) => !oddSet.has(r));

    const duplicateKeys: string[] = [];
    for (const [label, recs] of [
      ["odd", oddRecs],
      ["even", evenRecs],
    ] as const) {
      const seen = new Map<string, number>();
      for (const r of recs) {
        const key = `${r.studentIdRaw} :: ${r.courseCodeRaw}`;
        seen.set(key, (seen.get(key) ?? 0) + 1);
      }
      for (const [key, n] of seen) {
        if (n > 1) duplicateKeys.push(`${label} page ${label === "odd" ? page : evenPage}: ${key} (×${n})`);
      }
    }

    const coursesOdd =
      coursesByPage[page] ?? sortedUnique(oddRecs.map((r) => r.courseCodeRaw));
    const coursesEven =
      evenPage === null
        ? []
        : (coursesByPage[evenPage] ?? sortedUnique(evenRecs.map((r) => r.courseCodeRaw)));
    const pairCodes = [...coursesOdd, ...coursesEven];
    const unknownCourses = schemaApplied
      ? sortedUnique(pairCodes.filter((c) => !expected.includes(c)))
      : [];
    const missingSchemaCourses = schemaApplied
      ? expected.filter((c) => !pairCodes.includes(c))
      : [];
    // Order is only meaningful when the pair actually holds the
    // expected sides; a pair with unknown/missing codes reports those
    // instead of a second, noisier order flag.
    const outOfOrder =
      schemaApplied &&
      unknownCourses.length === 0 &&
      missingSchemaCourses.length === 0 &&
      (!codesInOrder(coursesOdd, oddExpected) || !codesInOrder(coursesEven, evenExpected));

    // Merge students across the pair by Roll Number. A roll on one
    // side only still merges (its other side is simply empty) — the
    // oddOnly/evenOnly lists above are what flag it for review.
    const perStudent = new Map<string, MergedStudentCourse[]>();
    for (const r of [...oddRecs, ...evenRecs]) {
      const list = perStudent.get(r.studentIdRaw) ?? [];
      if (!list.some((c) => c.courseCode === r.courseCodeRaw)) {
        list.push({ courseCode: r.courseCodeRaw, page: r.page });
      }
      perStudent.set(r.studentIdRaw, list);
    }
    const students: MergedStudent[] = [...perStudent.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([studentIdRaw, courses]) => {
        const ordered = [...courses].sort(
          (a, b) => expected.indexOf(a.courseCode) - expected.indexOf(b.courseCode),
        );
        const present = new Set(courses.map((c) => c.courseCode));
        const missingCourses = schemaApplied
          ? expected.filter((c) => !present.has(c))
          : [];
        return { studentIdRaw, courses: ordered, missingCourses };
      });
    const missingCourseCells = students.reduce(
      (n, s) => n + s.missingCourses.length,
      0,
    );

    const notes: string[] = [];
    if (evenPage === null) notes.push(`odd page ${page} has no even partner page`);
    if (oddOnly.length > 0)
      notes.push(`${oddOnly.length} roll(s) appear only on odd page ${page}: ${oddOnly.join(", ")}`);
    if (evenOnly.length > 0)
      notes.push(`${evenOnly.length} roll(s) appear only on even page ${evenPage}: ${evenOnly.join(", ")}`);
    if (duplicateKeys.length > 0) notes.push(`duplicate (roll, course) pairs: ${duplicateKeys.join("; ")}`);
    if (unknownCourses.length > 0) notes.push(`unknown course code(s): ${unknownCourses.join(", ")}`);
    if (missingSchemaCourses.length > 0) notes.push(`expected course(s) missing from this pair: ${missingSchemaCourses.join(", ")}`);
    if (outOfOrder) notes.push("course order on one side does not match the expected order");

    pairs.push({
      oddPage: page,
      evenPage,
      oddRolls,
      evenRolls,
      commonRolls,
      oddOnly,
      evenOnly,
      duplicateKeys,
      aligned: oddOnly.length === 0 && evenOnly.length === 0 && evenPage !== null,
      coursesOdd,
      coursesEven,
      unknownCourses,
      missingSchemaCourses,
      outOfOrder,
      students,
      missingCourseCells,
      notes,
    });
  }

  // An even page with no preceding odd page (page 1 missing or the
  // extractor started mid-document) is a pair of its own, flagged.
  for (const page of pages) {
    if (page % 2 === 1) continue;
    if (pages.includes(page - 1)) continue;
    const recs = byPage.get(page) ?? [];
    const rolls = sortedUnique(recs.map((r) => r.studentIdRaw));
    pairs.push({
      oddPage: page - 1,
      evenPage: page,
      oddRolls: [],
      evenRolls: rolls,
      commonRolls: [],
      oddOnly: [],
      evenOnly: rolls,
      duplicateKeys: [],
      aligned: false,
      coursesOdd: [],
      coursesEven: coursesByPage[page] ?? sortedUnique(recs.map((r) => r.courseCodeRaw)),
      unknownCourses: [],
      missingSchemaCourses: [],
      outOfOrder: false,
      students: rolls.map((studentIdRaw) => ({
        studentIdRaw,
        courses: [],
        missingCourses: [],
      })),
      missingCourseCells: 0,
      notes: [`even page ${page} has no odd partner page`],
    });
  }
  pairs.sort((a, b) => a.oddPage - b.oddPage);

  const allStudents = new Set<string>();
  for (const p of pairs) {
    for (const r of [...p.oddRolls, ...p.evenRolls]) allStudents.add(r);
  }
  const singleSideStudents = sortedUnique(
    pairs.flatMap((p) => [...p.oddOnly, ...p.evenOnly]),
  );
  const duplicateKeys = sortedUnique(pairs.flatMap((p) => p.duplicateKeys));
  const unknownCourses = sortedUnique(pairs.flatMap((p) => p.unknownCourses));
  const missingCourseCells = pairs.reduce((n, p) => n + p.missingCourseCells, 0);
  const misalignedPairs = pairs.filter((p) => !p.aligned).length;
  return {
    pairs,
    totalPages: pages.length,
    pairedPages: pairs.length * 2,
    misalignedPairs,
    totalStudents: allStudents.size,
    singleSideStudents,
    duplicateKeys,
    unknownCourses,
    missingCourseCells,
    schemaApplied,
    clean:
      misalignedPairs === 0 &&
      duplicateKeys.length === 0 &&
      unknownCourses.length === 0 &&
      pairs.every((p) => p.missingSchemaCourses.length === 0 && !p.outOfOrder),
  };
}
