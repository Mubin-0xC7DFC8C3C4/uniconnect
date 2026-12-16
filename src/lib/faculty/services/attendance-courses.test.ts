/**
 * Faculty attendance roster dedupe + dashboard slot merge
 * (owner fix package 2026-12-16).
 *
 * - Duplicate student rows: enrollments are per course offering,
 *   the roster query filters batch+section only, so one student
 *   enrolled in 6 courses listed 6 times (production-verified:
 *   6 rows / 6 distinct offerings / no exact duplicates). The
 *   service dedupes by student; no rows are deleted.
 * - Thursday overlap: stale workspace-schedule slots from a
 *   superseded routine version (Thu 12:00 + 13:30, room 408,
 *   sections D/E/F/G) printed beside the current routine's
 *   Thu 15:00 room 307 combined class. The merge drops stale
 *   slots, never repeats identical duplicates, and keeps genuine
 *   distinct combined sections.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dedupeRoster } from "./attendance.ts";
import { courseHeading, mergeWeeklyClasses, type DashboardClass } from "./courses.ts";

describe("dedupeRoster", () => {
  it("a student enrolled in 6 offerings appears once", () => {
    const roster = Array.from({ length: 6 }, () => ({
      studentRef: "user-1",
      studentNumber: "232115310",
      name: "Student One",
    }));
    roster.push({ studentRef: "user-2", studentNumber: "232115311", name: "Student Two" });
    const deduped = dedupeRoster(roster);
    assert.equal(deduped.length, 2);
    assert.deepEqual(
      deduped.map((s) => s.studentNumber),
      ["232115310", "232115311"],
    );
  });
  it("empty and already-unique rosters pass through", () => {
    assert.deepEqual(dedupeRoster([]), []);
    const roster = [{ studentRef: "a" }, { studentRef: "b" }];
    assert.deepEqual(dedupeRoster(roster), roster);
  });
});

describe("courseHeading (server)", () => {
  it("code · title when different, name once when placeholder-equal", () => {
    assert.equal(courseHeading("CSE-300", "Web+Project Lab"), "CSE-300 · Web+Project Lab");
    assert.equal(courseHeading("Web+Project Lab", "Web+Project Lab"), "Web+Project Lab");
    assert.equal(courseHeading("DBMS", "DBMS"), "DBMS");
    assert.equal(courseHeading("", "DBMS"), "DBMS");
    assert.equal(courseHeading(null, null), "");
  });
});

type Slot = DashboardClass & { dayOfWeek: number };
const slot = (over: Partial<Slot>): Slot => ({
  dayOfWeek: 4,
  sectionCourseId: "ws-1",
  courseCode: "Web+Project Lab",
  courseTitle: "Web+Project Lab",
  batch: "60",
  section: "D",
  startTime: "15:00",
  endTime: "16:30",
  room: "307",
  sessionStatus: null,
  source: "assignment",
  ...over,
});

describe("mergeWeeklyClasses — Thursday stale slots", () => {
  // Current routine (v2): Thu 15:00–16:30 room 307, sections D/E/F/G.
  const routine: Slot[] = ["D", "E", "F", "G"].map((section) =>
    slot({ section, sectionCourseId: null, source: "routine" }),
  );
  // Workspace schedules: the current slot plus stale v1 slots
  // Thu 12:00–13:30 and 13:30–15:00 in room 408, same sections.
  const assignment: Slot[] = ["D", "E", "F", "G"].flatMap((section) => [
    slot({ section, sectionCourseId: `ws-${section}` }),
    slot({ section, sectionCourseId: `ws-${section}`, startTime: "12:00", endTime: "13:30", room: "408" }),
    slot({ section, sectionCourseId: `ws-${section}`, startTime: "13:30", endTime: "15:00", room: "408" }),
  ]);

  it("drops stale superseded slots, keeps genuine combined sections once", () => {
    const merged = mergeWeeklyClasses(assignment, routine);
    assert.equal(merged.length, 4);
    assert.deepEqual(
      merged.map((c) => c.section).sort(),
      ["D", "E", "F", "G"],
    );
    assert.ok(merged.every((c) => c.startTime === "15:00" && c.room === "307"));
    // Assignment rows win, so each card keeps its workspace link.
    assert.ok(merged.every((c) => c.sectionCourseId !== null));
  });

  it("identical duplicates never repeat in a slot", () => {
    const merged = mergeWeeklyClasses(
      [slot({}), slot({}), slot({ sectionCourseId: "ws-other" })],
      [slot({ sectionCourseId: null, source: "routine" }), slot({ sectionCourseId: null, source: "routine" })],
    );
    assert.equal(merged.length, 1);
  });

  it("assignment-only classes (no routine entry) keep their slots", () => {
    const adminOnly = slot({
      dayOfWeek: 1,
      courseCode: "CSE-421",
      courseTitle: "Database Systems",
      batch: "62",
      section: "A",
      startTime: "09:00",
      endTime: "10:30",
      room: "501",
    });
    const merged = mergeWeeklyClasses([adminOnly], routine);
    assert.equal(merged.length, 5);
    assert.ok(merged.includes(adminOnly));
  });

  it("routine-only classes still appear", () => {
    const merged = mergeWeeklyClasses([], routine);
    assert.equal(merged.length, 4);
  });
});
