/**
 * Day navigation for the faculty routine (Phase 2C, PDF p. 3).
 *
 * The PDF shows ONE day at a time with `<< Today >>` navigation —
 * week grouping was dropped in the Phase 1 reconciliation. These are
 * pure, local-date helpers (no timezone guessing: every date is a
 * plain `YYYY-MM-DD` calendar day, parsed in local time, formatted
 * en-GB). The academic week runs Sunday–Thursday; Friday and
 * Saturday are honest empty days, never skipped by navigation.
 */

export const ACADEMIC_DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday"] as const;

export const DAY_NAMES = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Strict `YYYY-MM-DD` parse in local time; null when malformed or impossible (e.g. 2026-02-30). */
export function parseLocalDate(iso: string): Date | null {
  const m = ISO_RE.exec(iso.trim());
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (
    d.getFullYear() !== Number(m[1]) ||
    d.getMonth() !== Number(m[2]) - 1 ||
    d.getDate() !== Number(m[3])
  ) {
    return null;
  }
  return d;
}

export function toIsoDate(d: Date): string {
  const y = d.getFullYear();
  const mo = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${mo}-${day}`;
}

/** Today's calendar day, local time. */
export function todayIso(): string {
  return toIsoDate(new Date());
}

/** Day of week for an ISO date: 0 = Sunday … 6 = Saturday; null when the date is invalid. */
export function dayOfWeek(iso: string): number | null {
  const d = parseLocalDate(iso);
  return d ? d.getDay() : null;
}

/** True for Sunday–Thursday; Friday/Saturday have no classes. */
export function isAcademicDay(iso: string): boolean {
  const dow = dayOfWeek(iso);
  return dow !== null && dow <= 4;
}

/** Move one calendar day at a time; navigation never skips Fri/Sat — they render as empty days. */
export function shiftDay(iso: string, deltaDays: number): string {
  const d = parseLocalDate(iso);
  if (!d) return todayIso();
  d.setDate(d.getDate() + deltaDays);
  return toIsoDate(d);
}

/** "Monday, 7 December 2026" (en-GB). Falls back to the raw value for an invalid date. */
export function formatDayDate(iso: string): string {
  const d = parseLocalDate(iso);
  if (!d) return iso;
  return new Intl.DateTimeFormat("en-GB", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  }).format(d);
}

/** "7 Dec 2026" (en-GB) — for version/published lines. */
export function formatShortDate(iso: string): string {
  const d = parseLocalDate(iso);
  if (!d) return iso;
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(d);
}
