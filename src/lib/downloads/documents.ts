/**
 * Downloadable PDF documents (D10) — pure builders over data the
 * server already resolved for the signed-in requester. These
 * functions take no identity parameter: authorisation happens in
 * `downloads.server.ts`, which feeds them only the requester's own
 * routine / results.
 */
import { buildPdf, type PdfLine } from "./pdf.ts";
import type { MyRoutine } from "../routine/student.server.ts";
import type { MyResults } from "../results/student.server.ts";
import type { FacultyRoutine } from "../faculty/services/routine-read.ts";
import { TRANSCRIPT_DISCLAIMER } from "../results/transcript-csv.ts";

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

/** Student routine PDF: the whole week from the current published routine. */
export function buildStudentRoutinePdf(data: MyRoutine): PdfFile {
  const lines: PdfLine[] = [];
  const who = [data.name, data.studentId ? `Student ID ${data.studentId}` : null]
    .filter(Boolean)
    .join("  |  ");
  if (who) lines.push({ text: who, size: 10 });
  const meta = [
    data.batchNo !== null ? `Batch ${data.batchNo}` : null,
    data.section ? `Section ${data.section}` : null,
    data.sessionName,
    data.versionNo !== null ? `Routine version ${data.versionNo}` : null,
    data.publishedAt ? `Published ${dateLabel(data.publishedAt) ?? ""}` : null,
  ]
    .filter(Boolean)
    .join("  |  ");
  if (meta) lines.push({ text: meta, size: 10, gapBefore: 2 });

  if (!data.enrolled) {
    lines.push({ text: "No routine connected yet. You have no active enrolment.", gapBefore: 14 });
  } else if (data.versionNo === null) {
    lines.push({ text: "No routine has been published for your session yet.", gapBefore: 14 });
  } else {
    for (let day = 0; day < DAYS.length; day++) {
      lines.push({ text: DAYS[day], size: 12, bold: true, gapBefore: 14, rule: true });
      const entries = data.entries
        .filter((e) => e.dayOfWeek === day)
        .sort((a, b) => a.startTime.localeCompare(b.startTime));
      if (entries.length === 0) {
        lines.push({ text: "No classes.", indent: 12, gapBefore: 4 });
      }
      for (const e of entries) {
        const course = [e.courseCode, e.courseTitle].filter(Boolean).join(" - ") || "Class";
        const detail = [
          e.room ? `Room ${e.room}` : null,
          e.facultyShortForm ? `Teacher ${e.facultyShortForm}` : null,
        ]
          .filter(Boolean)
          .join("  |  ");
        lines.push({
          text: `${e.startTime}-${e.endTime}   ${course}${detail ? `   (${detail})` : ""}`,
          indent: 12,
          gapBefore: 4,
        });
      }
    }
  }
  return {
    filename: `routine-${safeFilenamePart(data.studentId, "student")}.pdf`,
    contentType: "application/pdf",
    bytes: buildPdf({
      title: "Class Routine",
      subtitle: "Metropolitan University - UniConnect",
      lines,
    }),
  };
}

