/**
 * Optimistic review-queue update after a decision (pure, dependency-free).
 *
 * The Applications list went stale after an approval: it kept showing
 * "Pending Review" until a manual reload, because the list only changed
 * when the async refetch returned. The fix patches the decided item and
 * the status counts in local state immediately, then the refetch (which
 * still runs) confirms the server state. The patch is optimistic but
 * never invents a status — it only applies the status the server just
 * returned (`DecideResult.status` / the claim result's `status`).
 *
 * Type-only import: `review.server.ts` cannot be imported at runtime
 * in the plain test runner (the `@/` alias), but `import type` is
 * erased, so this module stays importable by both the component and
 * the test.
 */

import type {
  ReviewQueueCounts,
  ReviewQueueResult,
  ReviewStatus,
} from "./review.server.ts";

export interface QueueDecision {
  id: string;
  from: ReviewStatus;
  to: ReviewStatus;
}

type CountBucket = Exclude<keyof ReviewQueueCounts, "total">;

/** Which counts bucket a request status contributes to (null = none). */
function bucket(status: ReviewStatus): CountBucket | null {
  switch (status) {
    case "pending_review":
      return "pending";
    case "manual_review":
      return "inReview";
    case "approved":
    case "auto_verified":
      return "approved";
    case "rejected":
      return "rejected";
    default:
      // verification_failed, pending_email_verification, active —
      // no counts bucket; total is unchanged by a decision.
      return null;
  }
}

/**
 * Apply one decision to a queue result: patch the item's status and
 * move one count from the old bucket to the new one. Returns the input
 * unchanged when the item is absent, already at a different status
 * (a refetch got there first), or the status did not change.
 */
export function applyDecisionToQueue(
  result: ReviewQueueResult,
  id: string,
  from: ReviewStatus,
  to: ReviewStatus,
): ReviewQueueResult {
  if (from === to) return result;
  const idx = result.items.findIndex((item) => item.id === id);
  if (idx === -1) return result;
  if (result.items[idx].status !== from) return result;
  const items = result.items.slice();
  items[idx] = { ...items[idx], status: to };
  const counts: ReviewQueueCounts = { ...result.counts };
  const fromBucket = bucket(from);
  const toBucket = bucket(to);
  if (fromBucket) counts[fromBucket] = Math.max(0, counts[fromBucket] - 1);
  if (toBucket) counts[toBucket] += 1;
  return { ...result, items, counts };
}
