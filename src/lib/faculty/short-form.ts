/**
 * Faculty short form derived from name initials (owner directive
 * 2026-12-12, superseding Q-002 "verified-only, never derived";
 * variant matching added 2026-12-13).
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
 *
 * Variant matching (owner directive 2026-12-13): routine short
 * forms are usually 3 letters, but a two-word name may be printed
 * with the last letter of the last word appended ("Tajbin Jahan"
 * → "TJN", from JahaN), and some are only 2 letters ("TJ").
 * Matching therefore tries a candidate set per faculty member —
 * if one form does not match the routine initial, the next is
 * checked — instead of a single derived value. See
 * `shortFormCandidates`.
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

/**
 * Leading name words the routine often drops when printing a
 * teacher initial ("Md. Ariful Islam" printed as "AI"/"AIM", not
 * "MAI"). Matched as whole words, letters only, case-insensitive —
 * "Mostofa" is a name, not the prefix "Mst", and never matches.
 */
const PREFIX_WORDS = new Set([
  "md",
  "mohammad",
  "mohammed",
  "muhammad",
  "mst",
  "dr",
]);

interface NameWord {
  /** First alphabetic letter, upper-cased. */
  first: string;
  /** Last alphabetic letter, upper-cased. */
  last: string;
  /** Letters-only lower-case form, for prefix detection. */
  normalized: string;
}

function nameWords(fullName: string | null | undefined): NameWord[] {
  if (!fullName) return [];
  const words: NameWord[] = [];
  for (const raw of fullName.trim().split(/\s+/)) {
    const letters = raw.match(/[A-Za-z]/g);
    if (!letters || letters.length === 0) continue;
    words.push({
      first: letters[0].toUpperCase(),
      last: letters[letters.length - 1].toUpperCase(),
      normalized: letters.join("").toLowerCase(),
    });
  }
  return words;
}

/** Candidate initials for one word list, in priority order. */
function candidatesForWords(words: NameWord[]): string[] {
  if (words.length < 2) return [];
  const out: string[] = [];
  const push = (value: string) => {
    if (value.length >= 2 && value.length <= 4 && !out.includes(value)) {
      out.push(value);
    }
  };
  // (a) First letter of each word, capped at 4 — the stored
  // derivation ("Golam Mostofa Nayem" → "GMN", "Tajbin Jahan" → "TJ").
  push(words.slice(0, 4).map((w) => w.first).join(""));
  // (b) Two-word names: first letters + last letter of the last
  // word, the routine's 3-letter form ("Tajbin Jahan" → "TJN").
  if (words.length === 2) {
    push(words[0].first + words[1].first + words[1].last);
  }
  // (d) Four-or-more-word names: first three words' initials, the
  // routine's usual 3-letter form.
  if (words.length >= 4) {
    push(words.slice(0, 3).map((w) => w.first).join(""));
  }
  return out;
}

/**
 * Every routine initial that may belong to this faculty member, in
 * priority order (owner directive 2026-12-13).
 *
 * - An admin-set short form (a stored value that differs from the
 *   name derivation) is authoritative on its own: the admin chose
 *   it to fix a mismatch or a duplicate, so variant matching must
 *   not second-guess it. It is never overwritten.
 * - Otherwise (stored value is the derivation, or none is stored)
 *   the candidate set is derived from the name: first-letters form,
 *   the two-word last-letter form, prefix-stripped forms
 *   ("Md. Ariful Islam" → "MAI", "AI", "AIM"), and the
 *   first-three-words form for long names.
 * - A one-word name derives nothing: only a stored (admin-set)
 *   value can match.
 */
export function shortFormCandidates(
  fullName: string | null | undefined,
  storedShortForm: string | null | undefined,
): string[] {
  const stored =
    typeof storedShortForm === "string" && storedShortForm.trim() !== ""
      ? storedShortForm.trim().toUpperCase()
      : null;
  const derived = deriveShortFormFromName(fullName);
  if (stored && stored !== derived) return [stored];

  const words = nameWords(fullName);
  const out: string[] = [];
  const pushAll = (values: string[]) => {
    for (const value of values) {
      if (!out.includes(value)) out.push(value);
    }
  };
  if (stored) pushAll([stored]);
  pushAll(candidatesForWords(words));
  // (c) Prefix-stripped variants: drop leading Md./Dr./Mst.-style
  // words the routine often omits, then apply the same rules.
  let stripped = words;
  while (stripped.length > 2 && PREFIX_WORDS.has(stripped[0].normalized)) {
    stripped = stripped.slice(1);
  }
  if (stripped.length !== words.length) {
    pushAll(candidatesForWords(stripped));
  }
  return out;
}

/** One approved faculty member, for candidate-set resolution. */
export interface ApprovedFacultyInitials {
  userId: string;
  fullName: string | null;
  /** Effective stored short form (host profile first, module fallback). */
  storedShortForm: string | null;
}

/**
 * The initials this faculty member may claim from the routine:
 * their candidates that NO other approved faculty member could
 * also claim via any candidate (sole-approved-holder guard,
 * extended across variant forms 2026-12-13). When two approved
 * faculty could claim the same routine initial, neither claims
 * those classes until the admin resolves it — a shared initial
 * must never show one teacher another teacher's classes.
 */
export function claimableInitials(
  userId: string,
  approved: ApprovedFacultyInitials[],
): string[] {
  const holdersByInitial = new Map<string, Set<string>>();
  let mine: string[] = [];
  for (const faculty of approved) {
    const candidates = shortFormCandidates(
      faculty.fullName,
      faculty.storedShortForm,
    );
    if (faculty.userId === userId) mine = candidates;
    for (const candidate of candidates) {
      const holders = holdersByInitial.get(candidate) ?? new Set<string>();
      holders.add(faculty.userId);
      holdersByInitial.set(candidate, holders);
    }
  }
  return mine.filter((candidate) => {
    const holders = holdersByInitial.get(candidate);
    return holders !== undefined && holders.size === 1 && holders.has(userId);
  });
}

/**
 * Resolve a routine teacher initial to the approved faculty member
 * who may claim it: exactly one approved holder across all
 * candidate forms, else null (unknown or ambiguous — the class is
 * simply not linked yet, never guessed).
 */
export function resolveInitialHolder(
  initial: string,
  approved: ApprovedFacultyInitials[],
): string | null {
  const wanted = initial.trim().toUpperCase();
  if (!wanted) return null;
  const holders = approved.filter((faculty) =>
    shortFormCandidates(faculty.fullName, faculty.storedShortForm).includes(
      wanted,
    ),
  );
  return holders.length === 1 ? holders[0].userId : null;
}
