/**
 * Downloadable PDF documents (D10) — pure builders over data the
 * server already resolved for the signed-in requester. These
 * functions take no identity parameter: authorisation happens in
 * `downloads.server.ts`, which feeds them only the requester's own
 * routine / results.
 *
 * Routine downloads are landscape weekly timetable grids (days as
 * rows, time slots as columns) with 12-hour slot labels. Result
 * downloads use a clean course/grade table per semester.
 */
import { buildPdf, type PdfBlock, type PdfTable } from "./pdf.ts";
import type { MyRoutine } from "../routine/student.server.ts";
import type { MyResults } from "../results/student.server.ts";
import type { FacultyRoutine } from "../faculty/services/routine-read.ts";
import { TRANSCRIPT_DISCLAIMER } from "../results/transcript-csv.ts";
import { formatTimeRange12h } from "../time-format.ts";

export interface PdfFile {
  filename: string;
  contentType: "application/pdf";
  bytes: Uint8Array;
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday"];

function safeFilenamePart(value: string | null | undefined, fallback: string): string {
  const cleaned = (value ?? "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return cleaned || fallback;
}

function dateLabel(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

function courseLabel(
  code: string | null | undefined,
  title: string | null | undefined,
): string {
  const cleanCode = (code ?? "").trim();
  const cleanTitle = (title ?? "").trim();
  const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (cleanCode && cleanTitle && normalize(cleanCode) !== normalize(cleanTitle)) {
    return `${cleanCode} - ${cleanTitle}`;
  }
  return cleanTitle || cleanCode || "Class";
}

interface RoutineSlot {
  startTime: string;
  endTime: string;
}

function routineSlots(entries: readonly RoutineSlot[]): RoutineSlot[] {
  const byRange = new Map<string, RoutineSlot>();
  for (const entry of entries) {
    byRange.set(`${entry.startTime}|${entry.endTime}`, {
      startTime: entry.startTime,
      endTime: entry.endTime,
    });
  }
  return [...byRange.values()].sort(
    (a, b) =>
      a.startTime.localeCompare(b.startTime) || a.endTime.localeCompare(b.endTime),
  );
}

function routineTable<T extends RoutineSlot & { dayOfWeek: number }>(
  entries: readonly T[],
  cellText: (entry: T) => string,
): PdfTable {
  const slots = routineSlots(entries);
  if (slots.length === 0) {
    return {
      kind: "table",
      columns: [{ header: "Day", weight: 0.85 }, { header: "Classes", weight: 3 }],
      rows: DAYS.map((day) => [day, "No classes"]),
      fontSize: 8,
      headerFontSize: 8,
      gapBefore: 14,
      firstColumnBold: true,
    };
  }
  return {
    kind: "table",
    columns: [
      { header: "Day", weight: 0.85 },
      ...slots.map((slot) => ({
        header: formatTimeRange12h(slot.startTime, slot.endTime),
        weight: 1,
      })),
    ],
    rows: DAYS.map((day, dayOfWeek) => [
      day,
      ...slots.map((slot) =>
        entries
          .filter(
            (entry) =>
              entry.dayOfWeek === dayOfWeek &&
              entry.startTime === slot.startTime &&
              entry.endTime === slot.endTime,
          )
          .map(cellText)
          .join("\n\n"),
      ),
    ]),
    fontSize: 7.5,
    headerFontSize: 7.5,
    gapBefore: 14,
    firstColumnBold: true,
  };
}

/** Student routine PDF: the whole week from the current published routine. */
export function buildStudentRoutinePdf(data: MyRoutine): PdfFile {
  const blocks: PdfBlock[] = [];
  const who = [data.name, data.studentId ? `Student ID ${data.studentId}` : null]
    .filter(Boolean)
    .join("  |  ");
  if (who) blocks.push({ text: who, size: 10 });
  const meta = [
    data.batchNo !== null ? `Batch ${data.batchNo}` : null,
    data.section ? `Section ${data.section}` : null,
    data.sessionName,
    data.versionNo !== null ? `Routine version ${data.versionNo}` : null,
    data.publishedAt ? `Published ${dateLabel(data.publishedAt) ?? ""}` : null,
  ]
    .filter(Boolean)
    .join("  |  ");
  if (meta) blocks.push({ text: meta, size: 10, gapBefore: 2 });

  if (!data.enrolled) {
    blocks.push({ text: "No routine connected yet. You have no active enrolment.", gapBefore: 14 });
  } else if (data.versionNo === null) {
    blocks.push({ text: "No routine has been published for your session yet.", gapBefore: 14 });
  } else {
    blocks.push(
      routineTable(data.entries, (entry) =>
        [
          courseLabel(entry.courseCode, entry.courseTitle),
          [
            entry.room ? `Room ${entry.room}` : null,
            entry.facultyShortForm ? `Teacher ${entry.facultyShortForm}` : null,
          ]
            .filter(Boolean)
            .join(" | "),
        ]
          .filter(Boolean)
          .join("\n"),
      ),
    );
  }
  return {
    filename: `routine-${safeFilenamePart(data.studentId, "student")}.pdf`,
    contentType: "application/pdf",
    bytes: buildPdf({
      title: "Class Routine",
      subtitle: "Metropolitan University - UniConnect",
      lines: [],
      blocks,
      orientation: "landscape",
    }),
  };
}

/** Student result PDF: own published results with GPA per semester and CGPA. */
export function buildStudentResultPdf(data: MyResults): PdfFile {
  const blocks: PdfBlock[] = [];
  const who = [data.name, data.studentId ? `Student ID ${data.studentId}` : null]
    .filter(Boolean)
    .join("  |  ");
  if (who) blocks.push({ text: who, size: 10 });
  const meta = [
    data.department,
    data.batch ? `Batch ${data.batch}` : null,
    data.section ? `Section ${data.section}` : null,
  ]
    .filter(Boolean)
    .join("  |  ");
  if (meta) blocks.push({ text: meta, size: 10, gapBefore: 2 });
  blocks.push({
    text: `Overall CGPA: ${data.overallCgpa === null ? "Not finalised" : data.overallCgpa.toFixed(2)}   |   Total credits completed: ${data.totalCreditsCompleted}`,
    size: 11,
    bold: true,
    gapBefore: 8,
  });
  if (data.cgpaNote) blocks.push({ text: data.cgpaNote, size: 9, gapBefore: 2 });
  if (data.cgpaBlockedReason) blocks.push({ text: data.cgpaBlockedReason, size: 9, gapBefore: 2 });

  if (data.semesters.length === 0) {
    blocks.push({ text: "No published results yet.", gapBefore: 14 });
  }
  for (const sem of data.semesters) {
    const heading = [sem.semesterName ?? "Semester", sem.sessionName].filter(Boolean).join(" - ");
    blocks.push({ text: heading, size: 12, bold: true, gapBefore: 16, rule: true });
    blocks.push({
      text: `GPA: ${sem.gpa === null ? "Not finalised" : sem.gpa.toFixed(2)}   |   Credits completed: ${sem.creditsCompleted}${sem.finalized ? "   |   Finalised" : ""}`,
      size: 10,
      gapBefore: 4,
    });
    blocks.push({
      kind: "table",
      columns: [
        { header: "Course", weight: 3.2 },
        { header: "Credit", weight: 0.7 },
        { header: "Grade", weight: 0.7 },
        { header: "Point", weight: 0.7 },
        { header: "Status", weight: 1.1 },
      ],
      rows:
        sem.records.length > 0
          ? sem.records.map((record) => [
              courseLabel(record.courseCode, record.courseTitle),
              record.credit === null ? "-" : record.credit.toFixed(2),
              record.letterGrade ?? "-",
              record.gradePoint === null ? "-" : record.gradePoint.toFixed(2),
              `${record.status}${record.attemptNo > 1 ? ` (attempt ${record.attemptNo})` : ""}`,
            ])
          : [["No published course results", "-", "-", "-", "-"]],
      fontSize: 8.5,
      headerFontSize: 8.5,
      gapBefore: 8,
    });
  }
  blocks.push({ text: TRANSCRIPT_DISCLAIMER, size: 8, gapBefore: 18 });
  return {
    filename: `result-${safeFilenamePart(data.studentId, "student")}.pdf`,
    contentType: "application/pdf",
    bytes: buildPdf({
      title: "Result",
      subtitle: "Metropolitan University - UniConnect",
      lines: [],
      blocks,
    }),
  };
}

/** Faculty routine PDF: the faculty member's own classes, whole week. */
export function buildFacultyRoutinePdf(data: FacultyRoutine): PdfFile {
  const blocks: PdfBlock[] = [];
  const versionMeta = data.versions
    .map((v) =>
      [
        v.sessionName ?? "Current session",
        `Routine version ${v.versionNo}`,
        v.publishedAt ? `Published ${dateLabel(v.publishedAt) ?? ""}` : null,
      ]
        .filter(Boolean)
        .join("  |  "),
    )
    .join("   ");
  if (versionMeta) blocks.push({ text: versionMeta, size: 10 });
  if (data.shortForm) blocks.push({ text: `Teacher initial: ${data.shortForm}`, size: 10, gapBefore: 2 });

  if (data.versions.length === 0) {
    blocks.push({ text: "No routine has been published yet.", gapBefore: 14 });
  } else if (data.entries.length === 0) {
    blocks.push({ text: "No classes in the published routine yet.", gapBefore: 14 });
  } else {
    blocks.push(
      routineTable(data.entries, (entry) =>
        [
          courseLabel(entry.courseCode, entry.courseTitle ?? entry.courseShortForm),
          [
            entry.batchNo !== null
              ? `Batch ${entry.batchNo}${entry.section ? ` (${entry.section})` : ""}`
              : null,
            entry.room ? `Room ${entry.room}` : null,
          ]
            .filter(Boolean)
            .join(" | "),
        ]
          .filter(Boolean)
          .join("\n"),
      ),
    );
  }
  return {
    filename: `faculty-routine-${safeFilenamePart(data.shortForm, "faculty")}.pdf`,
    contentType: "application/pdf",
    bytes: buildPdf({
      title: "My Class Routine",
      subtitle: "Metropolitan University - UniConnect",
      lines: [],
      blocks,
      orientation: "landscape",
    }),
  };
}
