/**
 * CGPA / credit calculation.
 *
 * Owner ruling 2026-12-12 (supersedes the Q-001 policy gate): CGPA
 * is calculated on the standard 4.00 scale — A+ 4.00, A 3.75,
 * A- 3.50, B+ 3.25, B 3.00, B- 2.75, C+ 2.50, C 2.25, D 2.00,
 * F 0.00 — as CGPA = Σ(credit × grade point) / Σ(attempted
 * credits) over the current EFFECTIVE result per course. A
 * retake/supplementary attempt updates the effective result (the
 * latest attempt counts); every attempt stays in history. An F
 * contributes 0 points but its credit stays in the attempted
 * denominator. D and above pass (completed credit); F does not.
 *
 * The standard scale below is the DEFAULT policy: `parsePolicies`
 * returns it when `academic_policies` has no rows, so CGPA is never
 * blocked on configuration again. A configured policy still wins,
 * and a MALFORMED configured policy still fails closed instead of
 * silently falling back — the Admin must fix what they set.
 *
 * Printed GPA/CGPA: the reference result sheet prints NO GPA/CGPA
 * (and no credits) — verified against the sheet — and the parser
 * extracts none, so the calculated value is what students see,
 * labelled "Calculated on standard 4.00 scale". If a future sheet
 * prints a GPA/CGPA, the printed value is primary (owner ruling);
 * that needs a parser + storage change, not a formula change.
 *
 * Credit source: the sheet prints no credits, so auto-seeded
 * courses carry the owner credit rule (2026-12-12: lab 1.5, theory
 * 3 — see `../academic/course-credit.ts`); the Admin can edit any
 * course's credit in Academic management. CGPA computes over
 * records whose course credit is known; a course whose credit is
 * still unset (e.g. Admin cleared it) is excluded and named by
 * count in the student UI, never silently dropped.
 *
 * Pure functions over plain record inputs so the maths is unit-testable
 * without a database.
 */

export interface GradingScaleEntry {
  grade: string; // e.g. "A+", "A", "F"
  point: number; // grade point for the grade
}

export interface GradingPolicy {
  /** Grade -> point map. */
  scale: GradingScaleEntry[];
  /** Letter grades that count as passed (completed credit), e.g. ["A+","A","A-","B+","B","B-","C+","C","D"]. */
  passingGrades: string[];
  /** How retakes count: "latest" (only the newest attempt) or "best" (highest point). */
  retake: "latest" | "best";
  /** Maximum grade point (scale cap, e.g. 4). Used to sanity-check inputs. */
  maxPoint: number;
}

export interface PolicySet {
  gradingScale: GradingPolicy | null;
  passMark: unknown;
  retakePolicy: unknown;
  /** Malformed configured policies only — absent rows use the standard defaults. */
  missing: string[];
  /** True when the standard 4.00 scale supplied any absent policy. */
  usingStandardDefaults: boolean;
}

/** The owner-directed standard 4.00 scale (2026-12-12). */
export const STANDARD_GRADING_POLICY: GradingPolicy = {
  scale: [
    { grade: "A+", point: 4 },
    { grade: "A", point: 3.75 },
    { grade: "A-", point: 3.5 },
    { grade: "B+", point: 3.25 },
    { grade: "B", point: 3 },
    { grade: "B-", point: 2.75 },
    { grade: "C+", point: 2.5 },
    { grade: "C", point: 2.25 },
    { grade: "D", point: 2 },
    { grade: "F", point: 0 },
  ],
  passingGrades: ["A+", "A", "A-", "B+", "B", "B-", "C+", "C", "D"],
  // Retake/supplementary updates the effective result: latest counts.
  retake: "latest",
  maxPoint: 4,
};

export const STANDARD_PASS_MARK = { minimum_grade: "D" } as const;
export const STANDARD_RETAKE_POLICY = { mode: "latest" } as const;

/** Student-facing basis note for a calculated CGPA. */
export const CGPA_STANDARD_SCALE_NOTE = "Calculated on standard 4.00 scale";

/**
 * Read the three policies from academic_policies rows. Absent rows
 * fall back to the owner-directed standard defaults (2026-12-12);
 * a present-but-malformed grading_scale is reported in `missing`
 * and yields no policy (fail closed — never silently substitute a
 * different scale for one the Admin configured wrongly).
 */
