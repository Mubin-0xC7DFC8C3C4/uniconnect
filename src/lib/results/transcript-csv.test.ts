/**
 * Student transcript CSV tests (P-9 / NEW-1).
 *
 * The transcript CSV was built by hand in `results-page.tsx` with
 * template literals: only the course title was escaped (doubled
 * quotes) and nothing was neutralized, so a student name, course
 * title, semester/session name or grade starting with `=` (or `+`,
 * `-`, `@`, `|`, `%`, or whitespace before one of those) landed in
 * the file as a live formula — quoting alone does not stop
 * Excel/Sheets from evaluating it. `buildTranscriptCsv` now routes
 * every untrusted text field through the shared neutralizer
 * (`csvCell`).
 *
 * These tests use a synthetic `MyResults` fixture (no DB, no
 * production data) and assert on the generated text: malicious
 * values are neutralized, ordinary values (including Bangla text)
 * are preserved verbatim, and no parsed cell can be interpreted as
 * a formula when the file is opened.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildTranscriptCsv, TRANSCRIPT_DISCLAIMER } from "./transcript-csv.ts";
import type { MyResults } from "./student.server.ts";

function fixture(overrides: Partial<MyResults> = {}): MyResults {
  return {
    studentId: "232-115-001",
    name: "Normal Student",
    department: "CSE",
    batch: "60",
    section: "A",
    semesters: [
      {
        semesterId: "sem1",
        semesterName: "3rd year 1st term",
        sessionName: "Spring 2026",
        records: [
          {
            studentId: "232-115-001",
            courseCode: "CSE-134",
            courseTitle: "Data Structure Lab",
            credit: 1.5,
            letterGrade: "A-",
            gradePoint: 3.5,
            status: "regular",
            attemptNo: 1,
          },
        ],
        gpa: 3.5,
        creditsAttempted: 1.5,
        creditsCompleted: 1.5,
        finalized: true,
      },
    ],
    overallCgpa: 3.5,
    cgpaBlockedReason: null,
    cgpaNote: "Calculated on standard 4.00 scale",
    totalCreditsCompleted: 1.5,
    ...overrides,
  };
}

/** Parse a whole CSV document into rows (handles quoted cells spanning lines). */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  let i = 0;
  const endCell = () => {
    row.push(cell);
    cell = "";
  };
  const endRow = () => {
    endCell();
    rows.push(row);
    row = [];
  };
  while (i < text.length) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 2;
        } else {
          inQuotes = false;
          i += 1;
        }
      } else {
        cell += ch;
        i += 1;
      }
    } else if (ch === '"') {
      inQuotes = true;
      i += 1;
    } else if (ch === ",") {
      endCell();
      i += 1;
    } else if (ch === "\n") {
      endRow();
      i += 1;
    } else if (ch === "\r") {
      i += 1;
    } else {
      cell += ch;
      i += 1;
    }
  }
  if (cell !== "" || row.length > 0) endRow();
  return rows;
}

/** A parsed cell is formula-safe if, after stripping leading whitespace/control chars, it does not start with a trigger — unless it was neutralized with a leading `'`. */
function assertNoLiveFormulas(csv: string): void {
  for (const row of parseCsv(csv)) {
    for (const cell of row) {
      const stripped = cell.replace(/^\s*/, "");
      assert.ok(
        !/^[=+\-@|%]/.test(stripped) || cell.startsWith("'"),
        `cell can be interpreted as a formula: ${JSON.stringify(cell)}`,
      );
    }
  }
}

