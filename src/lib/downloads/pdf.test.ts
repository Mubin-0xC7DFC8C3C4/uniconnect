/**
 * PDF generator basics (D10): valid header/structure, text present,
 * multi-page output, escaping, and the document builders.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildPdf, bytesToBase64, sanitizePdfText } from "./pdf.ts";
import * as pdfjsLib from "pdfjs-dist/legacy/build/pdf.mjs";
import {
  buildFacultyRoutinePdf,
  buildStudentResultPdf,
  buildStudentRoutinePdf,
} from "./documents.ts";

function text(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("latin1");
}

async function extractedItems(bytes: Uint8Array) {
  const loadingTask = pdfjsLib.getDocument({ data: new Uint8Array(bytes) });
  const doc = await loadingTask.promise;
  const items: { text: string; x: number; y: number; page: number }[] = [];
  try {
    for (let pageNo = 1; pageNo <= doc.numPages; pageNo += 1) {
      const page = await doc.getPage(pageNo);
      const content = await page.getTextContent();
      for (const item of content.items) {
        if (!("str" in item) || typeof item.str !== "string" || !item.str) continue;
        const transform = item.transform as unknown as number[];
        items.push({ text: item.str, x: transform[4], y: transform[5], page: pageNo });
      }
    }
  } finally {
    await loadingTask.destroy();
  }
  return items;
}

describe("buildPdf", () => {
  it("produces a structurally valid PDF with the text present", () => {
    const bytes = buildPdf({
      title: "Class Routine",
      subtitle: "Metropolitan University",
      lines: [{ text: "Sunday", bold: true }, { text: "09:00-10:30 CSE-401 Room 503" }],
    });
    const pdf = text(bytes);
    assert.ok(pdf.startsWith("%PDF-1.4\n"), "PDF header");
    assert.ok(pdf.includes("/Type /Catalog"));
    assert.ok(pdf.includes("/BaseFont /Helvetica"));
    assert.ok(pdf.includes("(Class Routine)"));
    assert.ok(pdf.includes("(09:00-10:30 CSE-401 Room 503)"));
    assert.ok(pdf.includes("Page 1 of 1"));
    assert.ok(pdf.trimEnd().endsWith("%%EOF"));
    // xref offsets must point at the objects they index.
    const xrefAt = Number(/startxref\n(\d+)/.exec(pdf)?.[1]);
    assert.equal(pdf.slice(xrefAt, xrefAt + 4), "xref");
    for (const m of pdf.matchAll(/^(\d{10}) 00000 n $/gm)) {
      const offset = Number(m[1]);
      assert.match(pdf.slice(offset, offset + 12), /^\d+ 0 obj/, `offset ${offset}`);
    }
  });

  it("paginates long documents and numbers every page", () => {
    const lines = Array.from({ length: 200 }, (_, i) => ({ text: `Line ${i + 1} of the document` }));
    const pdf = text(buildPdf({ title: "Long", lines }));
    assert.ok(pdf.includes("(Line 1 of the document)"));
    assert.ok(pdf.includes("(Line 200 of the document)"));
    assert.match(pdf, /Page 1 of [2-9]/);
    assert.ok((pdf.match(/\/Type \/Page[^s]/g) ?? []).length >= 2, "multiple pages");
  });

  it("escapes PDF string delimiters and sanitizes non-latin-1 text", () => {
    const pdf = text(
      buildPdf({ title: "T (x) \\ y", lines: [{ text: "Grade — A+ · “good” — বাংলা" }] }),
    );
    assert.ok(pdf.includes("(T \\(x\\) \\\\ y)"));
    assert.ok(pdf.includes('Grade - A+ - "good" - '));
    assert.equal(sanitizePdfText("a—b·c"), "a-b-c");
  });

  it("wraps long lines instead of overflowing the page", () => {
    const long = "word ".repeat(60).trim();
    const pdf = text(buildPdf({ title: "Wrap", lines: [{ text: long }] }));
    const shown = [...pdf.matchAll(/\((word[^)]*)\) Tj/g)].map((m) => m[1]);
    assert.ok(shown.length >= 3, "long line wrapped into several shown lines");
    assert.ok(shown.every((s) => s.length <= 100));
  });

  it("draws a bordered landscape table with the header once", () => {
    const bytes = buildPdf({
      title: "Timetable",
      lines: [],
      orientation: "landscape",
      blocks: [
        {
          kind: "table",
          columns: [{ header: "Day" }, { header: "1:00 PM-2:30 PM" }],
          rows: [
            ["Sunday", "CSE-401"],
            ["Monday", "CSE-402"],
          ],
          firstColumnBold: true,
        },
      ],
    });
    const pdf = text(bytes);
    assert.ok(pdf.includes("/MediaBox [0 0 841.89 595.28]"));
    assert.equal(pdf.match(/\(Day\)/g)?.length, 1);
    assert.ok((pdf.match(/ re B/g) ?? []).length >= 6, "header and body cells are bordered");
  });

  it("base64 round-trips", () => {
    const bytes = buildPdf({ title: "X", lines: [{ text: "hello" }] });
    assert.deepEqual(Buffer.from(bytesToBase64(bytes), "base64"), Buffer.from(bytes));
  });
});

describe("document builders", () => {
  it("student routine PDF is a weekly timetable grid with 12-hour slots", async () => {
    const file = buildStudentRoutinePdf({
      studentId: "232-115-001",
      name: "Student A",
      batchNo: 60,
      section: "A",
      sessionName: "Autumn 2026",
      versionNo: 2,
      publishedAt: "2026-12-01T00:00:00.000Z",
      enrolled: true,
      entries: [
        {
          dayOfWeek: 0,
          dayName: "Sunday",
          startTime: "09:00",
          endTime: "10:30",
          courseCode: "CSE-401",
          courseTitle: "Artificial Intelligence",
          room: "503",
          facultyShortForm: "GMN",
        },
        {
          dayOfWeek: 1,
          dayName: "Monday",
          startTime: "13:00",
          endTime: "14:30",
          courseCode: "CSE-402",
          courseTitle: "Database Systems",
          room: "408",
          facultyShortForm: "TJN",
        },
      ],
    });
    assert.equal(file.filename, "routine-232-115-001.pdf");
    const pdf = text(file.bytes);
    for (const day of ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday"]) {
      assert.ok(pdf.includes(`(${day})`), day);
    }
    assert.ok(pdf.includes("(Day)"));
    assert.ok(pdf.includes("(9:00 AM-10:30 AM)"));
    assert.ok(pdf.includes("(1:00 PM-2:30 PM)"));
    assert.equal(pdf.includes("13:00"), false);
    assert.ok(pdf.includes("CSE-401 - Artificial Intelligence"));
    assert.ok(pdf.includes("Room 503 | Teacher GMN"));

    const items = await extractedItems(file.bytes);
    const find = (value: string) => items.find((item) => item.text === value);
    const dayHeader = find("Day");
    const morning = find("9:00 AM-10:30 AM");
    const afternoon = find("1:00 PM-2:30 PM");
    const sunday = find("Sunday");
    const monday = find("Monday");
    assert.ok(dayHeader && morning && afternoon && sunday && monday);
    assert.ok(dayHeader.x < morning.x && morning.x < afternoon.x, "slot columns run left to right");
    assert.ok(dayHeader.y > sunday.y && sunday.y > monday.y, "day rows run top to bottom");
  });

  it("student result PDF carries CGPA and per-semester grades", () => {
    const file = buildStudentResultPdf({
      studentId: "232-115-001",
      name: "Student A",
      department: "CSE",
      batch: "60",
      section: "A",
      overallCgpa: 3.38,
      cgpaBlockedReason: null,
      cgpaNote: "Calculated on standard 4.00 scale",
      totalCreditsCompleted: 3,
      semesters: [
        {
          semesterId: "sem1",
          semesterName: "3rd year 1st term",
          sessionName: "Spring 2026",
          gpa: 3.38,
          creditsAttempted: 3,
          creditsCompleted: 3,
          finalized: false,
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
        },
      ],
    });
    assert.equal(file.filename, "result-232-115-001.pdf");
    const pdf = text(file.bytes);
    assert.ok(pdf.includes("Overall CGPA: 3.38"));
    assert.ok(pdf.includes("(Course)"));
    assert.ok(pdf.includes("(Credit)"));
    assert.ok(pdf.includes("(Grade)"));
    assert.ok(pdf.includes("CSE-134 - Data Structure Lab"));
    assert.ok(pdf.includes("(A-)"));
  });

  it("faculty routine PDF is a timetable grid with 12-hour slots", () => {
    const file = buildFacultyRoutinePdf({
      hostFacultyProfileId: "fp1",
      linkedOfferingIds: [],
      shortForm: "GMN",
      shortFormClaimed: true,
      versions: [{ id: "v1", versionNo: 1, sessionName: "Autumn 2026", publishedAt: null }],
      entries: [
        {
          id: "e1",
          dayOfWeek: 2,
          dayName: "Tuesday",
          startTime: "12:00",
          endTime: "13:30",
          room: "408",
          batchNo: 60,
          batchLabel: "60 A",
          section: "A",
          courseCode: "CSE-401",
          courseTitle: "Artificial Intelligence",
          courseShortForm: "AI",
          facultyShortForm: "GMN",
          courseOfferingId: null,
          routineUploadId: "u1",
          routineVersionId: "v1",
          versionNo: 1,
          sessionName: "Autumn 2026",
          publishedAt: null,
          matchedVia: "short_form",
        },
      ],
    });
    assert.equal(file.filename, "faculty-routine-GMN.pdf");
    const pdf = text(file.bytes);
    assert.ok(pdf.includes("(Day)"));
    assert.ok(pdf.includes("(12:00 PM-1:30 PM)"));
    assert.equal(pdf.includes("13:30"), false);
    assert.ok(pdf.includes("(Tuesday)"));
    assert.ok(pdf.includes("Batch 60 \\(A\\)"));
    assert.ok(pdf.includes("Room 408"));
  });
});
