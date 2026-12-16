/**
 * Pure data helpers for the student/faculty charts (D11). Kept
 * separate from the SVG components so the aggregation rules are
 * unit-testable without a DOM.
 */

export interface GpaPoint {
  label: string;
  gpa: number;
}

/** GPA per semester, skipping semesters with no calculated GPA. */
export function gpaPoints(
  semesters: { semesterName: string | null; sessionName: string | null; gpa: number | null }[],
): GpaPoint[] {
  return semesters
    .filter((s): s is typeof s & { gpa: number } => s.gpa !== null && Number.isFinite(s.gpa))
    .map((s) => ({
      label: s.semesterName ?? s.sessionName ?? "Semester",
      gpa: Math.min(4, Math.max(0, s.gpa)),
    }));
}

export interface GradeCount {
  grade: string;
  count: number;
}

const GRADE_ORDER = ["A+", "A", "A-", "B+", "B", "B-", "C+", "C", "D", "F"];

/** Grade distribution from individual letter grades, in grade order. */
export function gradeDistribution(grades: (string | null | undefined)[]): GradeCount[] {
  const counts = new Map<string, number>();
  for (const raw of grades) {
    const grade = (raw ?? "").trim().toUpperCase();
    if (!grade) continue;
    // Retake/supplementary fail markers (F*(R), F*(S)) count as F.
    const key = grade.startsWith("F") ? "F" : grade;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const ordered = GRADE_ORDER.filter((g) => counts.has(g)).map((g) => ({
    grade: g,
    count: counts.get(g) ?? 0,
  }));
  const extras = [...counts.entries()]
    .filter(([g]) => !GRADE_ORDER.includes(g))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([grade, count]) => ({ grade, count }));
  return [...ordered, ...extras];
}

/** Merge per-course grade distributions (faculty summaries) into one. */
export function mergeDistributions(
  distributions: Record<string, number>[],
): GradeCount[] {
  const grades: string[] = [];
  for (const dist of distributions) {
    for (const [grade, count] of Object.entries(dist)) {
      for (let i = 0; i < count; i++) grades.push(grade);
    }
  }
  return gradeDistribution(grades);
}

export interface AttendanceBreakdown {
  present: number;
  late: number;
  absent: number;
  total: number;
  /** Attended (present + late) as a percentage, null when no classes. */
  attendedPct: number | null;
}

export function attendanceBreakdown(
  history: { status: "PRESENT" | "LATE" | "ABSENT" }[],
): AttendanceBreakdown {
  let present = 0;
  let late = 0;
  let absent = 0;
  for (const row of history) {
    if (row.status === "PRESENT") present++;
    else if (row.status === "LATE") late++;
    else absent++;
  }
  const total = present + late + absent;
  return {
    present,
    late,
    absent,
    total,
    attendedPct: total > 0 ? Math.round(((present + late) / total) * 1000) / 10 : null,
  };
}
