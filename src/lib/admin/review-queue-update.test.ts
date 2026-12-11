/**
 * Optimistic review-queue update after a decision (2026-12-11).
 *
 * The Applications list went stale after an approval ("Pending Review"
 * until a manual reload). The patch applies the server-returned status
 * to the item and moves the counts immediately; the refetch still runs
 * and confirms the server state.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { applyDecisionToQueue } from "./review-queue-update.ts";
import type { ReviewQueueResult } from "./review.server.ts";

function queue(): ReviewQueueResult {
  return {
    items: [
      {
        id: "req-1",
        userId: "u-1",
        status: "pending_review",
        submittedAt: "2026-12-11T00:00:00Z",
        decidedAt: null,
        name: "Student One",
        email: "s1@example.com",
        phone: null,
        university: "Metropolitan University",
        department: "CSE",
        batch: "58",
        studentId: "232999111",
      },
      {
        id: "req-2",
        userId: "u-2",
        status: "manual_review",
        submittedAt: "2026-12-11T00:00:00Z",
        decidedAt: null,
        name: "Student Two",
        email: "s2@example.com",
        phone: null,
        university: "Metropolitan University",
        department: "CSE",
        batch: "58",
        studentId: "232999112",
      },
    ],
    counts: { pending: 1, inReview: 1, approved: 0, rejected: 0, total: 2 },
    page: 1,
    pageSize: 20,
    total: 2,
  };
}

describe("applyDecisionToQueue", () => {
  it("patches an approved item and moves pending -> approved", () => {
    const next = applyDecisionToQueue(queue(), "req-1", "pending_review", "approved");
    assert.equal(next.items[0].status, "approved");
    assert.equal(next.items[1].status, "manual_review");
    assert.deepEqual(next.counts, { pending: 0, inReview: 1, approved: 1, rejected: 0, total: 2 });
  });

  it("patches a rejected item and moves pending -> rejected", () => {
    const next = applyDecisionToQueue(queue(), "req-1", "pending_review", "rejected");
    assert.equal(next.items[0].status, "rejected");
    assert.deepEqual(next.counts, { pending: 0, inReview: 1, approved: 0, rejected: 1, total: 2 });
  });

  it("moves manual_review -> approved without touching pending", () => {
    const next = applyDecisionToQueue(queue(), "req-2", "manual_review", "approved");
    assert.equal(next.items[1].status, "approved");
    assert.deepEqual(next.counts, { pending: 1, inReview: 0, approved: 1, rejected: 0, total: 2 });
  });

  it("returns the input unchanged when the item is absent", () => {
    const before = queue();
    assert.equal(applyDecisionToQueue(before, "req-9", "pending_review", "approved"), before);
  });

  it("returns the input unchanged when the item is already at a different status", () => {
    const before = queue();
    // A refetch already moved req-1 to approved; the stale decision
    // must not move it back to pending_review.
    const moved = applyDecisionToQueue(before, "req-1", "pending_review", "approved");
    assert.equal(
      applyDecisionToQueue(moved, "req-1", "pending_review", "rejected"),
      moved,
    );
  });

  it("returns the input unchanged when the status did not change", () => {
    const before = queue();
    assert.equal(applyDecisionToQueue(before, "req-1", "pending_review", "pending_review"), before);
  });

  it("does not let a bucket go below zero", () => {
    const q = queue();
    q.counts.pending = 0;
    const next = applyDecisionToQueue(q, "req-1", "pending_review", "approved");
    assert.equal(next.counts.pending, 0);
    assert.equal(next.counts.approved, 1);
  });
});
