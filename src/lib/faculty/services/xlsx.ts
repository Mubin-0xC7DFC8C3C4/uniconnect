/**
 * Faculty `.xlsx` workbook builders (Phase 2E).
 *
 * DEPENDENCY EVALUATION (2026-12-08, re-checked at install time —
 * see the Phase 2E report for the full write-up):
 * - CHOSEN: `write-excel-file` 4.1.8 (MIT), pinned exact. Latest
 *   release 2026-12-07 (4.1.7/4.1.6 on 2026-12-06) — actively
 *   released in 2026. Node >= 18 (project runs Node 24). Runtime
 *   deps: `fflate` only (lockfile resolves 0.8.4, which includes the
 *   fix for GHSA-px8p-9vwx-vf98). Zero direct advisories for the
 *   package (GitHub Advisory DB / OSV, checked 2026-12-08).
 *   Write-only use: this module only GENERATES workbooks from
 *   trusted DB rows — no `.xlsx` upload is introduced anywhere, so
 *   the parser attack surface does not apply. Server use is the
 *   `write-excel-file/node` entry point with `.toBuffer()`.
 * - REJECTED: `exceljs` 4.4.0 — no release since Oct 2023, no
 *   upstream fix for GHSA-5pwm-xv7w-v3cm, plus 2026 CVEs
 *   CVE-2026-128338 (memory exhaustion, no upstream fix) and
 *   CVE-2026-128347/GHSA-jf4h-9vf8-6gmp (arbitrary file read via
 *   WorkbookWriter `addImage`). The unofficial `exceljs-hardened`
 *   fork was not adopted: an unofficial fork is not a like-for-like
 *   substitute for the maintained primary.
 * - REJECTED: SheetJS `xlsx` from npm — frozen at 0.18.5 (2022);
 *   CVE-2023-30533 and CVE-2024-22363 are fixed only in CDN
 *   releases, which would break the standard `npm ci` deploy
 *   pipeline and tie the build to a vendor CDN.
 *
 * SECURITY (applies to both workbooks):
 * - Every string cell passes through `neutralizeFormulaValue`
 *   (the same rule as the CSV exporter): the value is checked after
 *   stripping leading whitespace/control characters, so a value
 *   starting with `=`, `+`, `-`, `@`, `|`, `%` (even after leading
 *   spaces, TAB, LF, CR, VT, FF or NBSP) gets a leading `'`. Plain
 *   numbers are exempt, symmetrically for `+` and `-`.
 *   `write-excel-file` writes strings as literal string cells, never
 *   as formulas — the quote is defence in depth.
 * - Filenames are built ONLY from server-controlled components
 *   (course code, batch/section labels, date) and sanitized to
 *   ASCII `[A-Za-z0-9._-]` — no user input ever reaches a filename
 *   or a sheet name; sheet names are additionally stripped of the
 *   Excel-illegal characters and capped at 31 characters.
 * - Workbooks are generated at request time from a fresh DB query
 *   (see `attendance-export.ts` / `result-export.ts`); nothing is
 *   cached or stored, so corrections are reflected immediately.
 */

import writeXlsxFile from "write-excel-file/node";
import type { Cell, Row } from "write-excel-file/node";
import { neutralizeFormulaValue } from "./csv.ts";
import { GRADE_DISTRIBUTION_ORDER } from "../../results/result-schema.ts";
import type { FacultyResultSummary } from "./result-summary.ts";

export const XLSX_MIME_TYPE =
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** One filename component (course code, batch/section label): ASCII only, no path separators. */
export function safeFilenamePart(part: string): string {
  const clean = part
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");
  return clean === "" ? "course" : clean;
}

/** `attendance-<code>-<batch>-<section>-<yyyy-mm-dd>.xlsx` — date is the server date, never user input. */
export function attendanceFilename(
  courseCode: string,
  batch: string,
  section: string,
  date: string,
): string {
  return `attendance-${safeFilenamePart(courseCode)}-${safeFilenamePart(batch)}-${safeFilenamePart(section)}-${safeFilenamePart(date)}.xlsx`;
}

