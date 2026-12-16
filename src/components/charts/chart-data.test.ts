/** Chart aggregation rules (D11), including empty/single-point data. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  attendanceBreakdown,
  gpaPoints,
  gradeDistribution,
  mergeDistributions,
} from "./chart-data.ts";

describe("chart data", () => {
  it("gpaPoints skips missing GPAs and clamps to the 0-4 scale", () => {
    assert.deepEqual(gpaPoints([]), []);
    assert.deepEqual(
      gpaPoints([
        { semesterName: "Sem 1", sessionName: null, gpa: 3.5 },
        { semesterName: "Sem 2", sessionName: null, gpa: null },
        { semesterName: null, sessionName: "Spring 2026", gpa: 4.2 },
      ]),
      [
        { label: "Sem 1", gpa: 3.5 },
        { label: "Spring 2026", gpa: 4 },
      ],
    );
  });

  it("gradeDistribution orders grades and folds fail markers into F", () => {
    assert.deepEqual(gradeDistribution([]), []);
    assert.deepEqual(gradeDistribution(["B+", "A+", null, "A+", "F*(R)", "f"]), [
      { grade: "A+", count: 2 },
      { grade: "B+", count: 1 },
      { grade: "F", count: 2 },
    ]);
  });

  it("mergeDistributions combines per-course summaries", () => {
    assert.deepEqual(mergeDistributions([{ "A+": 2, B: 1 }, { "A+": 1, "F*(S)": 3 }]), [
      { grade: "A+", count: 3 },
      { grade: "B", count: 1 },
      { grade: "F", count: 3 },
    ]);
    assert.deepEqual(mergeDistributions([]), []);
  });

  it("attendanceBreakdown counts present/late/absent; empty is safe", () => {
    assert.deepEqual(attendanceBreakdown([]), {
      present: 0,
      late: 0,
      absent: 0,
      total: 0,
      attendedPct: null,
    });
    const b = attendanceBreakdown([
      { status: "PRESENT" },
      { status: "PRESENT" },
      { status: "LATE" },
      { status: "ABSENT" },
    ]);
    assert.deepEqual(b, { present: 2, late: 1, absent: 1, total: 4, attendedPct: 75 });
  });
});