/** Student result PDF: own published results with GPA per semester and CGPA. */
export function buildStudentResultPdf(data: MyResults): PdfFile {
  const lines: PdfLine[] = [];
  const who = [data.name, data.studentId ? `Student ID ${data.studentId}` : null]
    .filter(Boolean)
    .join("  |  ");
  if (who) lines.push({ text: who, size: 10 });
  const meta = [
    data.department,
    data.batch ? `Batch ${data.batch}` : null,
    data.section ? `Section ${data.section}` : null,
  ]
    .filter(Boolean)
    .join("  |  ");
  if (meta) lines.push({ text: meta, size: 10, gapBefore: 2 });
  lines.push({
    text: `Overall CGPA: ${data.overallCgpa === null ? "Not finalised" : data.overallCgpa.toFixed(2)}   |   Total credits completed: ${data.totalCreditsCompleted}`,
    size: 11,
    bold: true,
    gapBefore: 8,
  });
  if (data.cgpaNote) lines.push({ text: data.cgpaNote, size: 9, gapBefore: 2 });
  if (data.cgpaBlockedReason) lines.push({ text: data.cgpaBlockedReason, size: 9, gapBefore: 2 });

  if (data.semesters.length === 0) {
    lines.push({ text: "No published results yet.", gapBefore: 14 });
  }
  for (const sem of data.semesters) {
    const heading = [sem.semesterName ?? "Semester", sem.sessionName].filter(Boolean).join(" - ");
    lines.push({ text: heading, size: 12, bold: true, gapBefore: 16, rule: true });
    lines.push({
      text: `GPA: ${sem.gpa === null ? "Not finalised" : sem.gpa.toFixed(2)}   |   Credits completed: ${sem.creditsCompleted}${sem.finalized ? "   |   Finalised" : ""}`,
      size: 10,
      gapBefore: 4,
    });
    sem.records.forEach((r, i) => {
      const course = [r.courseCode, r.courseTitle].filter(Boolean).join(" - ") || "Course";
      const parts = [
        r.credit === null ? null : `Credit ${r.credit.toFixed(2)}`,
        r.letterGrade ? `Grade ${r.letterGrade}` : null,
        r.gradePoint === null ? null : `Point ${r.gradePoint.toFixed(2)}`,
        `${r.status}${r.attemptNo > 1 ? ` (attempt ${r.attemptNo})` : ""}`,
      ]
        .filter(Boolean)
        .join("  |  ");
      lines.push({ text: `${i + 1}. ${course}   (${parts})`, indent: 12, gapBefore: 4 });
    });
  }
  lines.push({ text: TRANSCRIPT_DISCLAIMER, size: 8, gapBefore: 18 });
  return {
    filename: `result-${safeFilenamePart(data.studentId, "student")}.pdf`,
    contentType: "application/pdf",
    bytes: buildPdf({
      title: "Result",
      subtitle: "Metropolitan University - UniConnect",
      lines,
    }),
  };
}

/** Faculty routine PDF: the faculty member's own classes, whole week. */
export function buildFacultyRoutinePdf(data: FacultyRoutine): PdfFile {
  const lines: PdfLine[] = [];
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
  if (versionMeta) lines.push({ text: versionMeta, size: 10 });
  if (data.shortForm) lines.push({ text: `Teacher initial: ${data.shortForm}`, size: 10, gapBefore: 2 });

  if (data.versions.length === 0) {
    lines.push({ text: "No routine has been published yet.", gapBefore: 14 });
  } else if (data.entries.length === 0) {
    lines.push({ text: "No classes in the published routine yet.", gapBefore: 14 });
  } else {
    for (let day = 0; day < DAYS.length; day++) {
      lines.push({ text: DAYS[day], size: 12, bold: true, gapBefore: 14, rule: true });
      const entries = data.entries
        .filter((e) => e.dayOfWeek === day)
        .sort((a, b) => a.startTime.localeCompare(b.startTime));
      if (entries.length === 0) {
        lines.push({ text: "No classes.", indent: 12, gapBefore: 4 });
      }
      for (const e of entries) {
        const course =
          [e.courseCode, e.courseTitle ?? e.courseShortForm].filter(Boolean).join(" - ") || "Class";
        const detail = [
          e.batchNo !== null ? `Batch ${e.batchNo}${e.section ? ` (${e.section})` : ""}` : null,
          e.room ? `Room ${e.room}` : null,
        ]
          .filter(Boolean)
          .join("  |  ");
        lines.push({
          text: `${e.startTime}-${e.endTime}   ${course}${detail ? `   (${detail})` : ""}`,
          indent: 12,
          gapBefore: 4,
        });
      }
    }
  }
  return {
    filename: `faculty-routine-${safeFilenamePart(data.shortForm, "faculty")}.pdf`,
    contentType: "application/pdf",
    bytes: buildPdf({
      title: "My Class Routine",
      subtitle: "Metropolitan University - UniConnect",
      lines,
    }),
  };
}