/** `results-<batch>-<section>-<yyyy-mm-dd>.xlsx`. */
export function resultsFilename(batch: string, section: string, date: string): string {
  return `results-${safeFilenamePart(batch)}-${safeFilenamePart(section)}-${safeFilenamePart(date)}.xlsx`;
}

/**
 * Excel sheet names (as enforced by `write-excel-file`'s
 * `validateSheetNames`, which throws — an invalid name is an
 * unhandled 500 at export time):
 * - non-empty, max 31 characters;
 * - none of `[]/\:*?`;
 * - must not start or end with an apostrophe;
 * - unique ignoring case.
 *
 * P-9 root cause: the old sanitizer stripped illegal characters and
 * capped at 31, but never stripped leading/trailing apostrophes, and
 * the dedup in `buildResultsWorkbook` appended ` (n)` AFTER the
 * 31-char cap — `name.slice(0, 28) + " (2)"` is 32 chars (33 for
 * n >= 10) — and compared names case-sensitively, so `"CSE-134"`
 * vs `"cse-134"` both passed through and the library threw.
 * Both are fixed here: `sanitizeSheetName` guarantees the first
 * four properties, and `uniqueSheetName` guarantees the fifth
 * while staying within 31 characters.
 */
export function sanitizeSheetName(name: string): string {
  const clean = name
    .replace(/[\[\]:*?/\\]/g, "-")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim()
    .replace(/^'+|'+$/g, "")
    .slice(0, 31)
    .trim()
    .replace(/^'+|'+$/g, "");
  return clean === "" ? "Course" : clean;
}

/**
 * Deterministic, case-insensitive unique sheet name within the
 * 31-character limit. `usedLower` holds the lower-cased names already
 * taken. The first collision becomes `<base> (2)`, then ` (3)`, … —
 * the base is truncated so the suffixed name is always ≤ 31 chars,
 * and the result is re-sanitized so a truncation that exposes a
 * trailing apostrophe or space can never produce an invalid name.
 * The same input always yields the same output for a given set.
 */
export function uniqueSheetName(base: string, usedLower: Set<string>): string {
  const baseKey = base.toLowerCase();
  if (!usedLower.has(baseKey)) {
    usedLower.add(baseKey);
    return base;
  }
  let i = 2;
  for (;;) {
    const suffix = ` (${i})`;
    const candidate = sanitizeSheetName(base.slice(0, 31 - suffix.length) + suffix);
    const candidateKey = candidate.toLowerCase();
    if (!usedLower.has(candidateKey)) {
      usedLower.add(candidateKey);
      return candidate;
    }
    i += 1;
  }
}

function headerRow(headers: string[]): Row {
  return headers.map((h) => ({ value: h, fontWeight: "bold" }) as Cell);
}

/** A string cell with formula-injection neutralization; numbers pass through untouched. */
function sx(value: string | number | null): Cell {
  if (value === null) return null;
  if (typeof value === "number") return value;
  return neutralizeFormulaValue(value);
}

/* ── Attendance workbook ──────────────────────────────────────────────
 * Choice (from the 2B history structure): TWO sheets, not one per
 * session. The history view is one row per session with totals, and
 * the PDF p. 2 card is the same shape — so the workbook mirrors it:
 * - "Attendance": one row per (HELD session, student) — Date |
 *   Student Name | Student ID | Present/Absent — ordered by date,
 *   then student ID. Filterable/sortable in Excel; a sheet per
 *   session would explode with a term's worth of classes.
 * - "Summary": one row per session (Date | Status | Total |
 *   Attended | Not attended | %) plus an "All sessions" totals row
 *   — the history view's numbers, from the same query.
 * Cancelled sessions appear in "Summary" with their preserved
 * counts (exactly as the history view shows them) but have no
 * detail rows: no attendance was taken for a cancelled class, and
 * the marks matrix likewise never counts them.
 */

