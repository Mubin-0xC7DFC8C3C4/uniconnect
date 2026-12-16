/**
 * Display label for an academic session.
 *
 * Session names are normally already complete display names (for
 * example, "Autumn 2026"), while the catalogue also carries the
 * separate term and year fields. Rendering all three therefore
 * duplicated the session ("Autumn 2026 · Autumn 2026"). This
 * helper adds only the parts that are not already present in the
 * name, so every session renders once without losing information
 * when a stored name is incomplete.
 */
export interface SessionLabelParts {
  name: string;
  term: string;
  year: number;
}

function normalized(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function containsToken(haystack: string, needle: string): boolean {
  const wanted = normalized(needle);
  return wanted !== "" && ` ${normalized(haystack)} `.includes(` ${wanted} `);
}

export function sessionLabel(session: SessionLabelParts): string {
  const name = session.name.trim().replace(/\s+/g, " ");
  const term = session.term.trim().replace(/\s+/g, " ");
  const year = Number.isFinite(session.year) ? String(session.year) : "";
  const termYear = [term, year].filter(Boolean).join(" ");

  if (!name) return termYear;
  if (!termYear) return name;
  if (normalized(name) === normalized(termYear)) return name;
  if (normalized(name) === normalized(term)) return termYear;
  if (normalized(name).endsWith(` ${normalized(termYear)}`)) return name;

  const hasTerm = containsToken(name, term);
  const hasYear = containsToken(name, year);
  if (hasTerm && hasYear) return name;
  if (hasTerm && year) return `${name} · ${year}`;
  if (hasYear && term) return `${name} · ${term}`;
  return `${name} · ${termYear}`;
}
