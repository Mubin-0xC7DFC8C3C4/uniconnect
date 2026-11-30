import { divRoundHalfUp } from './decimal.ts';
import type { Hundredths } from './decimal.ts';;

export type Category = 'ASSIGNMENT' | 'PROJECT' | 'OTHERS';
export const CATEGORIES: Category[] = ['ASSIGNMENT', 'PROJECT', 'OTHERS'];

/**
 * Spec formula: attendance_marks = (total_present_days / total_held_days) * max_attendance_marks
 *  - cancelled classes are never in heldDays (callers pass HELD sessions only)
 *  - zero held classes => 0.00 (never NaN/Infinity)
 *  - rounding: half-up to 2 decimal places using integer arithmetic
 */
export function calcAttendanceMarks(presentDays: number, heldDays: number, maxAttendance: Hundredths): Hundredths {
  if (!Number.isInteger(presentDays) || !Number.isInteger(heldDays) || presentDays < 0 || heldDays < 0) {
    throw new Error('Attendance counts must be non-negative integers');
  }
  if (heldDays === 0) return 0;
  if (presentDays > heldDays) throw new Error('Present days cannot exceed held days');
  return divRoundHalfUp(presentDays * maxAttendance, heldDays);
}

export function attendancePercentage(presentDays: number, heldDays: number): Hundredths {
  if (heldDays === 0) return 0;
  return divRoundHalfUp(presentDays * 10000, heldDays);
}

/** Total = Assignment + Project + Others + Attendance (empty values count as 0). */
export function calcTotal(p: { assignment: Hundredths | null; project: Hundredths | null; others: Hundredths | null; attendance: Hundredths | null }): Hundredths {
  return (p.assignment ?? 0) + (p.project ?? 0) + (p.others ?? 0) + (p.attendance ?? 0);
}

/** Category aggregation. Spec is silent; SUM is the documented default (docs/ASSUMPTIONS.md A2). */
export function aggregateCategory(itemMarks: Array<Hundredths | null>): Hundredths | null {
  const graded = itemMarks.filter((m): m is Hundredths => m !== null);
  return graded.length === 0 ? null : graded.reduce((a, b) => a + b, 0);
}
