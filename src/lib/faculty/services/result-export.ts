/**
 * Faculty results `.xlsx` export (Phase 2E).
 *
 * `GET /faculty/sections/:id/results.xlsx` — ONE workbook for the
 * anchor section course's batch + section, ONE SHEET PER COURSE
 * (PDF p. 4; the single top-level Download button). Aggregate-only:
 * the sheets are built from the SAME aggregation as the results page
 * (`getMyFacultyResults` — published records of students ENROLLED
 * in the caller's linked offerings, latest attempt per student), so
 * the workbook and the page can never disagree. No per-student rows,
 * no student names or IDs anywhere in the file.
 *
 * Authorization: the anchor course goes through
 * `requireOwnedSectionCourse` (forged id → 404, another faculty
 * member's course → 403, pending/suspended → refused), and the
 * summaries are then filtered to offerings in the anchor's own
 * batch + section — a faculty member with courses in two sections
 * gets one workbook per section, never the other section's courses.
 */
import type { Principal } from "../adapters/interfaces.ts";
import type { Deps } from "./context.ts";
import { requireOwnedSectionCourse } from "./guards.ts";
import { getMyFacultyResults } from "./result-summary.ts";
import { buildResultsWorkbook, resultsFilename } from "./xlsx.ts";

export interface ResultsXlsx {
  filename: string;
  buffer: Buffer;
}

export async function getResultsXlsx(
  deps: Deps,
  p: Principal | null,
  courseId: string,
): Promise<ResultsXlsx> {
  const { course } = await requireOwnedSectionCourse(deps, p, courseId);
  const results = await getMyFacultyResults(deps, p);

  // Offerings of the anchor course's own batch + section only.
  const inScope = await deps.db.all<{ id: string }>(
    `SELECT id FROM course_offerings WHERE batch_id = ? AND section_id = ?`,
    [course.batchRef, course.sectionRef],
  );
  const inScopeIds = new Set(inScope.map((r) => String(r.id)));
  const summaries = results.summaries.filter((s) => inScopeIds.has(s.offeringId));

  const buffer = await buildResultsWorkbook(summaries);
  const date = deps.clock.now().toISOString().slice(0, 10);
  return {
    filename: resultsFilename(course.batchLabel, course.sectionLabel, date),
    buffer,
  };
}
