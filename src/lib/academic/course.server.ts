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
 * - A created course carries only what the sheet proves: the
 *   upper-cased code and the title. Credit, short form and
 *   department stay NULL (the result sheet prints no credits or
 *   GPA/CGPA — the Admin sets credits, CGPA is calculated on the
 *   standard 4.00 scale over known-credit courses).
 *
 * Server-only (uses the shared DbPort).
 */
import type { DbPort } from "../registration/register.server.ts";
import {
  REFERENCE_COURSE_CODES,
  SPRING_2026_3Y1T_COURSES,
} from "../results/result-schema.ts";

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
  let type: "theory" | "lab" = "theory";
  if (opts.referenceExamination) {
    const official = SPRING_2026_3Y1T_COURSES.find((c) => c.code === code);
    if (!official || !REFERENCE_COURSE_CODES.includes(code)) return null;
    title = official.title;
    type = official.type === "Lab" ? "lab" : "theory";
  } else {
    title = (input.title ?? "").replace(/\s+/g, " ").trim();
    if (!title) return null;
  }

  // Insert only what the sheet proves. `on conflict (code) do
  // nothing` covers a concurrent creation of the same upper-cased
  // code; the re-read then returns that row (created: false). An
  // existing row under a differently-cased code was already found
  // by the select above, so it is never duplicated or overwritten.
  const inserted = await db.query(
    `insert into courses (code, title, short_form, credit, type, department_id)
     values ($1, $2, null, null, $3, null)
     on conflict (code) do nothing
     returning id, code, title, credit`,
    [code, title, type],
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
  for (const course of courses) {
    const code = (course.code ?? "").trim().toUpperCase();
    if (!code || seen.has(code)) continue;
    seen.add(code);
    const found = await findOrCreateCourse(db, course, opts);
    if (!found) refusedCodes.push(code);
    else if (found.created) created.push(found);
  }
  return { created, refusedCodes };
}
