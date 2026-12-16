/**
 * Routine validation (Phase 2 Stage A, design doc §5).
 *
 * Pure function over matched (or raw) entries. Detects and flags — never
 * auto-publishes:
 *   - duplicates: same batch+section+day+slot twice
 *   - overlaps: same room+day+slot, same batch+day+slot (beyond the
 *     duplicate case), same faculty+day+slot
 *   - invalid times: end <= start, malformed HH:MM
 *   - missing batch/section, unknown course (from matching)
 *   - teacher not linked yet / ambiguous teacher initial: WARNINGS
 *     only (owner directive 2026-12-12) — they never block
 *     publishing; the matcher no longer produces those statuses, so
 *     they only surface on rows stored before the directive
 *   - conflicts: same offering scheduled twice at different rooms/times
 *     is left to the duplicate/overlap checks; a "conflict" issue is
 *     raised when one entry carries two different resolved identities.
 *
 * Returns a report; the caller decides whether publication is blocked
 * (any error-severity issue blocks it).
 */
import type { MatchedRoutineEntry } from "./match.server.ts";
import type { RoutineEntry } from "./extract.server.ts";
import { formatTime12h, formatTimeRange12h } from "../time-format.ts";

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
    | "ambiguous"
    | "unmatched";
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

/**
 * Plain-language batch/section for issue messages. Entries whose
 * batch/section did not resolve are re-validated from stored rows
 * with a synthetic `unresolved-<id>` key (see admin.server.ts) so
 * they are not false-reported as duplicates of each other — that
 * key must never leak into what the admin reads (live 2026-12-11:
 * an error read `unknown course short form "AD&A" ( section
 * unresolved-8c52a39d-…, Sunday slot 1)`).
 */
function describeBatchSection(e: {
  batchLabel?: string | null;
  section?: string | null;
}): string {
  const section = (e.section ?? "").trim();
  const label = (e.batchLabel ?? "").trim();
  if (section.startsWith("unresolved-") || label === "") {
    return "batch and section not resolved";
  }
  return `${label} section ${section}`;
}

/**
 * Count of validation issues by type, in a fixed display order, so
 * the UI can show a breakdown that adds up to the error total.
 * (Live 2026-12-11: 608 errors = 600 unknown course + 7 room
 * conflicts + 1 faculty conflict, but the page showed no conflict
 * category at all — the 8 conflicts were invisible.)
 */
export interface RoutineIssueTypeSummary {
  type: RoutineIssue["type"];
  label: string;
  count: number;
}

const ISSUE_TYPE_LABELS: Record<RoutineIssue["type"], string> = {
  duplicate: "duplicate",
  overlap_room: "room conflict",
  overlap_batch: "batch conflict",
  overlap_faculty: "faculty conflict",
  invalid_time: "invalid time",
  missing_batch_section: "missing batch/section",
  unknown_course: "unknown course",
  unknown_faculty: "teacher not linked yet",
  ambiguous: "ambiguous teacher",
  unmatched: "needs review",
};

const ISSUE_TYPE_ORDER: RoutineIssue["type"][] = [
  "unknown_course",
  "unknown_faculty",
  "missing_batch_section",
  "duplicate",
  "overlap_room",
  "overlap_faculty",
  "overlap_batch",
  "invalid_time",
  "ambiguous",
  "unmatched",
];

export function summarizeIssueTypes(
  issues: RoutineIssue[],
  severity: RoutineIssueSeverity = "error",
): RoutineIssueTypeSummary[] {
  const counts = new Map<RoutineIssue["type"], number>();
  for (const issue of issues) {
    if (issue.severity !== severity) continue;
    counts.set(issue.type, (counts.get(issue.type) ?? 0) + 1);
  }
  return ISSUE_TYPE_ORDER.filter((t) => (counts.get(t) ?? 0) > 0).map(
    (t) => ({ type: t, label: ISSUE_TYPE_LABELS[t], count: counts.get(t) ?? 0 }),
  );
}

/**
 * The conflict groups (duplicates + room / faculty / batch
 * overlaps) from an issue-type breakdown, so the preview header can
 * show the same conflict numbers as the warning badges. The header used to show no
 * conflict count at all — only match counts — so nothing on the page
 * said how many conflicts the error box lists, and the count could
 * only be guessed from the entries (the Autumn 2026 routine has 8
 * conflict groups involving 26 entries across 16 distinct classes).
 * The header now renders exactly these groups, from the same data
 * the error box renders, so the two can never disagree.
 */
const CONFLICT_TYPES: RoutineIssue["type"][] = [
  "duplicate",
  "overlap_room",
  "overlap_faculty",
  "overlap_batch",
];

/** Issue types that are double-booking conflicts (warnings since
 * 2026-12-12 — they never block publishing, but publishing over
 * them is audited as a force publish). */
export function isRoutineConflictType(type: RoutineIssue["type"]): boolean {
  return CONFLICT_TYPES.includes(type);
}

/** Conflict counts by type, for the force-publish audit metadata. */
export function routineConflictsOverridden(issues: RoutineIssue[]): {
  total: number;
  byType: Partial<Record<RoutineIssue["type"], number>>;
} {
  const byType: Partial<Record<RoutineIssue["type"], number>> = {};
  let total = 0;
  for (const issue of issues) {
    if (!isRoutineConflictType(issue.type)) continue;
    byType[issue.type] = (byType[issue.type] ?? 0) + 1;
    total += 1;
  }
  return { total, byType };
}

