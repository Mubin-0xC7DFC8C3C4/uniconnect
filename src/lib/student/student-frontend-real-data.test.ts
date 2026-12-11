/**
 * Student frontend shows real data (Part 4, 2026-12-11).
 *
 * The dashboard, routine, results, academics, attendance,
 * notifications, profile, events, notices and courses pages were
 * already wired to real server functions in the one-pass work — this
 * file locks that in and proves the remaining demo/placeholder data
 * found in the student frontend is gone:
 *
 * - the app-shell search dialog listed demo courses / notices /
 *   events from `src/data/demo.ts` and called the workspace a
 *   "demonstration" — it now reads the student's own enrolled
 *   courses and the published notices/events;
 * - the app-shell header always showed "Student" because nothing
 *   ever populated the store profile from the server — it now reads
 *   the signed-in student's own profile;
 * - the dashboard routine modal and the routine page hardcoded the
 *   department ("Department of CSE" / "Department of Computer
 *   Science & Engineering") for every student — both now use the
 *   student's own department, or show none when there is none;
 * - the dashboard header duplicated "METROPOLITAN UNIVERSITY" when
 *   the student had no session yet.
 *
 * Static source assertions (same pattern as
 * `src/lib/seed-identity-removal.test.ts`): the repo has no DOM test
 * runner for .tsx, so the wiring is asserted on the source that
 * renders it. The server-side proof that the dashboard payload is
 * real data with clean empty states lives in
 * `src/lib/student/server.test.ts`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const read = (rel: string): string => readFileSync(join(repoRoot, rel), "utf8");

// Every student-facing surface the dashboard links to (plus the shell
// around them). None of these may import the demo dataset.
const STUDENT_SURFACES = [
  "src/pages/dashboard-page.tsx",
  "src/pages/routine-page.tsx",
  "src/pages/results-page.tsx",
  "src/pages/academics-page.tsx",
  "src/pages/attendance-page.tsx",
  "src/pages/notifications-page.tsx",
  "src/pages/profile-page.tsx",
  "src/pages/events-page.tsx",
  "src/pages/notices-page.tsx",
  "src/pages/courses-page.tsx",
  "src/pages/settings-page.tsx",
  "src/components/shell/app-shell.tsx",
  "src/components/shell/search-dialog.tsx",
];

describe("student frontend — no demo data", () => {
  it("no student surface imports the demo dataset", () => {
    for (const rel of STUDENT_SURFACES) {
      // Comments may name the demo file (e.g. "never reads it") —
      // only a real import counts.
      const src = read(rel)
        .replace(/\/\*[\s\S]*?\*\//g, " ")
        .replace(/(^|\s)\/\/[^\n]*/g, " ");
      assert.ok(
        !src.includes("@/data/demo") && !src.includes("data/demo"),
        `${rel} must not import the demo dataset`,
      );
    }
  });

  it("no student surface shows demo / sample copy", () => {
    const forbidden = ["demonstration", "sample workspace", "sample set", "sample timetable"];
    for (const rel of STUDENT_SURFACES) {
      // Comments are developer notes, not rendered copy.
      const src = read(rel)
        .replace(/\/\*[\s\S]*?\*\//g, " ")
        .replace(/(^|\s)\/\/[^\n]*/g, " ");
      for (const phrase of forbidden) {
        assert.ok(
          !src.toLowerCase().includes(phrase),
          `${rel} must not show "${phrase}" to the student`,
        );
      }
    }
  });

  it("no student surface hardcodes a department for every student", () => {
    for (const rel of STUDENT_SURFACES) {
      const src = read(rel)
        .replace(/\/\*[\s\S]*?\*\//g, " ")
        .replace(/(^|\s)\/\/[^\n]*/g, " ");
      assert.ok(
        !src.includes("Department of CSE") &&
          !src.includes("Department of Computer Science"),
        `${rel} must not hardcode a department`,
      );
    }
  });
});

