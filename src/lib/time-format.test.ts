import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  formatDateClock12h,
  formatDateTime12h,
  formatTime12h,
  formatTimeRange12h,
} from "./time-format.ts";

describe("12-hour time display", () => {
  it("converts stored 24-hour routine times", () => {
    assert.equal(formatTime12h("13:00"), "1:00 PM");
    assert.equal(formatTime12h("12:00"), "12:00 PM");
    assert.equal(formatTime12h("00:30"), "12:30 AM");
    assert.equal(formatTime12h("09:05"), "9:05 AM");
    assert.equal(formatTime12h("15:00:00"), "3:00 PM");
  });

  it("formats ranges and leaves unrecognised values visible", () => {
    assert.equal(formatTimeRange12h("13:00", "14:30"), "1:00 PM–2:30 PM");
    assert.equal(formatTimeRange12h("11:30", "12:00"), "11:30 AM–12:00 PM");
    assert.equal(formatTimeRange12h("13:00", null), "1:00 PM");
    assert.equal(formatTime12h("not-a-time"), "not-a-time");
    assert.equal(formatTime12h(null), "");
  });

  it("formats Date clocks and date-times in 12-hour form", () => {
    assert.equal(formatDateClock12h(new Date(2026, 11, 16, 13, 5)), "1:05 PM");
    assert.equal(
      formatDateTime12h(new Date(2026, 11, 16, 0, 30)),
      "16 Dec 2026, 12:30 AM",
    );
    assert.equal(formatDateTime12h("not-a-date"), "not-a-date");
  });
});
