/**
 * Pure display helpers for the faculty pages (owner fix package
 * 2026-12-16). No React, no fetching — every rule here is unit
 * tested in `faculty-attendance-dashboard.test.ts`.
 *
 * - Student IDs print hyphenated (232115310 → 232-115-310).
 * - A course name never prints twice: routine-seeded courses often
 *   carry the same short-form placeholder as both code and title
 *   ("DBMS" / "DBMS", "Web+Project Lab" / "Web+Project Lab"), so
 *   headings and cards show it once. A real code + title pair shows
 *   code first, then the name.
 * - Attendance day check: does the faculty member's weekly routine
 *   have a class on the selected date, and when is the next one?
 */

/** 9-digit student IDs print as XXX-XXX-XXX; anything else is left exactly as stored. */
export function formatStudentId(id: string | null | undefined): string {
  const value = (id ?? "").trim();
  if (/^\d{9}$/.test(value)) {
    return `${value.slice(0, 3)}-${value.slice(3, 6)}-${value.slice(6)}`;
  }
  return value;
}

const normalizeName = (value: string | null | undefined): string =>
  (value ?? "").trim().replace(/\s+/g, " ");

const sameName = (a: string, b: string): boolean =>
  a.toLowerCase().replace(/[^a-z0-9]/g, "") ===
  b.toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * One-line course heading: "CSE-300 · Web+Project Lab" when code and
 * title are genuinely different, the name once when they are the
 * same placeholder (or one side is missing).
 */
export function courseHeading(
  courseCode: string | null | undefined,
  courseTitle: string | null | undefined,
): string {
  const code = normalizeName(courseCode);
  const title = normalizeName(courseTitle);
  if (code && title && !sameName(code, title)) return `${code} · ${title}`;
  return title || code;
}

/**
 * Two-line course card: line 1 is the course code, line 2 the name.
 * When there is no distinct code (missing, or code == title
 * placeholder) the name shows once and `secondary` is null.
 */
export function courseCardLines(
  courseCode: string | null | undefined,
  courseTitle: string | null | undefined,
): { primary: string; secondary: string | null } {
  const code = normalizeName(courseCode);
  const title = normalizeName(courseTitle);
  if (code && title && !sameName(code, title)) {
    return { primary: code, secondary: title };
  }
  return { primary: title || code, secondary: null };
}

/** Keep the first row per student — a roster must list each student once. */
export function dedupeStudentsByRef<T extends { studentRef: string }>(
  rows: readonly T[],
): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const row of rows) {
    if (seen.has(row.studentRef)) continue;
    seen.add(row.studentRef);
    out.push(row);
  }
  return out;
}

/** One weekly class slot, as the dashboard/routine APIs return it. */
export interface WeeklyClassSlot {
  /** 0 = Sunday … 4 = Thursday (5/6 never occur in the routine). */
  dayOfWeek: number;
  startTime: string;
  endTime?: string | null;
  courseCode?: string | null;
  courseTitle?: string | null;
  batch?: string | null;
  section?: string | null;
  room?: string | null;
}

export interface AttendanceDayCheck<T extends WeeklyClassSlot> {
  /** 0 = Sunday … 6 = Saturday for the selected date. */
  dayOfWeek: number;
  hasClass: boolean;
  /** Classes scheduled on the selected date's weekday, earliest first. */
  classes: T[];
  /** First class strictly after the selected date (within the next 7 days), or null. */
  next: { date: string; dayOfWeek: number; slot: T } | null;
}

const DAY_MS = 86_400_000;

function parseIsoUtc(iso: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const d = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso
    ? null
    : d;
}

/**
 * Check a selected date against the weekly routine pattern.
 * The pattern repeats every week, so Friday/Saturday (and any
 * weekday with no slot) honestly report no class, and `next`
 * walks forward up to 7 days to the following scheduled class.
 * An unparseable date reports no class and no next class; callers
 * only pass validated `YYYY-MM-DD` values.
 */
export function attendanceDayCheck<T extends WeeklyClassSlot>(
  pattern: readonly T[],
  isoDate: string,
): AttendanceDayCheck<T> {
  const date = parseIsoUtc(isoDate);
  if (!date) return { dayOfWeek: -1, hasClass: false, classes: [], next: null };
  const byDay = new Map<number, T[]>();
  for (const slot of pattern) {
    const list = byDay.get(slot.dayOfWeek) ?? [];
    list.push(slot);
    byDay.set(slot.dayOfWeek, list);
  }
  for (const list of byDay.values()) {
    list.sort((a, b) => a.startTime.localeCompare(b.startTime));
  }
  const dayOfWeek = date.getUTCDay();
  const classes = byDay.get(dayOfWeek) ?? [];
  let next: AttendanceDayCheck<T>["next"] = null;
  for (let offset = 1; offset <= 7 && !next; offset += 1) {
    const candidate = new Date(date.getTime() + offset * DAY_MS);
    const slots = byDay.get(candidate.getUTCDay()) ?? [];
    if (slots.length > 0) {
      next = {
        date: candidate.toISOString().slice(0, 10),
        dayOfWeek: candidate.getUTCDay(),
        slot: slots[0],
      };
    }
  }
  return { dayOfWeek, hasClass: classes.length > 0, classes, next };
}
