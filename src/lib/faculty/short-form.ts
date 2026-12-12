/**
 * Faculty short form derived from name initials (owner directive
 * 2026-12-12, superseding Q-002 "verified-only, never derived").
 *
 * Faculty give NO short form at sign-up. The system derives it from
 * the faculty member's full name — the first letter of each word,
 * upper-cased ("Tajbin Jahan" → "TJ"; a three-word name gives three
 * letters, matching the routine's TAM/SAS style) — and their
 * classes are auto-fetched from the published routine by matching
 * those initials to the routine's teacher initials. The admin sees
 * the derived value at approval and edits it there only to fix a
 * mismatch with the routine or a duplicate; an admin-set value is
 * never overwritten by derivation or backfill.
 *
 * Derivation rule (exact):
 * - Split the name on whitespace; extra spaces are ignored.
 * - Each word contributes its first alphabetic letter, upper-cased
 *   ("Md." → M, "(Dr.)" → D, "Al-Amin" → A). A word with no letter
 *   contributes nothing.
 * - Prefixes such as Md./Dr. count as ordinary words ("Dr Test
 *   Faculty" → "DTF") — the simplest consistent rule; when the
 *   routine prints something else, the admin corrects it at
 *   approval.
 * - At most 4 letters are kept (routine initials are 2–4 letters,
 *   see FACULTY_SHORT_FORM_RE in services/linking.ts).
 * - Fewer than 2 letters (e.g. a one-word name) derives nothing:
 *   the short form stays NULL for the admin to set manually.
 *
 * Migration 0050 mirrors this rule in SQL for the one-time backfill
 * of empty short forms — keep the two in step.
 */

export function deriveShortFormFromName(
  fullName: string | null | undefined,
): string | null {
  if (!fullName) return null;
  const letters: string[] = [];
  for (const word of fullName.trim().split(/\s+/)) {
    const letter = word.match(/[A-Za-z]/)?.[0];
    if (letter) letters.push(letter.toUpperCase());
    if (letters.length === 4) break;
  }
  if (letters.length < 2) return null;
  return letters.join("");
}
