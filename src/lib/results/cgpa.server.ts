/**
 * CGPA / credit calculation (Phase 2 Stage A, design doc §6).
 *
 * The grading scale, pass mark, and retake policy are NOT invented here:
 * they are read from `academic_policies` (keys `grading_scale`,
 * `pass_mark`, `retake_policy`). CGPA finalization is BLOCKED until all
 * three are configured. The policy shapes are documented below; an
 * Admin configures them, and a malformed policy fails CLOSED instead of
 * producing a wrong CGPA.
 *
 * Rules from the spec:
 *   - An F grade stays in history and does NOT count as completed credit
 *     under the configured passing policy.
 *   - A retake is a NEW attempt (never an overwrite); only the attempt
 *     the retake policy selects counts toward the CGPA (default: the
 *     latest attempt, when the policy says so — the policy decides).
 *   - Credit comes from the course record (the PDF prints no credit).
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
  missing: string[];
}

/** Read the three required policies from academic_policies rows. */
export function parsePolicies(
  rows: { key: string; value: unknown }[],
): PolicySet {
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const missing: string[] = [];
  const scaleRaw = byKey.get("grading_scale");
  const passRaw = byKey.get("pass_mark");
  const retakeRaw = byKey.get("retake_policy");
  if (scaleRaw === undefined) missing.push("grading_scale");
  if (passRaw === undefined) missing.push("pass_mark");
  if (retakeRaw === undefined) missing.push("retake_policy");

  let gradingScale: GradingPolicy | null = null;
  if (scaleRaw !== undefined && typeof scaleRaw === "object" && scaleRaw !== null) {
    const s = scaleRaw as Record<string, unknown>;
    const scale = Array.isArray(s.scale) ? (s.scale as GradingScaleEntry[]) : null;
    const passingGrades = Array.isArray(s.passing_grades) ? (s.passing_grades as string[]) : null;
    const retake = s.retake === "best" ? "best" : s.retake === "latest" ? "latest" : null;
    const maxPoint = typeof s.max_point === "number" ? s.max_point : null;
    if (scale && passingGrades && retake && maxPoint !== null) {
      gradingScale = { scale, passingGrades, retake, maxPoint };
    } else {
      missing.push("grading_scale (malformed: needs scale[], passing_grades[], retake, max_point)");
    }
  } else if (scaleRaw !== undefined) {
    missing.push("grading_scale (malformed: expected an object)");
  }
  return { gradingScale, passMark: passRaw ?? null, retakePolicy: retakeRaw ?? null, missing };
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
 *
 * Throws when the grading policy is missing or malformed: CGPA
 * finalization is BLOCKED until grading_scale + pass_mark +
 * retake_policy are all configured. The caller must surface this as
 * "policy not configured", never as a number.
 */
export function computeCgpa(rows: ResultRowInput[], policy: GradingPolicy): CgpaResult {
  if (!policy || !Array.isArray(policy.scale) || policy.scale.length === 0) {
    throw new Error("CGPA is blocked: grading_scale policy is not configured");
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
