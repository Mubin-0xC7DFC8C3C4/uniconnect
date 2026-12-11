/**
 * Applications search clause (pure, dependency-free).
 *
 * The review queue searches name, student ID, email and department with
 * one query string. Student IDs are stored NORMALISED (registration
 * strips dashes/spaces: 232999111) while an admin naturally searches
 * the dashed form printed on the ID card (232-999-111) — so a search
 * on the raw query alone never matches the student ID. The clause
 * therefore carries TWO parameters: the raw `%q%` for the text columns
 * (and the legacy dashed stored ID), and the normalised
 * `%normalizeStudentId(q)%` matched against the SQL-side normalised
 * student_id column (the same replace chain the result matcher uses).
 *
 * Pure and importable in the plain test runner: `review.server.ts`
 * cannot be imported there (it uses the `@/` alias), so the clause
 * lives here and `scopeWhere` calls it.
 */

import { normalizeStudentId } from "../registration/normalize-student-id.ts";

export interface ReviewSearchClause {
  condition: string;
  params: string[];
}

/**
 * Build the search clause for query `q`, with the first new parameter
 * at 1-based position `start` (the caller pushes `params` after the
 * params it already has). Returns null when `q` is blank.
 */
export function reviewSearchClause(q: string, start: number): ReviewSearchClause | null {
  const raw = q.trim();
  if (!raw) return null;
  const p = start;
  const pn = start + 1;
  return {
    condition:
      `(sp.full_name ilike $${p} or sp.student_id ilike $${p} ` +
      `or sp.personal_email ilike $${p} or sp.department ilike $${p} ` +
      `or replace(replace(upper(btrim(sp.student_id)), '-', ''), ' ', '') like $${pn})`,
    params: [`%${raw}%`, `%${normalizeStudentId(raw)}%`],
  };
}
