/**
 * Derive the academic session (and semester) from a PDF's header.
 *
 * Owner ruling 2026-12-11: the academic session is NOT a manual
 * selector. The session (and related academic data) must be fetched
 * from inside the PDF — the routine PDF and the result PDF both carry
 * it. Upload/extraction derives the session from the PDF content and
 * find-or-creates the `academic_sessions` row; publishing uses that
 * derived session. A PDF that does not contain an unambiguous session
 * is an EXTRACTION ERROR — never a fallback to a selector.
 *
 * Pure, dependency-free: the extractors hand these functions the
 * header values they already parsed, and the admin servers call them
 * inside the extraction job (whose catch marks the upload `failed`
 * with the message). Every failure is a thrown Error with a
 * plain-language reason the admin can act on.
 */

export type AcademicTerm = "Autumn" | "Spring" | "Summer";

export interface DerivedSession {
  term: AcademicTerm;
  year: number;
  /** Display name, e.g. "Autumn 2026" — also the academic_sessions.name. */
  name: string;
}

export interface DerivedSemester {
  /** As printed, e.g. "3rd year 1st term" — the semesters.name. */
  name: string;
  yearNo: number | null;
  termNo: number | null;
}

function isTerm(value: string): value is AcademicTerm {
  return value === "Autumn" || value === "Spring" || value === "Summer";
}

/**
 * Validate a term/year pair into a session. Throws when the term is
 * not one of Autumn/Spring/Summer or the year is not a plausible
 * four-digit year (2000–2100). The `found` text is what the header
 * actually stated, so the error names the gap.
 */
export function deriveSession(
  term: string | null | undefined,
  year: string | number | null | undefined,
): DerivedSession {
  const t = (term ?? "").trim();
  const y = typeof year === "number" ? year : Number(String(year ?? "").trim());
  if (!isTerm(t)) {
    throw new Error(
      `Could not determine the academic session from this PDF — the header states no term (Autumn, Spring or Summer)${t ? ` (found "${t}")` : ""}. ` +
        `Upload a PDF whose header states the session, for example "Autumn 2026".`,
    );
  }
  if (!Number.isInteger(y) || y < 2000 || y > 2100) {
    throw new Error(
      `Could not determine the academic session from this PDF — the header states no usable year for ${t}${typeof year === "string" && year.trim() ? ` (found "${year.trim()}")` : ""}. ` +
        `Upload a PDF whose header states the session, for example "Autumn 2026".`,
    );
  }
  return { term: t, year: y, name: `${t} ${y}` };
}

const EXAMINATION_RE = /^(Autumn|Spring|Summer)(?:\s+Term\s+Final\s+Examination\s*-\s*|\s+)(\d{4})$/;
const YEAR_TERM_RE = /^(\d+)(?:st|nd|rd|th)\s+year\s+(\d+)(?:st|nd|rd|th)\s+term$/i;

/**
 * Derive the session + semester from a result PDF header
 * (`ResultHeader`: `examination` like "Autumn Term Final Examination -
 * 2026", `yearTerm` like "3rd year 1st term").
 *
 * The session comes from the EXAMINATION alone: it states the term
 * the exam was held in, which is the session the results belong to.
 * The header's `academicYear` is deliberately NOT a session source —
 * on the real Spring 2026 sheet it prints "Spring 2024" (the batch's
 * academic year, not the examination's session), so treating it as a
 * session would derive the wrong session. A missing examination (or a
 * missing semester, `yearTerm`) fails extraction: publishing results
 * requires both.
 */
export function deriveSessionFromResultHeader(header: {
  examination: string | null;
  academicYear: string | null;
  yearTerm: string | null;
}): { session: DerivedSession; semester: DerivedSemester } {
  const fromExamination = header.examination
    ? EXAMINATION_RE.exec(header.examination.trim())
    : null;
  if (!fromExamination) {
    throw new Error(
      `Could not determine the academic session from this result PDF — the header states no examination ` +
        `(for example "Autumn Term Final Examination - 2026"). ` +
        `Upload a result PDF whose header states the examination.`,
    );
  }
  const session = deriveSession(fromExamination[1], fromExamination[2]);
  const yearTerm = (header.yearTerm ?? "").trim();
  if (!yearTerm) {
    throw new Error(
      `Could not determine the semester from this result PDF — the header states no year and term ` +
        `(for example "3rd year 1st term"). Upload a result PDF whose header states the semester.`,
    );
  }
  const m = YEAR_TERM_RE.exec(yearTerm);
  return {
    session,
    semester: {
      name: yearTerm,
      yearNo: m ? Number(m[1]) : null,
      termNo: m ? Number(m[2]) : null,
    },
  };
}
