/**
 * Course find-or-create for result auto-seeding (owner directive
 * 2026-12-12): when the Admin uploads a result PDF, the courses
 * printed on it are created automatically so records can match
 * without anyone pre-creating the academic structure by hand.
 *
 * Guard rails — auto-creation must never invent or overwrite data:
 * - The code must look like a real course code (`^[A-Z]{2,4}-\d{3}$`
 *   after upper-casing/trimming); anything else is refused and the
 *   record stays `invalid_course` for the Admin.
 * - On the reference examination (Spring 2026, 3rd Year 1st Term)
 *   ONLY the ten official codes may be created, with their official
 *   titles from `SPRING_2026_3Y1T_COURSES` — an OCR-misread code on
 *   that sheet (e.g. `CSE-999`) stays `invalid_course`, and a
 *   garbled printed title never replaces the official one.
 * - On any other sheet the printed title must be non-empty; a code
 *   with no title is refused rather than created with a made-up name.
 * - An existing course (matched by `upper(btrim(code))`) is returned
 *   as-is and NEVER overwritten — title, credit, short form and
 *   department the Admin configured stay exactly as they are.
 * - A created course carries the upper-cased code and the title,
 *   plus type + credit from the owner credit rule (2026-12-12: lab
 *   1.5, theory 3 — see `course-credit.ts`; on the reference sheet
 *   the official Lab/Theory type decides). Short form and
 *   department stay NULL. The Admin can edit the credit afterwards
 *   in Academic management; it is never overwritten by re-seeding.
 *
 * Server-only (uses the shared DbPort).
 */
import type { DbPort } from "../registration/register.server.ts";
import {
  REFERENCE_COURSE_CODES,
  SPRING_2026_3Y1T_COURSES,
} from "../results/result-schema.ts";
import {
  LAB_CREDIT,
  THEORY_CREDIT,
  classifyCourseCredit,
  normalizeTitleForPartner,
  oddPartnerCode,
  type ClassifiableCourse,
  type CourseKind,
} from "./course-credit.ts";

export const COURSE_CODE_RE = /^[A-Z]{2,4}-\d{3}$/;

export interface FoundCourse {
  id: string;
  code: string;
  title: string;
  credit: string | null;
  created: boolean;
}

export interface CourseSeedInput {
  code: string | null | undefined;
  title: string | null | undefined;
}

export interface CourseSeedOptions {
  /**
   * True when the sheet is the reference examination: only the ten
   * official codes may be created, with official titles.
   */
  referenceExamination?: boolean;
  /**
   * Courses the caller already knows about (the batch being seeded),
   * used as context for the even/odd partner credit check so a lab
   * is recognised even when its theory partner is created later in
   * the same batch.
   */
  knownCourses?: ClassifiableCourse[];
}

async function selectCourseByCode(
  db: DbPort,
  upperCode: string,
): Promise<{ id: string; code: string; title: string; credit: string | null } | null> {
  const rows = await db.query(
    `select id, code, title, credit from courses where upper(btrim(code)) = $1 limit 1`,
    [upperCode],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    id: String(row.id),
    code: String(row.code),
    title: String(row.title),
    credit: row.credit === null || row.credit === undefined ? null : String(row.credit),
  };
}

/**
 * Find the course for `code`, creating it from the printed title
 * when it does not exist yet and the guards above allow it.
 * Returns null when creation is refused (bad code shape, a
 * non-reference code on the reference sheet, or no printed title) —
 * the caller flags the record `invalid_course` for the Admin.
 */
export async function findOrCreateCourse(
  db: DbPort,
  input: CourseSeedInput,
  opts: CourseSeedOptions = {},
): Promise<FoundCourse | null> {
  const code = (input.code ?? "").trim().toUpperCase();
  if (!COURSE_CODE_RE.test(code)) return null;

  const existing = await selectCourseByCode(db, code);
  if (existing) return { ...existing, created: false };

  let title: string;
  let kind: CourseKind;
  if (opts.referenceExamination) {
    const official = SPRING_2026_3Y1T_COURSES.find((c) => c.code === code);
    if (!official || !REFERENCE_COURSE_CODES.includes(code)) return null;
    title = official.title;
    // The official Lab/Theory type is verified data and decides the
    // credit on the reference sheet.
    kind = official.type === "Lab" ? "lab" : "theory";
  } else {
    title = (input.title ?? "").replace(/\s+/g, " ").trim();
    if (!title) return null;
    kind = classifyCourseCredit({ code, title }, opts.knownCourses ?? []).kind;
    if (kind === "theory") {
      // The odd partner may already exist in the database (seeded by
      // an earlier page or upload) without being in this batch.
      const partnerCode = oddPartnerCode(code);
      if (partnerCode) {
        const partner = await selectCourseByCode(db, partnerCode);
        if (
          partner &&
          normalizeTitleForPartner(partner.title) ===
            normalizeTitleForPartner(title)
        ) {
          kind = "lab";
        }
      }
    }
  }
  const credit = kind === "lab" ? LAB_CREDIT : THEORY_CREDIT;

  // `on conflict (code) do nothing` covers a concurrent creation of
  // the same upper-cased code; the re-read then returns that row
  // (created: false). An existing row under a differently-cased code
  // was already found by the select above, so it is never duplicated
  // or overwritten.
  const inserted = await db.query(
    `insert into courses (code, title, short_form, credit, type, department_id)
     values ($1, $2, null, $3, $4, null)
     on conflict (code) do nothing
     returning id, code, title, credit`,
    [code, title, credit, kind],
  );
  const row = inserted[0];
  if (row) {
    return {
      id: String(row.id),
      code: String(row.code),
      title: String(row.title),
      credit: row.credit === null || row.credit === undefined ? null : String(row.credit),
      created: true,
    };
  }
  const raced = await selectCourseByCode(db, code);
  return raced ? { ...raced, created: false } : null;
}

/**
 * Seed every course printed on one page (de-duplicated by code).
 * Returns the courses that were newly created, so the caller can
 * audit them (`results.courses_auto_created`) and record them in
 * the extraction summary. Refused codes are reported too — their
 * records stay `invalid_course`.
 */
export async function findOrCreateCourses(
  db: DbPort,
  courses: CourseSeedInput[],
  opts: CourseSeedOptions = {},
): Promise<{ created: FoundCourse[]; refusedCodes: string[] }> {
  const created: FoundCourse[] = [];
  const refusedCodes: string[] = [];
  const seen = new Set<string>();
  // The whole batch is partner context for credit classification, so
  // an even lab is recognised even when its odd theory partner is
  // created later in the same batch.
  const knownCourses: ClassifiableCourse[] = courses
    .filter((course) => (course.code ?? "").trim() && (course.title ?? "").trim())
    .map((course) => ({
      code: (course.code ?? "").trim().toUpperCase(),
      title: (course.title ?? "").replace(/\s+/g, " ").trim(),
    }));
  for (const course of courses) {
    const code = (course.code ?? "").trim().toUpperCase();
    if (!code || seen.has(code)) continue;
    seen.add(code);
    const found = await findOrCreateCourse(db, course, {
      ...opts,
      knownCourses: [...knownCourses, ...(opts.knownCourses ?? [])],
    });
    if (!found) refusedCodes.push(code);
    else if (found.created) created.push(found);
  }
  return { created, refusedCodes };
}
