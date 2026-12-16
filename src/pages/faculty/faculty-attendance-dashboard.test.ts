/**
 * Faculty attendance + dashboard fix package (owner, 2026-12-16):
 * duplicate student rows, hyphenated student IDs, Present/Late/
 * Absent pill colours, course name printed once, and the
 * "no classes today" empty state. Pure helpers are tested
 * directly; page wiring is pinned by source (no renderer under
 * plain `node --test`, same approach as faculty-frontend.test.ts).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  attendanceDayCheck,
  courseCardLines,
  courseHeading,
  dedupeStudentsByRef,
  formatStudentId,
  type WeeklyClassSlot,
} from "./faculty-format.ts";

const here = dirname(fileURLToPath(import.meta.url));
const read = (name: string) => readFileSync(join(here, name), "utf8");

describe("student ID formatting", () => {
  it("hyphenates a 9-digit ID", () => {
    assert.equal(formatStudentId("232115310"), "232-115-310");
  });
  it("leaves other formats untouched", () => {
    assert.equal(formatStudentId("232-115-310"), "232-115-310");
    assert.equal(formatStudentId("12345"), "12345");
    assert.equal(formatStudentId("MU-2023-001"), "MU-2023-001");
    assert.equal(formatStudentId(""), "");
    assert.equal(formatStudentId(null), "");
    assert.equal(formatStudentId(undefined), "");
  });
});

describe("roster dedupe", () => {
  it("lists a student enrolled in 6 courses once, order preserved", () => {
    const rows = Array.from({ length: 6 }, () => ({
      studentRef: "user-1",
      studentId: "232115310",
    }));
    rows.push({ studentRef: "user-2", studentId: "232115311" });
    const deduped = dedupeStudentsByRef(rows);
    assert.equal(deduped.length, 2);
    assert.equal(deduped[0].studentRef, "user-1");
    assert.equal(deduped[1].studentRef, "user-2");
  });
});

describe("course name printed once", () => {
  it("heading: code · title when genuinely different", () => {
    assert.equal(courseHeading("CSE-300", "Web+Project Lab"), "CSE-300 · Web+Project Lab");
  });
  it("heading: placeholder code == title shows once", () => {
    assert.equal(courseHeading("Web+Project Lab", "Web+Project Lab"), "Web+Project Lab");
    assert.equal(courseHeading("DBMS", "DBMS"), "DBMS");
    assert.equal(courseHeading("dbms", " DBMS "), "DBMS");
  });
  it("heading: missing side falls back to the other", () => {
    assert.equal(courseHeading("", "DBMS"), "DBMS");
    assert.equal(courseHeading("CSE-300", ""), "CSE-300");
    assert.equal(courseHeading(null, null), "");
  });
  it("card lines: code first, name second", () => {
    assert.deepEqual(courseCardLines("CSE-421", "Database Systems"), {
      primary: "CSE-421",
      secondary: "Database Systems",
    });
  });
  it("card lines: no distinct code shows the name once", () => {
    assert.deepEqual(courseCardLines("DBMS", "DBMS"), { primary: "DBMS", secondary: null });
    assert.deepEqual(courseCardLines("", "DBMS"), { primary: "DBMS", secondary: null });
    assert.deepEqual(courseCardLines(null, "Web+Project Lab"), {
      primary: "Web+Project Lab",
      secondary: null,
    });
  });
});

// Weekly pattern shaped like the production GMN timetable:
// Wednesday DBMS, Thursday 15:00 Web+Project Lab (combined D–G).
const pattern: WeeklyClassSlot[] = [
  { dayOfWeek: 3, startTime: "13:30", endTime: "15:00", courseCode: "DBMS", courseTitle: "DBMS", batch: "62", section: "B", room: "502" },
  { dayOfWeek: 4, startTime: "15:00", endTime: "16:30", courseCode: "Web+Project Lab", courseTitle: "Web+Project Lab", batch: "60", section: "D", room: "307" },
  { dayOfWeek: 4, startTime: "15:00", endTime: "16:30", courseCode: "Web+Project Lab", courseTitle: "Web+Project Lab", batch: "60", section: "E", room: "307" },
  { dayOfWeek: 0, startTime: "12:00", endTime: "13:30", courseCode: "DBMS", courseTitle: "DBMS", batch: "62", section: "B", room: "505" },
];

describe("attendance day check", () => {
  it("a scheduled weekday has classes (Wed 2026-12-16, Thu 2026-12-17)", () => {
    assert.equal(attendanceDayCheck(pattern, "2026-12-16").hasClass, true);
    const thu = attendanceDayCheck(pattern, "2026-12-17");
    assert.equal(thu.hasClass, true);
    assert.equal(thu.classes.length, 2); // combined sections both stay
  });
  it("Friday has no class; next class is Sunday", () => {
    const fri = attendanceDayCheck(pattern, "2026-12-18");
    assert.equal(fri.hasClass, false);
    assert.equal(fri.next?.date, "2026-12-20");
    assert.equal(fri.next?.slot.courseCode, "DBMS");
    assert.equal(fri.next?.slot.section, "B");
  });
  it("next class after a class day is the following scheduled day", () => {
    const wed = attendanceDayCheck(pattern, "2026-12-16");
    assert.equal(wed.next?.date, "2026-12-17");
    assert.equal(wed.next?.slot.startTime, "15:00");
  });
  it("empty pattern: no class, no next class", () => {
    const check = attendanceDayCheck([], "2026-12-16");
    assert.equal(check.hasClass, false);
    assert.equal(check.next, null);
  });
  it("invalid date is safe", () => {
    assert.equal(attendanceDayCheck(pattern, "2026-02-30").hasClass, false);
    assert.equal(attendanceDayCheck(pattern, "not-a-date").next, null);
  });
});

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
  const [r, g, b] = channels.map((c) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(fg: string, bg: string): number {
  const [hi, lo] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
  return (hi + 0.05) / (lo + 0.05);
}

describe("attendance pill colours (WCAG AA, both themes)", () => {
  it("selected pills clear 4.5:1", () => {
    // Tailwind emerald-800 / amber-400 + amber-950 / rose-700.
    assert.ok(contrast("#FFFFFF", "#065F46") >= 4.5, "Present");
    assert.ok(contrast("#451A03", "#FBBF24") >= 4.5, "Late");
    assert.ok(contrast("#FFFFFF", "#BE123C") >= 4.5, "Absent");
  });
  it("unselected pill text clears 4.5:1 on light and dark surfaces", () => {
    assert.ok(contrast("#14140F", "#FFFFFF") >= 4.5);
    assert.ok(contrast("#F5F4F0", "#171715") >= 4.5);
  });
  it("workspace page wires the three selected colours + clean unselected pill", () => {
    const ws = read("faculty-workspace-page.tsx");
    assert.ok(ws.includes("border-emerald-800 bg-emerald-800 text-white"));
    assert.ok(ws.includes("border-amber-400 bg-amber-400 text-amber-950"));
    assert.ok(ws.includes("border-rose-700 bg-rose-700 text-white"));
    assert.ok(ws.includes("rounded-full border"));
    assert.ok(ws.includes("border-line bg-surface text-fg"));
  });
});

describe("page wiring", () => {
  const exact = "আজকে আপনার কোনো ক্লাস নেই (No classes scheduled for today)";
  it("attendance index shows the exact empty-state text + view-past escape", () => {
    const att = read("faculty-attendance-page.tsx");
    assert.ok(att.includes(exact));
    assert.ok(att.includes("View past attendance"));
    assert.ok(att.includes("attendanceDayCheck(pattern, date)"));
  });
  it("workspace shows the exact empty-state text instead of the sheet", () => {
    const ws = read("faculty-workspace-page.tsx");
    assert.ok(ws.includes(exact));
    assert.ok(ws.includes("View past attendance"));
  });
  it("workspace header is code · title once, IDs hyphenated, save top + bottom", () => {
    const ws = read("faculty-workspace-page.tsx");
    assert.ok(ws.includes("title={courseHeading(c.courseCode, c.courseTitle)}"));
    assert.ok(!ws.includes("${c.courseCode} — ${c.courseTitle}"));
    assert.ok(ws.includes("formatStudentId(s.studentId)"));
    assert.ok(ws.includes("formatStudentId(e.studentId)"));
    // Top save and bottom save (beside mark-everyone) share one handler.
    assert.equal(ws.split("onClick={saveAttendance}").length - 1, 2);
    assert.ok(ws.includes("Mark everyone present"));
  });
  it("dashboard cards use code-then-name lines, never name twice", () => {
    const dash = read("faculty-dashboard-page.tsx");
    assert.ok(dash.includes("courseCardLines(c.courseCode, c.courseTitle)"));
    assert.ok(!dash.includes("<b>{c.courseCode}</b>"));
    assert.ok(!dash.includes("{c.courseTitle}</strong>"));
  });
});
