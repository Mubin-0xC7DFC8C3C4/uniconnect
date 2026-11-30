import type { Category } from './marks.ts';;

export type SubmissionStatus = 'SUBMITTED' | 'NOT_SUBMITTED';

export interface ClassroomSubmissionLike {
  state?: string;
  updateTime?: string;
  submissionHistory?: Array<{ stateHistory?: { state?: string; stateTimestamp?: string } }>;
}

/**
 * Google Classroom StudentSubmission.state -> UniConnect status.
 *  TURNED_IN -> SUBMITTED
 *  RETURNED  -> SUBMITTED if history shows a TURNED_IN event, or if no history was returned
 *               (a returned submission was normally turned in first); NOT_SUBMITTED if history is present
 *               but has no TURNED_IN event (teacher returned empty work)
 *  NEW, CREATED, RECLAIMED_BY_STUDENT, unspecified, unknown -> NOT_SUBMITTED
 */
export function mapSubmissionStatus(sub: ClassroomSubmissionLike): SubmissionStatus {
  switch (sub.state) {
    case 'TURNED_IN': return 'SUBMITTED';
    case 'RETURNED': {
      const events = (sub.submissionHistory ?? []).filter((h) => h.stateHistory);
      if (events.length === 0) return 'SUBMITTED';
      return events.some((h) => h.stateHistory?.state === 'TURNED_IN') ? 'SUBMITTED' : 'NOT_SUBMITTED';
    }
    default: return 'NOT_SUBMITTED';
  }
}

/** Latest TURNED_IN timestamp from history; falls back to updateTime for submitted work. */
export function submissionDate(sub: ClassroomSubmissionLike): string | null {
  const turned = (sub.submissionHistory ?? [])
    .map((h) => h.stateHistory)
    .filter((h): h is { state?: string; stateTimestamp?: string } => !!h && h.state === 'TURNED_IN' && !!h.stateTimestamp)
    .map((h) => h.stateTimestamp as string)
    .sort();
  if (turned.length) return turned[turned.length - 1];
  return mapSubmissionStatus(sub) === 'SUBMITTED' ? sub.updateTime ?? null : null;
}

export interface CategoryRules { projectKeywords: string[]; othersKeywords: string[] }
export const DEFAULT_CATEGORY_RULES: CategoryRules = { projectKeywords: ['project'], othersKeywords: ['quiz', 'presentation', 'lab', 'viva', 'participation'] };

/**
 * Category detection (spec requires categories but not the rule; docs/ASSUMPTIONS.md A3):
 *  1. A faculty override stored in the DB always wins (the caller never lets sync overwrite it).
 *  2. Keyword match on topic then title: PROJECT first, then OTHERS.
 *  3. workType ASSIGNMENT -> ASSIGNMENT; anything else -> OTHERS.
 */
export function classifyCoursework(input: { title: string; topicName?: string | null; workType?: string }, rules: CategoryRules = DEFAULT_CATEGORY_RULES): Category {
  const hay = `${input.topicName ?? ''} ${input.title}`.toLowerCase();
  if (rules.projectKeywords.some((k) => hay.includes(k.toLowerCase()))) return 'PROJECT';
  if (rules.othersKeywords.some((k) => hay.includes(k.toLowerCase()))) return 'OTHERS';
  return input.workType === 'ASSIGNMENT' ? 'ASSIGNMENT' : 'OTHERS';
}
