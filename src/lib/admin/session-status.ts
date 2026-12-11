/**
 * Session status display (D5).
 *
 * The stored value is lowercase — `draft`, `upcoming`, `active` or
 * `closed` (migration 0038 added `draft`) — but the Admin reads it as
 * "Draft", "Upcoming", "Active" or "Closed" in the Sessions list and
 * the edit form. The display conversion never changes what is stored:
 * the edit form normalises the value back to lowercase before saving,
 * so typing "Active" saves `active`.
 */

const SESSION_STATUS_LABELS: Record<string, string> = {
  draft: "Draft",
  upcoming: "Upcoming",
  active: "Active",
  closed: "Closed",
};

/** Readable session status for the Sessions list and the edit form. */
export function displaySessionStatus(status: string | null | undefined): string {
  if (status === null || status === undefined) return "—";
  const trimmed = status.trim();
  if (trimmed === "") return "—";
  const known = SESSION_STATUS_LABELS[trimmed.toLowerCase()];
  if (known) return known;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

/** Normalise a status typed in the edit form back to the stored lowercase value. */
export function normalizeSessionStatus(value: string): string {
  return value.trim().toLowerCase();
}
