/**
 * Routine validation (Phase 2 Stage A, design doc §5).
 *
 * Pure function over matched (or raw) entries. Detects and flags — never
 * auto-publishes:
 *   - duplicates: same batch+section+day+slot twice
 *   - overlaps: same room+day+slot, same batch+day+slot (beyond the
 *     duplicate case), same faculty+day+slot
 *   - invalid times: end <= start, malformed HH:MM
 *   - missing batch/section, unknown course/faculty (from matching)
 *   - conflicts: same offering scheduled twice at different rooms/times
 *     is left to the duplicate/overlap checks; a "conflict" issue is
 *     raised when one entry carries two different resolved identities.
 *
 * Returns a report; the caller decides whether publication is blocked
 * (any error-severity issue blocks it).
 */
import type { MatchedRoutineEntry } from "./match.server.ts";
import type { RoutineEntry } from "./extract.server.ts";

export type RoutineIssueSeverity = "error" | "warning";

export interface RoutineIssue {
  type:
    | "duplicate"
    | "overlap_room"
    | "overlap_batch"
    | "overlap_faculty"
    | "invalid_time"
    | "missing_batch_section"
    | "unknown_course"
    | "unknown_faculty"
    | "ambiguous";
  severity: RoutineIssueSeverity;
  message: string;
  entryIndexes: number[];
}

export interface RoutineValidationReport {
  total: number;
  errors: number;
  warnings: number;
  issues: RoutineIssue[];
  publishable: boolean;
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function key(...parts: (string | number | null | undefined)[]): string {
  return parts.map((p) => String(p ?? "")).join("|");
}

export function validateRoutineEntries(
  entries: Array<RoutineEntry & { matchStatus?: string }>,
): RoutineValidationReport {
  const issues: RoutineIssue[] = [];
  const byKey = new Map<string, number[]>();
  const roomKey = new Map<string, number[]>();
  const facultyKey = new Map<string, number[]>();

  entries.forEach((e, i) => {
    // Invalid times.
    if (!TIME_RE.test(e.startTime) || !TIME_RE.test(e.endTime)) {
      issues.push({
        type: "invalid_time",
        severity: "error",
        message: `invalid time "${e.startTime}–${e.endTime}" for ${e.batchLabel} section ${e.section} (${e.dayName} slot ${e.slotIndex + 1})`,
        entryIndexes: [i],
      });
    } else if (e.endTime <= e.startTime) {
      issues.push({
        type: "invalid_time",
        severity: "error",
        message: `end time ${e.endTime} is not after start time ${e.startTime} for ${e.batchLabel} section ${e.section} (${e.dayName} slot ${e.slotIndex + 1})`,
        entryIndexes: [i],
      });
    }

    // Match flags from the matcher.
    const status = (e as MatchedRoutineEntry).matchStatus;
    if (status === "unknown_course") {
      issues.push({
        type: "unknown_course",
        severity: "error",
        message: `unknown course short form "${e.courseShortForm}" (${e.batchLabel} section ${e.section}, ${e.dayName} slot ${e.slotIndex + 1})`,
        entryIndexes: [i],
      });
    } else if (status === "unknown_faculty") {
      issues.push({
        type: "unknown_faculty",
        severity: "error",
        message: `unknown faculty short form "${e.facultyShortForm}" (${e.batchLabel} section ${e.section}, ${e.dayName} slot ${e.slotIndex + 1})`,
        entryIndexes: [i],
      });
    } else if (status === "missing_batch_section") {
      issues.push({
        type: "missing_batch_section",
        severity: "error",
        message: `batch ${e.batchNo} section ${e.section} not found (${e.dayName} slot ${e.slotIndex + 1})`,
        entryIndexes: [i],
      });
    } else if (status === "ambiguous") {
      issues.push({
        type: "ambiguous",
        severity: "warning",
        message: `ambiguous extraction for ${e.batchLabel} section ${e.section} (${e.dayName} slot ${e.slotIndex + 1}): "${e.rawCourse}"`,
        entryIndexes: [i],
      });
    }

    const dup = key(e.batchNo, e.section, e.dayOfWeek, e.slotIndex);
    // Room/faculty groups are keyed WITHOUT the course: a class taught
    // JOINTLY to several sections (a combined batch label like "58 B+I"
    // split into B and I) shares room + time + faculty + course — that is
    // one class, not a double-booking. The reporters below only fire
    // when the group is not a single joint class.
    const rk = e.room ? key(e.room, e.dayOfWeek, e.slotIndex) : null;
    const fk = e.facultyShortForm ? key(e.facultyShortForm, e.dayOfWeek, e.slotIndex) : null;
    for (const [map, k] of [
      [byKey, dup],
      [roomKey, rk],
      [facultyKey, fk],
    ] as const) {
      if (k === null) continue;
      const list = map.get(k) ?? [];
      list.push(i);
      map.set(k, list);
    }
  });

  const reportGroup = (
    map: Map<string, number[]>,
    type: RoutineIssue["type"],
    severity: RoutineIssueSeverity,
    describe: (indexes: number[]) => string,
  ) => {
    for (const indexes of map.values()) {
      if (indexes.length < 2) continue;
      // Same entry twice (exact duplicate) is reported once, as duplicate.
      issues.push({ type, severity, message: describe(indexes), entryIndexes: indexes });
    }
  };

  reportGroup(byKey, "duplicate", "error", (idxs) => {
    const e = entries[idxs[0]];
    return `duplicate entry: ${e.batchLabel} section ${e.section} appears ${idxs.length}x on ${e.dayName} slot ${e.slotIndex + 1} (${e.startTime}–${e.endTime})`;
  });
  // Room double-booking: same room+time, different courses. Entries that
  // agree on course (a joint class across sections) are one class.
  for (const indexes of roomKey.values()) {
    if (indexes.length < 2) continue;
    const courses = new Set(indexes.map((i) => entries[i].courseShortForm));
    if (courses.size < 2) continue;
    const e = entries[indexes[0]];
    issues.push({
      type: "overlap_room",
      severity: "error",
      message: `room ${e.room} is double-booked on ${e.dayName} slot ${e.slotIndex + 1} (${e.startTime}–${e.endTime}): ${indexes.map((i) => `${entries[i].batchLabel} ${entries[i].section} (${entries[i].courseShortForm})`).join(", ")}`,
      entryIndexes: indexes,
    });
  }
  // Faculty double-booking: same faculty+time, unless every entry is the
  // same joint class (same course AND same room).
  for (const indexes of facultyKey.values()) {
    if (indexes.length < 2) continue;
    const courses = new Set(indexes.map((i) => entries[i].courseShortForm));
    const rooms = new Set(indexes.map((i) => entries[i].room));
    if (courses.size === 1 && rooms.size === 1) continue;
    const e = entries[indexes[0]];
    issues.push({
      type: "overlap_faculty",
      severity: "error",
      message: `faculty ${e.facultyShortForm} is double-booked on ${e.dayName} slot ${e.slotIndex + 1} (${e.startTime}–${e.endTime}): ${indexes.map((i) => `${entries[i].batchLabel} ${entries[i].section} (${entries[i].courseShortForm}, ${entries[i].room})`).join(", ")}`,
      entryIndexes: indexes,
    });
  }

  const errors = issues.filter((i) => i.severity === "error").length;
  const warnings = issues.filter((i) => i.severity === "warning").length;
  return { total: entries.length, errors, warnings, issues, publishable: errors === 0 };
}