export function parsePolicies(
  rows: { key: string; value: unknown }[],
): PolicySet {
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const missing: string[] = [];
  const scaleRaw = byKey.get("grading_scale");
  const passRaw = byKey.get("pass_mark");
  const retakeRaw = byKey.get("retake_policy");
  const usingStandardDefaults =
    scaleRaw === undefined || passRaw === undefined || retakeRaw === undefined;

  let gradingScale: GradingPolicy | null = null;
  if (scaleRaw === undefined) {
    gradingScale = STANDARD_GRADING_POLICY;
  } else if (typeof scaleRaw === "object" && scaleRaw !== null) {
    const s = scaleRaw as Record<string, unknown>;
    const scale = Array.isArray(s.scale) ? (s.scale as GradingScaleEntry[]) : null;
    const passingGrades = Array.isArray(s.passing_grades) ? (s.passing_grades as string[]) : null;
    const retake = s.retake === "best" ? "best" : s.retake === "latest" ? "latest" : null;
    const maxPoint = typeof s.max_point === "number" ? s.max_point : null;
    if (scale && scale.length > 0 && passingGrades && retake && maxPoint !== null) {
      gradingScale = { scale, passingGrades, retake, maxPoint };
    } else {
      missing.push("grading_scale (malformed: needs scale[], passing_grades[], retake, max_point)");
    }
  } else {
    missing.push("grading_scale (malformed: expected an object)");
  }
  return {
    gradingScale,
    passMark: passRaw ?? STANDARD_PASS_MARK,
    retakePolicy: retakeRaw ?? STANDARD_RETAKE_POLICY,
    missing,
    usingStandardDefaults,
  };
}

export interface ResultRowInput {
  studentUserId: string;
  courseId: string;
  credit: number;
  letterGrade: string | null;
  gradePoint: number | null;
  /** 1 = first attempt, 2+ = retake. */
  attemptNo: number;
  /** Ordering within attempts (higher = later). Defaults to attemptNo. */
  sequence?: number;
}

export interface CgpaResult {
  creditsAttempted: number;
  creditsCompleted: number;
  /** Weighted grade-point total (sum of point × credit over counted attempts). */
  totalPoints: number;
  gpa: number | null;
  /** Same as gpa for a single semester; cumulative callers pass all semesters. */
  cgpa: number | null;
  countedAttempts: number;
  failedCredits: number;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Compute GPA/CGPA for one set of result rows (one semester, or all
 * semesters for a cumulative CGPA — the caller selects the rows).
 * Σ(credit × grade point) / Σ(attempted credits) over the effective
 * (policy-selected) attempt per course; F credit stays in the
 * denominator at 0 points. Rows with unknown/non-positive credit
 * are excluded by the caller (and reported there) — a credit is
 * never invented here.
 *
 * Throws only when the policy itself is missing/malformed (a
 * configured-but-broken policy); absent configuration resolves to
 * the standard scale in `parsePolicies`.
 */
export function computeCgpa(rows: ResultRowInput[], policy: GradingPolicy): CgpaResult {
  if (!policy || !Array.isArray(policy.scale) || policy.scale.length === 0) {
    throw new Error("CGPA cannot be calculated: the configured grading_scale policy is malformed");
  }
  const pointByGrade = new Map(policy.scale.map((s) => [s.grade.toUpperCase(), s.point]));
  const passing = new Set(policy.passingGrades.map((g) => g.toUpperCase()));

  // Retake selection: group by course, keep the attempt the policy selects.
  const byCourse = new Map<string, ResultRowInput[]>();
  for (const r of rows) {
    const list = byCourse.get(r.courseId) ?? [];
    list.push(r);
    byCourse.set(r.courseId, list);
  }
  const counted: ResultRowInput[] = [];
  for (const list of byCourse.values()) {
    if (list.length === 1) {
      counted.push(list[0]);
      continue;
    }
    const sorted = [...list].sort(
      (a, b) => (a.sequence ?? a.attemptNo) - (b.sequence ?? b.attemptNo),
    );
    if (policy.retake === "best") {
      let best = sorted[0];
      for (const r of sorted) {
        const p = pointOf(r, pointByGrade);
        const bp = pointOf(best, pointByGrade);
        if (p !== null && (bp === null || p > bp)) best = r;
      }
      counted.push(best);
    } else {
      counted.push(sorted[sorted.length - 1]); // latest attempt
    }
  }

  let creditsAttempted = 0;
  let creditsCompleted = 0;
  let totalPoints = 0;
  let failedCredits = 0;
  for (const r of counted) {
    creditsAttempted += r.credit;
    const passed = r.letterGrade !== null && passing.has(r.letterGrade.toUpperCase());
    if (passed) creditsCompleted += r.credit;
    else failedCredits += r.credit;
    const point = pointOf(r, pointByGrade);
    // F (or any failing grade) contributes 0 points but its credit still
    // counts as attempted — it stays in history and drags the GPA.
    if (point !== null) totalPoints += point * r.credit;
  }
  const gpa = creditsAttempted > 0 ? round2(totalPoints / creditsAttempted) : null;
  return {
    creditsAttempted: round2(creditsAttempted),
    creditsCompleted: round2(creditsCompleted),
    totalPoints: round2(totalPoints),
    gpa,
    cgpa: gpa,
    countedAttempts: counted.length,
    failedCredits: round2(failedCredits),
  };
}

function pointOf(
  r: ResultRowInput,
  pointByGrade: Map<string, number>,
): number | null {
  if (r.gradePoint !== null && Number.isFinite(r.gradePoint)) return r.gradePoint;
  if (r.letterGrade !== null) return pointByGrade.get(r.letterGrade.toUpperCase()) ?? null;
  return null;
}
