/**
 * Landing page copy regression check (owner directive 2026-12-16).
 *
 * - Faculty, not Instructor: nav, spotlight heading and "Show all
 *   faculty"; faculty cards show ONLY the member's name (no
 *   "No courses listed yet." line, no designation/department line).
 * - About Us shows the 01–04 feature list, not live catalogue metrics.
 * - Courses shows a handful of published-routine courses with
 *   "Show all courses" → /login, and the exact empty-state copy.
 * Only rendered copy is checked: comments are stripped first (the
 * invisible id="instructors" anchor is allowed to stay).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sessionLabel } from "../lib/catalog/session-label.ts";

const LANDING = join(fileURLToPath(new URL(".", import.meta.url)), "landing-page.tsx");

async function renderedSource(): Promise<string> {
  const raw = await readFile(LANDING, "utf8");
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ");
}

describe("landing page copy (2026-12-16)", () => {
  it("says Faculty everywhere and never Instructor in rendered copy", async () => {
    const src = await renderedSource();
    assert.equal(/instructor/i.test(src.replaceAll('scrollToSection("instructors")', "").replace('id="instructors"', "")), false);
    assert.ok(src.includes("Faculty spotlight"));
    assert.ok(src.includes("Show all faculty"));
    // Nav label (desktop + mobile).
    assert.equal(src.split("> Faculty <").length - 1 >= 2 || (src.match(/> Faculty </g) ?? []).length >= 2, true);
  });

  it("faculty cards show only the name — no courses/designation line under it", async () => {
    const src = await renderedSource();
    assert.equal(src.includes("No courses listed yet"), false);
    assert.equal(src.includes("coursesTaught"), false);
    assert.equal(src.includes("person.designation"), false);
    assert.ok(src.includes("{person.name}"));
  });

  it("about section is the 01–04 feature list, with no live metrics labels", async () => {
    const src = await renderedSource();
    for (const label of [
      "Departments in the catalogue",
      "Courses offered in the current session",
      ">Approved faculty members<",
      "Published routines and results",
      "Catalogue figures",
      "Direct instructor updates",
    ]) {
      assert.equal(src.includes(label), false, `metrics/old copy still present: ${label}`);
    }
    for (const copy of [
      "01",
      "Smart Class & Exam Routines",
      "Automated section-wise class schedules, sessional lab timings, and exam calendars.",
      "02",
      "Verified Academic Network",
      "Student ID card verification ensuring an authentic campus community for students and faculty.",
      "03",
      "Result & Transcript Parsing",
      "Instant semester result sheet parsing with GPA and credit progress tracking.",
      "04",
      "Direct Faculty Announcements",
      "Centralized course updates, lab notices, and academic advisories in one place.",
      "Structured learning for every semester",
      "Automated Routines",
      "Section-wise schedules & lab timings",
      "ID-Verified Access",
      "Authentic student & faculty portal",
    ]) {
      assert.ok(src.includes(copy), `missing about copy: ${copy}`);
    }
  });

  it("courses shows a handful, Show all courses goes to login, exact empty state", async () => {
    const src = await renderedSource();
    assert.ok(src.includes("catalog.courses.slice(0, 6)"));
    assert.ok(src.includes("Show all courses"));
    assert.equal(src.includes("No courses published yet"), false);
    assert.ok(src.includes("Upcoming Session Catalogue"));
    assert.ok(
      src.includes(
        "Course listings and syllabi for the current semester are being finalized by faculty.",
      ),
    );
  });

  it("renders the session name once in the hero and Courses heading", async () => {
    assert.equal(
      sessionLabel({ name: "Autumn 2026", term: "Autumn", year: 2026 }),
      "Autumn 2026",
    );
    assert.equal(
      sessionLabel({ name: "Autumn", term: "Autumn", year: 2026 }),
      "Autumn 2026",
    );
    assert.equal(
      sessionLabel({ name: "2026 Autumn", term: "Autumn", year: 2026 }),
      "2026 Autumn",
    );
    assert.equal(
      sessionLabel({ name: "Main Session", term: "Autumn", year: 2026 }),
      "Main Session · Autumn 2026",
    );

    const src = await renderedSource();
    assert.equal(src.match(/sessionLabel\(catalog\.session\)/g)?.length, 2);
    assert.equal(src.includes("catalog.session.term"), false);
    assert.equal(src.includes("catalog.session.year"), false);
  });

  it("omits the course faculty line instead of showing assignment pending", async () => {
    const src = await renderedSource();
    assert.equal(src.includes("Faculty assignment pending"), false);
    assert.ok(src.includes("{course.facultyName ? ("));
    assert.ok(src.includes("{course.facultyName}"));
  });

});