describe("search dialog — real data", () => {
  it("reads enrolled courses and published notices/events from the server", () => {
    const src = read("src/components/shell/search-dialog.tsx");
    assert.ok(
      src.includes('fetchMyCourses'),
      "search dialog must read the student's own enrolled courses",
    );
    assert.ok(
      src.includes('fetchPublishedEventsNews("notice"'),
      "search dialog must read published notices",
    );
    assert.ok(
      src.includes('fetchPublishedEventsNews("event"'),
      "search dialog must read published events",
    );
    assert.ok(
      src.includes("fetchMyCourses().then((res) => res.courses)"),
      "search dialog must use the enrolled-courses payload",
    );
  });

  it("navigates to real records, never demo ids", () => {
    const src = read("src/components/shell/search-dialog.tsx");
    assert.ok(
      src.includes("search: { course: course.code }"),
      "course search must open the real course by its code",
    );
    assert.ok(
      src.includes("search: { notice: notice.id }"),
      "notice search must open the real notice by its id",
    );
    assert.ok(
      src.includes("search: { event: event.id }"),
      "event search must open the real event by its id",
    );
  });

  it("shows loading and failure states in plain language", () => {
    const src = read("src/components/shell/search-dialog.tsx");
    assert.ok(
      src.includes("Loading your courses, notices, and events"),
      "search dialog must show a loading state while fetching",
    );
    assert.ok(
      src.includes("could not be loaded"),
      "search dialog must say so when the fetch fails, not show sample content",
    );
    assert.ok(src.includes("No matches found."), "empty search must say so plainly");
  });
});

describe("app shell — header identity is the real student", () => {
  it("reads the signed-in student's own profile into the header", () => {
    const src = read("src/components/shell/app-shell.tsx");
    assert.ok(
      src.includes("fetchMyProfile"),
      "app shell must fetch the signed-in student's own profile",
    );
    assert.ok(
      src.includes("updateProfile(patch)"),
      "app shell must put the real name / student ID in the header",
    );
    assert.ok(
      src.includes('profile.name || "Student"'),
      "header must still fall back to 'Student' when no real name is available",
    );
  });
});

describe("dashboard + routine — department comes from the real record", () => {
  it("dashboard routine modal shows the student's own department", () => {
    const src = read("src/pages/dashboard-page.tsx");
    assert.ok(
      src.includes("profile.department"),
      "dashboard must read the department from the real profile",
    );
    assert.ok(
      src.includes("Metropolitan University · Department of ${profile.department}"),
      "routine modal header must use the real department",
    );
  });

  it("dashboard header never repeats the university name", () => {
    const src = read("src/pages/dashboard-page.tsx");
    assert.ok(
      !src.includes('?? "METROPOLITAN UNIVERSITY"} · METROPOLITAN UNIVERSITY'),
      "dashboard header must not duplicate the university name when there is no session",
    );
    assert.ok(
      src.includes("profile.sessionName ? `${profile.sessionName} · ` : \"\""),
      "session name must only appear when the student has one",
    );
  });

  it("dashboard still reads the whole page from the real dashboard payload", () => {
    const src = read("src/pages/dashboard-page.tsx");
    assert.ok(
      src.includes("fetchMyDashboard()"),
      "dashboard must load from the real server dashboard function",
    );
    assert.ok(
      src.includes("No routine published yet."),
      "dashboard must show a clean empty state when nothing is published",
    );
    assert.ok(
      src.includes("No notices published yet."),
      "dashboard must show a clean empty state when no notices exist",
    );
    assert.ok(
      src.includes("No events published yet."),
      "dashboard must show a clean empty state when no events exist",
    );
    assert.ok(
      src.includes("No notifications yet."),
      "dashboard must show a clean empty state when the inbox is empty",
    );
  });

  it("routine page reads the department from the student's own profile", () => {
    const src = read("src/pages/routine-page.tsx");
    assert.ok(
      src.includes("fetchMyProfile"),
      "routine page must fetch the student's own profile for the department",
    );
    assert.ok(
      src.includes("Department of ${profile.department}"),
      "routine lede must use the real department",
    );
    assert.ok(
      src.includes("fetchMyRoutine()"),
      "routine page must still load the published routine from the server",
    );
  });
});