export function conflictTypeSummaries(
  summaries: RoutineIssueTypeSummary[],
): RoutineIssueTypeSummary[] {
  return summaries.filter((s) => CONFLICT_TYPES.includes(s.type));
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
        message: `invalid time "${e.startTime}–${e.endTime}" for ${describeBatchSection(e)} (${e.dayName} slot ${e.slotIndex + 1})`,
        entryIndexes: [i],
      });
    } else if (e.endTime <= e.startTime) {
      issues.push({
        type: "invalid_time",
        severity: "error",
        message: `end time ${formatTime12h(e.endTime)} is not after start time ${formatTime12h(e.startTime)} for ${describeBatchSection(e)} (${e.dayName} slot ${e.slotIndex + 1})`,
        entryIndexes: [i],
      });
    }

    // Match flags from the matcher.
    const status = (e as MatchedRoutineEntry).matchStatus;
    if (status === "unknown_course") {
      issues.push({
        type: "unknown_course",
        severity: "error",
        message: `unknown course short form "${e.courseShortForm}" (${describeBatchSection(e)}, ${e.dayName} slot ${e.slotIndex + 1})`,
        entryIndexes: [i],
      });
    } else if (status === "unknown_faculty") {
      // Legacy stored status (pre-2026-12-12): a teacher who is not
      // linked yet is a warning, never a publish blocker. The row
      // converts to `matched` on re-extraction or correction.
      issues.push({
        type: "unknown_faculty",
        severity: "warning",
        message: `teacher "${e.facultyShortForm}" not linked yet — this does not block publishing (${describeBatchSection(e)}, ${e.dayName} slot ${e.slotIndex + 1})`,
        entryIndexes: [i],
      });
    } else if (status === "missing_batch_section") {
      issues.push({
        type: "missing_batch_section",
        severity: "error",
        message: `${describeBatchSection(e) === "batch and section not resolved" ? "batch and section not resolved" : `batch ${e.batchNo} section ${e.section} not found`} (${e.dayName} slot ${e.slotIndex + 1})`,
        entryIndexes: [i],
      });
    } else if (status === "ambiguous") {
      // Legacy stored status (pre-2026-12-12): several faculty
      // profiles share the teacher initial, so no teacher is linked
      // — a warning, never a publish blocker. The stored match note
      // names the ambiguity; surface it so the Admin sees why.
      const note = (e as { matchNotes?: string | null }).matchNotes;
      issues.push({
        type: "ambiguous",
        severity: "warning",
        message: note
          ? `ambiguous teacher for ${describeBatchSection(e)} (${e.dayName} slot ${e.slotIndex + 1}): ${note} — this does not block publishing`
          : `ambiguous teacher initial for ${describeBatchSection(e)} (${e.dayName} slot ${e.slotIndex + 1}): "${e.facultyShortForm ?? e.rawCourse}" — this does not block publishing`,
        entryIndexes: [i],
      });
    } else if (status && status !== "matched" && status !== "removed") {
      // Part 3: a stored status the matcher never produces (a legacy
      // `duplicate` / `overlap` / `conflict` row, or anything new)
      // must block publishing with a named problem — never pass
      // validation silently while the publish guard refuses it.
      // `removed` rows never reach the validator (the preview filters
      // them out); `matched` rows never reach this branch.
      issues.push({
        type: "unmatched",
        severity: "error",
        message: `entry for ${describeBatchSection(e)} (${e.dayName} slot ${e.slotIndex + 1}) needs review (status "${status}")`,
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

  // Conflicts are warnings (2026-12-12): the PDF is the official
  // master copy. Invalid times / unknown course / missing
  // batch-section above remain errors and still block publishing.
  reportGroup(byKey, "duplicate", "warning", (idxs) => {
    const e = entries[idxs[0]];
    return `duplicate entry: ${describeBatchSection(e)} appears ${idxs.length}x on ${e.dayName} slot ${e.slotIndex + 1} (${formatTimeRange12h(e.startTime, e.endTime)})`;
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
      severity: "warning",
      message: `room ${e.room} is double-booked on ${e.dayName} slot ${e.slotIndex + 1} (${formatTimeRange12h(e.startTime, e.endTime)}): ${indexes.map((i) => `${describeBatchSection(entries[i])} (${entries[i].courseShortForm})`).join(", ")}`,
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
      severity: "warning",
      message: `faculty ${e.facultyShortForm} is double-booked on ${e.dayName} slot ${e.slotIndex + 1} (${formatTimeRange12h(e.startTime, e.endTime)}): ${indexes.map((i) => `${describeBatchSection(entries[i])} (${entries[i].courseShortForm}, ${entries[i].room})`).join(", ")}`,
      entryIndexes: indexes,
    });
  }

  const errors = issues.filter((i) => i.severity === "error").length;
  const warnings = issues.filter((i) => i.severity === "warning").length;
  return { total: entries.length, errors, warnings, issues, publishable: errors === 0 };
}