export interface AttendanceDetailRow {
  date: string;
  studentName: string;
  studentId: string;
  status: "Present" | "Absent";
}

export interface AttendanceSessionRow {
  date: string;
  status: "HELD" | "CANCELLED";
  total: number;
  attended: number;
  notAttended: number;
  percentage: string;
}

export interface AttendanceWorkbookInput {
  course: { courseCode: string; courseTitle: string; batch: string; section: string };
  detail: AttendanceDetailRow[];
  sessions: AttendanceSessionRow[];
  totals: { total: number; attended: number; notAttended: number; percentage: string };
}

export async function buildAttendanceWorkbook(input: AttendanceWorkbookInput): Promise<Buffer> {
  const detailRows: Row[] = [
    headerRow(["Date", "Student Name", "Student ID", "Present/Absent"]),
    ...input.detail.map((r) => [sx(r.date), sx(r.studentName), sx(r.studentId), sx(r.status)] as Row),
  ];
  const summaryRows: Row[] = [
    headerRow(["Date", "Status", "Total", "Attended", "Not attended", "%"]),
    ...input.sessions.map(
      (s) =>
        [
          sx(s.date),
          sx(s.status === "CANCELLED" ? "Cancelled" : "Held"),
          s.total,
          s.attended,
          s.notAttended,
          sx(`${s.percentage}%`),
        ] as Row,
    ),
    [
      sx("All sessions"),
      null,
      input.totals.total,
      input.totals.attended,
      input.totals.notAttended,
      sx(`${input.totals.percentage}%`),
    ] as Row,
  ];
  return writeXlsxFile([
    { sheet: "Attendance", data: detailRows },
    { sheet: "Summary", data: summaryRows },
  ]).toBuffer();
}

/* ── Results workbook ─────────────────────────────────────────────────
 * ONE workbook, ONE SHEET PER COURSE (PDF p. 4; the single top-level
 * Download button). Aggregate-only: each sheet holds exactly one data
 * row — course code/name, batch, section, semester, session, total,
 * passed, failed, and the grade-distribution counts (A+ … F*(R) /
 * F*(S) / F). NO per-student rows, NO student names or IDs anywhere.
 * Passed/Failed are "—" while the grading policy is unconfigured
 * (blocked, not invented — same rule as the results page).
 */

export async function buildResultsWorkbook(
  summaries: FacultyResultSummary[],
): Promise<Buffer> {
  if (summaries.length === 0) {
    return writeXlsxFile([
      {
        sheet: "Results",
        data: [
          headerRow(["Results"]),
          [sx("No published results for this batch and section yet.")] as Row,
        ],
      },
    ]).toBuffer();
  }
  const usedNames = new Set<string>();
  const sheets = summaries.map((s) => {
    const name = uniqueSheetName(
      sanitizeSheetName(s.courseCode ?? s.courseTitle ?? "Course"),
      usedNames,
    );
    const distributionColumns = GRADE_DISTRIBUTION_ORDER.map((g) => s.distribution[g] ?? 0);
    return {
      sheet: name,
      data: [
        headerRow([
          "Course Code",
          "Course Name",
          "Batch",
          "Section",
          "Semester",
          "Session",
          "Total Students",
          "Passed",
          "Failed",
          ...GRADE_DISTRIBUTION_ORDER,
        ]),
        [
          sx(s.courseCode ?? ""),
          sx(s.courseTitle ?? ""),
          sx(s.batchNo === null ? "" : String(s.batchNo)),
          sx(s.section ?? ""),
          sx(s.semesterName ?? ""),
          sx(s.sessionName ?? ""),
          s.totalStudents,
          s.passed === null ? sx("—") : s.passed,
          s.failed === null ? sx("—") : s.failed,
          ...distributionColumns,
        ] as Row,
      ],
    };
  });
  return writeXlsxFile(sheets).toBuffer();
}
