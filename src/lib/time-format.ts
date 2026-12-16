/**
 * Shared 12-hour clock display formatting (owner directive
 * 2026-12-16).
 *
 * Stored routine times stay in 24-hour `HH:MM` form for sorting,
 * matching, and database keys. Every user-facing surface converts
 * at render time through these helpers: 13:00 → 1:00 PM,
 * 12:00 → 12:00 PM, 00:30 → 12:30 AM.
 */

const TIME_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;

function parseClock(value: string | null | undefined): {
  hour: number;
  minute: number;
} | null {
  if (!value) return null;
  const match = TIME_RE.exec(value.trim());
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = match[3] === undefined ? 0 : Number(match[3]);
  if (hour > 23 || minute > 59 || second > 59) return null;
  return { hour, minute };
}

function clockLabel(hour: number, minute: number): string {
  const suffix = hour >= 12 ? "PM" : "AM";
  const displayHour = hour % 12 || 12;
  return `${displayHour}:${String(minute).padStart(2, "0")} ${suffix}`;
}

/**
 * Format a stored `HH:MM` (or `HH:MM:SS`) time for display.
 * Unrecognised values are returned trimmed and unchanged rather
 * than being hidden or guessed.
 */
export function formatTime12h(value: string | null | undefined): string {
  const parsed = parseClock(value);
  if (!parsed) return (value ?? "").trim();
  return clockLabel(parsed.hour, parsed.minute);
}

/** Format a stored start/end pair, e.g. "1:00 PM–2:30 PM". */
export function formatTimeRange12h(
  start: string | null | undefined,
  end?: string | null | undefined,
): string {
  const startLabel = formatTime12h(start);
  const endLabel = formatTime12h(end);
  if (!startLabel) return endLabel;
  if (!endLabel) return startLabel;
  return `${startLabel}–${endLabel}`;
}

/** Format a Date's local clock time in 12-hour form. */
export function formatDateClock12h(date: Date): string {
  if (Number.isNaN(date.getTime())) return "";
  return clockLabel(date.getHours(), date.getMinutes());
}

/**
 * Format an ISO/date-time value as a local date plus 12-hour time,
 * for timestamps that were previously locale-dependent. Invalid
 * values are returned unchanged.
 */
export function formatDateTime12h(
  value: string | Date | null | undefined,
): string {
  if (!value) return "";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const dateLabel = new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(date);
  return `${dateLabel}, ${formatDateClock12h(date)}`;
}
