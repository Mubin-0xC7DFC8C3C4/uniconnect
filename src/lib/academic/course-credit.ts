/**
 * Course credit classification (owner rule 2026-12-12): lab courses
 * carry credit 1.5, theory courses credit 3.
 *
 * Auto-seeded courses (routine short forms and result official
 * codes) get their credit from this classification at creation time
 * instead of staying null, so CGPA is complete without the Admin
 * hand-setting every credit. The Admin can still edit any course's
 * credit afterwards in Academic management; auto-seeding and the
 * 0049 backfill never overwrite a non-null (Admin-set) credit.
 *
 * Detection rule, in order:
 * 1. Lab in name — the title contains "Lab" (or "Laboratory") as a
 *    whole word, case-insensitive (routine short forms print like
 *    "MP&I Lab", "OS Lab"; official titles like "Data Structure
 *    Lab") → lab, credit 1.5.
 * 2. Even partner — an official code (`^[A-Z]{2,4}-\d{3}$`) with an
 *    even number whose odd partner (same prefix, number − 1) has
 *    the same normalized title is the lab of the pair (the result
 *    sheet prints e.g. CSE-223 and CSE-224 both as "Database
 *    Management System" with no Lab word) → lab, credit 1.5.
 *    Title normalization for the partner comparison is
 *    case/whitespace-insensitive and strips one trailing
 *    "Theory"/"Lab"/"Laboratory" word, so the pair is recognised
 *    whether or not the sheet prints those suffixes.
 * 3. Everything else → theory, credit 3.
 *
 * The partner check needs context: callers pass the courses they
 * already know about (the batch being seeded); the result seeder
 * additionally looks the partner up in the database. Migration
 * 0049 mirrors this rule in SQL for the one-time backfill of
 * already-seeded courses — keep the two in step.
 */

export const LAB_CREDIT = 1.5;
export const THEORY_CREDIT = 3;

export type CourseKind = "lab" | "theory";

export interface CourseCreditClassification {
  kind: CourseKind;
  credit: number;
  reason: "lab-in-name" | "even-partner" | "theory-default";
}

export interface ClassifiableCourse {
  code: string;
  title: string;
}

const LAB_WORD_RE = /\b(lab|laboratory)\b/i;
const OFFICIAL_CODE_RE = /^([A-Z]{2,4})-(\d{3})$/;

/** True when the title contains Lab/Laboratory as a whole word. */
export function hasLabWord(title: string): boolean {
  return LAB_WORD_RE.test(title);
}

/**
 * Title form used only for the even/odd partner comparison:
 * lower-cased, whitespace collapsed, one trailing
 * Theory/Lab/Laboratory word stripped.
 */
export function normalizeTitleForPartner(title: string): string {
  return title
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\s+(theory|lab|laboratory)$/, "");
}

/** Parse an official course code into prefix + number, else null. */
export function parseOfficialCode(
  code: string,
): { prefix: string; number: number } | null {
  const match = OFFICIAL_CODE_RE.exec(code.trim().toUpperCase());
  if (!match) return null;
  return { prefix: match[1], number: Number(match[2]) };
}

/** The odd partner code of an even official code, else null. */
export function oddPartnerCode(code: string): string | null {
  const parsed = parseOfficialCode(code);
  if (!parsed || parsed.number % 2 !== 0) return null;
  return `${parsed.prefix}-${String(parsed.number - 1).padStart(3, "0")}`;
}

/**
 * Classify one course by the owner credit rule. `knownCourses` is
 * the caller's context for the even-partner check (the batch being
 * seeded and/or courses already in the database); the course itself
 * may be included and is ignored as its own partner.
 */
export function classifyCourseCredit(
  course: ClassifiableCourse,
  knownCourses: ClassifiableCourse[] = [],
): CourseCreditClassification {
  if (hasLabWord(course.title)) {
    return { kind: "lab", credit: LAB_CREDIT, reason: "lab-in-name" };
  }
  const partnerCode = oddPartnerCode(course.code);
  if (partnerCode) {
    const normalized = normalizeTitleForPartner(course.title);
    const partner = knownCourses.find(
      (known) =>
        known.code.trim().toUpperCase() === partnerCode &&
        normalizeTitleForPartner(known.title) === normalized,
    );
    if (partner) {
      return { kind: "lab", credit: LAB_CREDIT, reason: "even-partner" };
    }
  }
  return { kind: "theory", credit: THEORY_CREDIT, reason: "theory-default" };
}
