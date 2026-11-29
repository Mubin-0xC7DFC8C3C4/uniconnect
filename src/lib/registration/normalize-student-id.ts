/**
 * Student ID normalisation (pure, dependency-free).
 *
 * Moved here from the deleted `src/lib/verification/verify-id.server.ts`
 * (2026-11-29 registration-workflow redesign — Gemini removed from the
 * product). The only remaining user of this helper is the registration
 * flow (`./register.server.ts`), which normalises the student ID before
 * the duplicate check and the insert; the DB also enforces a
 * case-insensitive unique index on `upper(btrim(student_id))`.
 */

/** Normalise a student ID: trim, uppercase, strip spaces and hyphens. */
export function normalizeStudentId(value: string | null | undefined): string {
  return (value ?? "").trim().toUpperCase().replace(/[\s-]/g, "");
}
