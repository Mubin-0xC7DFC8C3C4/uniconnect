/**
 * Student transcript CSV (P-9 / NEW-1).
 *
 * The transcript is generated client-side from the student's own
 * published results (`MyResults`) — never from sample data, and the
 * page reads only the authenticated student's own records (no student
 * parameter exists to manipulate).
 *
 * P-9 root cause: `downloadTranscript` in `src/pages/results-page.tsx`
 * built the CSV by hand with template literals. Only the course title
 * was escaped (doubled `"`), and nothing was neutralized — a course
 * title, student name, semester/session name or grade starting with
 * `=` (or `+`, `-`, `@`, `|`, `%`, or whitespace before one of those)
 * landed in the file as a live formula, and quoting alone does not
 * stop Excel/Sheets from evaluating it. Every untrusted text field
 * now passes through the shared neutralizer (`csvCell`, which also
 * handles RFC 4180 quoting), so the exported file can never be
 * interpreted as formulas when opened.
 *
 * The output keeps the exact line structure the page previously
 * produced (title lines, per-semester header + record rows + GPA
 * line, disclaimer, LF line endings, no BOM) — only the cell
 * construction changed. Header lines are passed through `csvCell`
 * as well: a value containing a newline (e.g. a semester name
 * starting with `\n=cmd`) would otherwise split the physical line
 * in two and leave a continuation line starting with a live formula
 * character; quoting keeps the whole value inside one cell.
 */
import { csvCell, neutralizeFormulaValue } from "../faculty/services/csv.ts";
import type { MyResults } from "./student.server.ts";

export const TRANSCRIPT_DISCLAIMER =
  "This transcript shows only results published by the Registrar. Grades are shown exactly as published; failed grades remain on record and do not count as completed credit. The CGPA is calculated from the published grading policy.";

/** Build the transcript CSV text for one student's published results. Pure function — no DOM, no network. */
export function buildTranscriptCsv(data: MyResults): string {
  const lines: string[] = [
    "UniConnect — Official Transcript (published results)",
    "Metropolitan University",
    "",
    csvCell(`Student: ${neutralizeFormulaValue(data.name ?? "—")}`),
    csvCell(`Student ID: ${neutralizeFormulaValue(data.studentId ?? "—")}`),
    csvCell(`Department: ${neutralizeFormulaValue(data.department ?? "—")}`),
    csvCell(`Batch: ${neutralizeFormulaValue(data.batch ?? "—")}`),
    `Overall CGPA: ${data.overallCgpa === null ? "Not finalised" : data.overallCgpa.toFixed(2)}`,
    `Total credits completed: ${data.totalCreditsCompleted}`,
    "",
  ];
  for (const sem of data.semesters) {
    lines.push(
      csvCell(
        `${neutralizeFormulaValue(sem.semesterName ?? "Semester")}${sem.sessionName ? ` — ${neutralizeFormulaValue(sem.sessionName)}` : ""}`,
      ),
    );
    lines.push("Sl No,Student ID,Course Code,Course Title,Credit,Letter Grade,Grade Point,Status");
    sem.records.forEach((r, i) => {
      const status = `${r.status}${r.attemptNo > 1 ? ` (attempt ${r.attemptNo})` : ""}`;
      lines.push(
        [
          i + 1,
          r.studentId,
          r.courseCode ?? "",
          r.courseTitle ?? "",
          r.credit === null ? "" : r.credit,
          r.letterGrade ?? "",
          r.gradePoint === null ? "" : r.gradePoint,
          status,
        ]
          .map(csvCell)
          .join(","),
      );
    });
    lines.push(
      `Semester GPA: ${sem.gpa === null ? "Not finalised" : sem.gpa.toFixed(2)}, Credits attempted: ${sem.creditsAttempted}, Credits completed: ${sem.creditsCompleted}`,
    );
    lines.push("");
  }
  lines.push(TRANSCRIPT_DISCLAIMER);
  return lines.join("\n");
}
