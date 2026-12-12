/**
 * Result reference schema (Phase 2D).
 *
 * The reference document is the Spring Term Final Examination 2026
 * result sheet (3rd Year 1st Term, 60th Batch, B.Sc. Engineering in
 * CSE): 10 courses, five per page, odd pages holding courses 1–5 and
 * even pages holding courses 6–10. The sheet prints NO student names,
 * NO course credits, NO total credits, NO TGPA and NO CGPA — none of
 * those is fabricated here.
 *
 * The course list and the letter-grade → grade-point scale below are
 * the DOCUMENT's scale (what the printed LG/GP pairs must agree
 * with). It coincides with the owner-directed standard 4.00 CGPA
 * scale (2026-12-12, see `cgpa.server.ts`); the sheet itself
 * prints no GPA/CGPA and no credits, so CGPA is calculated and
 * labelled as such. A future
 * sheet printed under a different scale must supply its own expected
 * list to the pairing validator instead of this one.
 *
 * F*(R) (retake) and F*(S) (supplementary) are DISTINCT statuses:
 * both carry grade point 0, but they are never collapsed into one
 * bucket — the faculty distribution shows them separately.
 */

/** One course of the reference sheet, in printed order. */
export interface ReferenceCourse {
  code: string;
  title: string;
  type: "Theory" | "Lab";
}

export const SPRING_2026_3Y1T_COURSES: ReferenceCourse[] = [
  { code: "CSE-134", title: "Data Structure Lab", type: "Lab" },
  { code: "CSE-238", title: "Microprocessor and Interfacing Lab", type: "Lab" },
  { code: "CSE-123", title: "Basic Electrical Engineering", type: "Theory" },
  { code: "MAT-235", title: "Numerical Methods", type: "Theory" },
  { code: "PHY-111", title: "Physics", type: "Theory" },
  { code: "PHY-123", title: "Physics II", type: "Theory" },
  { code: "CSE-224", title: "Database Management System Lab", type: "Lab" },
  { code: "CSE-131", title: "Basic Electronics Engineering", type: "Theory" },
  { code: "CSE-237", title: "Microprocessor and Interfacing Theory", type: "Theory" },
  { code: "CSE-223", title: "Database Management System Theory", type: "Theory" },
];

export const REFERENCE_COURSE_CODES: string[] = SPRING_2026_3Y1T_COURSES.map(
  (c) => c.code,
);

/** Courses printed on odd pages (1, 3, 5, …) of the reference sheet. */
export const REFERENCE_ODD_PAGE_CODES: string[] = REFERENCE_COURSE_CODES.slice(0, 5);

/** Courses printed on even pages (2, 4, 6, …) of the reference sheet. */
export const REFERENCE_EVEN_PAGE_CODES: string[] = REFERENCE_COURSE_CODES.slice(5);

/** Letter grade → grade point, exactly as printed on the sheet. */
export const GRADE_POINT_BY_LETTER: Record<string, number> = {
  "A+": 4,
  A: 3.75,
  "A-": 3.5,
  "B+": 3.25,
  B: 3,
  "B-": 2.75,
  "C+": 2.5,
  C: 2.25,
  D: 2,
  F: 0,
};

/** Grade-distribution buckets, in the order the faculty page shows them. */
export const GRADE_DISTRIBUTION_ORDER: string[] = [
  "A+",
  "A",
  "A-",
  "B+",
  "B",
  "B-",
  "C+",
  "C",
  "D",
  "F*(R)",
  "F*(S)",
  // A plain F (first-attempt fail, no retake/supplementary marker)
  // is a real stored grade too — it gets its own bucket rather than
  // being folded into F*(R) or F*(S).
  "F",
];

/**
 * Display grade for one stored record. F is split by its status so
 * F*(R) and F*(S) never collapse; every other letter grade displays
 * as itself.
 */
export function displayGrade(
  letterGrade: string | null,
  status: "regular" | "retake" | "supplementary" | string,
): string | null {
  if (letterGrade === null) return null;
  if (letterGrade.toUpperCase() === "F") {
    if (status === "retake") return "F*(R)";
    if (status === "supplementary") return "F*(S)";
    return "F";
  }
  return letterGrade;
}

/**
 * Validate one printed LG/GP pair against the document scale.
 * Returns the expected point for the letter grade, or null when the
 * letter grade is not on the scale (the caller then flags the pair
 * as unknown rather than inventing a point).
 */
export function validateGradePair(
  letterGrade: string | null,
  gradePoint: number | null,
): { ok: boolean; expected: number | null; reason: string | null } {
  if (letterGrade === null || gradePoint === null) {
    return { ok: false, expected: null, reason: "letter grade or grade point is missing" };
  }
  const expected = GRADE_POINT_BY_LETTER[letterGrade.toUpperCase()];
  if (expected === undefined) {
    return { ok: false, expected: null, reason: `letter grade "${letterGrade}" is not on the reference scale` };
  }
  if (Number(gradePoint) !== expected) {
    return {
      ok: false,
      expected,
      reason: `letter grade ${letterGrade} expects grade point ${expected} but the sheet shows ${gradePoint}`,
    };
  }
  return { ok: true, expected, reason: null };
}

/** True when the header identifies the reference examination. */
export function isReferenceExamination(
  examination: string | null,
  yearTerm: string | null,
): boolean {
  return (
    (examination ?? "").trim().toLowerCase() ===
      "spring term final examination - 2026" &&
    (yearTerm ?? "").trim().toLowerCase() === "3rd year 1st term"
  );
}