describe("buildTranscriptCsv (P-9 / NEW-1)", () => {
  it("neutralizes malicious values in every untrusted text field", () => {
    const csv = buildTranscriptCsv(
      fixture({
        name: " =2+2",
        studentId: "=1+1",
        department: "%2+2",
        batch: " \t=cmd(1)",
        semesters: [
          {
            semesterId: "sem1",
            semesterName: "\n=cmd",
            sessionName: "|pipe",
            records: [
              {
                studentId: "=1+1",
                courseCode: "@CMD",
                courseTitle: "=SUM(A1:A2)",
                credit: 1.5,
                letterGrade: "=A",
                gradePoint: 3.5,
                status: "regular",
                attemptNo: 2,
              },
            ],
            gpa: 3.5,
            creditsAttempted: 1.5,
            creditsCompleted: 1.5,
            finalized: true,
          },
        ],
      }),
    );
    // Exact neutralized forms appear in the output.
    assert.ok(csv.includes("Student: ' =2+2"), csv);
    assert.ok(csv.includes("Student ID: '=1+1"), csv);
    assert.ok(csv.includes("Department: '%2+2"), csv);
    assert.ok(csv.includes("Batch: ' \t=cmd(1)"), csv);
    assert.ok(csv.includes("'\n=cmd — '|pipe"), csv);
    assert.ok(csv.includes("1,'=1+1,'@CMD,'=SUM(A1:A2),1.5,'=A,3.5,regular (attempt 2)"), csv);
    // No cell anywhere in the file can be interpreted as a formula.
    assertNoLiveFormulas(csv);
  });

  it("preserves ordinary data, Bangla text, numbers and nulls", () => {
    const csv = buildTranscriptCsv(
      fixture({
        name: "তাহমিদ আনোয়ার মুবিন",
        semesters: [
          {
            semesterId: "sem1",
            semesterName: "3rd year 1st term",
            sessionName: "Spring 2026",
            records: [
              {
                studentId: "232-115-001",
                courseCode: "CSE-134",
                courseTitle: "Data Structure Lab",
                credit: 1.5,
                letterGrade: "A-",
                gradePoint: 3.5,
                status: "regular",
                attemptNo: 1,
              },
              {
                studentId: "232-115-001",
                courseCode: "CSE-238",
                courseTitle: "Microprocessor, Interfacing \"Lab\"",
                credit: null,
                letterGrade: null,
                gradePoint: null,
                status: "supplementary",
                attemptNo: 1,
              },
            ],
            gpa: null,
            creditsAttempted: 3,
            creditsCompleted: 1.5,
            finalized: false,
          },
        ],
        overallCgpa: null,
        totalCreditsCompleted: 1.5,
      }),
    );
    assert.ok(csv.includes("Student: তাহমিদ আনোয়ার মুবিন"), csv);
    assert.ok(csv.includes("1,232-115-001,CSE-134,Data Structure Lab,1.5,A-,3.5,regular"), csv);
    // Title with a comma and quotes is RFC 4180-quoted (doubled quotes), not corrupted.
    assert.ok(csv.includes('2,232-115-001,CSE-238,"Microprocessor, Interfacing ""Lab""",,,,supplementary'), csv);
    assert.ok(csv.includes("Semester GPA: Not finalised, Credits attempted: 3, Credits completed: 1.5"), csv);
    assert.ok(csv.includes("Overall CGPA: Not finalised"), csv);
    assertNoLiveFormulas(csv);
  });

  it("keeps the previous line structure: title, headers, GPA line, disclaimer, LF endings, no BOM", () => {
    const csv = buildTranscriptCsv(fixture());
    assert.ok(!csv.startsWith("﻿"), "no BOM is added");
    assert.ok(!csv.includes("\r"), "LF line endings are preserved");
    const lines = csv.split("\n");
    assert.equal(lines[0], "UniConnect — Official Transcript (published results)");
    assert.equal(lines[1], "Metropolitan University");
    assert.equal(lines[3], "Student: Normal Student");
    assert.equal(lines[4], "Student ID: 232-115-001");
    assert.equal(lines[10], "3rd year 1st term — Spring 2026");
    assert.equal(lines[11], "Sl No,Student ID,Course Code,Course Title,Credit,Letter Grade,Grade Point,Status");
    assert.equal(lines[12], "1,232-115-001,CSE-134,Data Structure Lab,1.5,A-,3.5,regular");
    assert.equal(lines[13], "Semester GPA: 3.50, Credits attempted: 1.5, Credits completed: 1.5");
    assert.equal(lines[lines.length - 1], TRANSCRIPT_DISCLAIMER);
    assertNoLiveFormulas(csv);
  });

  it("handles empty semesters and null fields without throwing", () => {
    const csv = buildTranscriptCsv(
      fixture({
        name: null,
        studentId: null,
        department: null,
        batch: null,
        semesters: [],
        overallCgpa: null,
        totalCreditsCompleted: 0,
      }),
    );
    assert.ok(csv.includes("Student: —"), csv);
    assert.ok(csv.includes("Student ID: —"), csv);
    assert.ok(csv.endsWith(TRANSCRIPT_DISCLAIMER), csv);
    assertNoLiveFormulas(csv);
  });
});
