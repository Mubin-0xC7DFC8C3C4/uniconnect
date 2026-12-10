/**
 * Day-navigation helpers (Phase 2C, PDF p. 3 `<< Today >>`).
 *
 * Pure functions: Previous / Today / Next move one calendar day,
 * Friday and Saturday are honest empty days (never skipped), week
 * boundaries behave (Thursday → Friday is empty; Saturday → Sunday
 * starts the next academic week; Sunday → Previous is Saturday).
 * Dates format en-GB.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  dayOfWeek,
  formatDayDate,
  formatShortDate,
  isAcademicDay,
  parseLocalDate,
  shiftDay,
  todayIso,
} from "./day-nav.ts";

describe("day navigation (faculty routine)", () => {
  it("maps ISO dates to Sunday–Saturday day numbers", () => {
    // 2026-12-06 is a Sunday; 2026-12-07 a Monday (verified against
    // the calendar: 7 Dec 2026 is a Monday).
    assert.equal(dayOfWeek("2026-12-06"), 0);
    assert.equal(dayOfWeek("2026-12-07"), 1);
    assert.equal(dayOfWeek("2026-12-10"), 4);
    assert.equal(dayOfWeek("2026-12-11"), 5);
    assert.equal(dayOfWeek("2026-12-12"), 6);
    assert.equal(dayOfWeek("not-a-date"), null);
    assert.equal(dayOfWeek("2026-02-30"), null);
  });

  it("shifts one calendar day at a time and never skips Friday/Saturday", () => {
    assert.equal(shiftDay("2026-12-10", 1), "2026-12-11", "Thursday -> Friday");
    assert.equal(shiftDay("2026-12-11", 1), "2026-12-12", "Friday -> Saturday");
    assert.equal(shiftDay("2026-12-12", 1), "2026-12-13", "Saturday -> Sunday (next week)");
    assert.equal(shiftDay("2026-12-06", -1), "2026-12-05", "Sunday -> Saturday (previous week)");
    assert.equal(shiftDay("2026-12-31", 1), "2027-01-01", "year boundary");
  });

  it("Friday and Saturday are not academic days; Sunday–Thursday are", () => {
    for (const d of ["2026-12-06", "2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10"]) {
      assert.equal(isAcademicDay(d), true, `${d} should be an academic day`);
    }
    assert.equal(isAcademicDay("2026-12-11"), false, "Friday has no classes");
    assert.equal(isAcademicDay("2026-12-12"), false, "Saturday has no classes");
  });

  it("formats day + date en-GB", () => {
    assert.equal(formatDayDate("2026-12-07"), "Monday, 7 December 2026");
    assert.equal(formatDayDate("2026-12-11"), "Friday, 11 December 2026");
    assert.equal(formatShortDate("2026-12-07"), "7 Dec 2026");
    assert.equal(formatDayDate("bogus"), "bogus");
  });

  it("todayIso is a valid ISO date for the current local day", () => {
    const today = todayIso();
    assert.match(today, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(parseLocalDate(today) !== null);
    assert.equal(dayOfWeek(today), new Date().getDay());
  });
});
