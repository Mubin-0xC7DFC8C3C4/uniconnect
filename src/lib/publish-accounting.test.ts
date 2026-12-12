/**
 * Publish completeness accounting tests (Part 3).
 *
 * The invariant under test: every extracted row lands in exactly one
 * bucket — total = published + ready + pending + noOffering +
 * removed (routine) / voided (results). A row that fits no bucket
 * must fail the build, never vanish silently.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildResultPublishAccounting,
  buildRoutinePublishAccounting,
  markResultsPublished,
  markRoutinePublished,
  resultAccountingLine,
  resultsBlockedSummary,
  resultsPublishedSummary,
  routineAccountingLine,
  routineBlockedSummary,
  routinePublishedSummary,
  type ResultAccountingRow,
  type RoutineAccountingRow,
} from "./publish-accounting.ts";

function routineRow(
  overrides: Partial<RoutineAccountingRow> = {},
): RoutineAccountingRow {
  return { matchStatus: "matched", courseOfferingId: "o-1", isPublished: false, ...overrides };
}

function resultRow(overrides: Partial<ResultAccountingRow> = {}): ResultAccountingRow {
  return { matchStatus: "matched", isPublished: false, isVoided: false, ...overrides };
}

describe("routine publish accounting", () => {
  it("partitions the live Autumn 2026 shape: 600 unknown course, conflicts counted as problems not rows", () => {
    // Live: 600 entries, all unknown course, plus 7 room + 1 faculty
    // conflict groups (8 validation problems) involving 26 of those
    // same entries. The problems must NOT inflate the entry total:
    // 600 entries, 600 waiting for review, 8 problems.
    const rows = Array.from({ length: 600 }, () => routineRow({ matchStatus: "unknown_course", courseOfferingId: null }));
    const a = buildRoutinePublishAccounting(rows, { validationErrors: 608 });
    assert.equal(a.total, 600);
    assert.equal(a.pendingUnknownCourse, 600);
    assert.equal(a.ready, 0);
    assert.equal(a.published, 0);
    assert.equal(a.publishable, false);
    assert.match(routineBlockedSummary(a), /600 classes in total/);
    assert.match(routineBlockedSummary(a), /600 waiting for review/);
    assert.match(routineBlockedSummary(a), /608 validation problems remain/);
    assert.match(routineBlockedSummary(a), /Correct them in the timetable preview/);
  });

  it("counts a removed class, never publishes it, and keeps the total", () => {
    const a = buildRoutinePublishAccounting([
      routineRow(),
      routineRow(),
      routineRow({ matchStatus: "removed", courseOfferingId: "o-1" }),
    ]);
    assert.equal(a.total, 3);
    assert.equal(a.removed, 1);
    assert.equal(a.ready, 2);
    assert.equal(a.publishable, true);
    const done = markRoutinePublished(a);
    assert.equal(done.published, 2);
    assert.equal(done.ready, 0);
    assert.equal(done.removed, 1);
    assert.match(routinePublishedSummary(done, 2), /Published as version 2|published as version 2/);
    assert.match(routinePublishedSummary(done, 2), /1 class was removed by Admin/);
    assert.match(routinePublishedSummary(done, 2), /All 3 classes from the file are accounted for/);
  });

  it("a matched class without an offering is its own bucket, not pending", () => {
    const a = buildRoutinePublishAccounting([
      routineRow({ courseOfferingId: null }),
      routineRow(),
    ]);
    assert.equal(a.noOffering, 1);
    assert.equal(a.ready, 1);
    assert.equal(a.publishable, false);
    assert.match(routineBlockedSummary(a), /no class offering yet/);
    assert.match(routineBlockedSummary(a), /Create the offering in Academic management/);
  });

  it("an unfamiliar stored status lands in pendingOther — never uncounted", () => {
    // The routine CHECK admits statuses the matcher never writes
    // (duplicate / overlap / invalid_time / conflict). One stored
    // with everything resolved must still appear in the accounting.
    const a = buildRoutinePublishAccounting([
      routineRow({ matchStatus: "duplicate" }),
      routineRow({ matchStatus: "conflict" }),
      routineRow(),
    ]);
    assert.equal(a.pendingOther, 2);
    assert.equal(a.ready, 1);
    assert.equal(a.total, 3);
    assert.equal(a.publishable, false);
    assert.match(routineBlockedSummary(a), /2 need review/);
  });

  it("a removed class linked to an old version is not counted as published", () => {
    const a = buildRoutinePublishAccounting([
      routineRow({ matchStatus: "removed", isPublished: true }),
    ]);
    assert.equal(a.removed, 1);
    assert.equal(a.published, 0);
  });

  it("markRoutinePublished refuses while anything still blocks", () => {
    const a = buildRoutinePublishAccounting([routineRow({ matchStatus: "unknown_course", courseOfferingId: null })]);
    assert.throws(() => markRoutinePublished(a), /ACCOUNTING_ERROR/);
  });

  it("an empty upload accounts to zero, not to an error", () => {
    const a = buildRoutinePublishAccounting([]);
    assert.equal(a.total, 0);
    assert.equal(a.publishable, true);
    assert.equal(routineAccountingLine(a), "0 classes in total · 0 published · 0 ready to publish · 0 waiting for review · 0 without a class offering · 0 removed by Admin");
  });
});

describe("results publish accounting", () => {
  it("partitions the live resultt.pdf shape: 857 unknown student, 5 invalid course, 15 inconsistent", () => {
    const rows: ResultAccountingRow[] = [
      ...Array.from({ length: 857 }, () => resultRow({ matchStatus: "unknown_student" })),
      ...Array.from({ length: 5 }, () => resultRow({ matchStatus: "invalid_course" })),
      ...Array.from({ length: 15 }, () => resultRow({ matchStatus: "inconsistent" })),
    ];
    const a = buildResultPublishAccounting(rows);
    // Counts are unchanged; the publishable logic is new (owner
    // directive 2026-12-12): pending records never block, but with
    // zero matched records there is nothing to publish yet.
    assert.equal(a.total, 877);
    assert.equal(a.pendingUnknownStudent, 857);
    assert.equal(a.pendingInvalidCourse, 5);
    assert.equal(a.pendingInconsistent, 15);
    assert.equal(a.ready, 0);
    assert.equal(a.publishable, false);
    assert.match(resultsBlockedSummary(a), /877 records in total/);
    assert.match(resultsBlockedSummary(a), /No matched records are ready/);
    assert.match(a.pendingNote ?? "", /857 unknown student/);
    assert.match(a.pendingNote ?? "", /link automatically when they register and activate/);
    assert.match(a.pendingNote ?? "", /re-match the pending records/);
    // Once some records match (e.g. after re-match pending seeds
    // the courses and active students link), the same upload
    // publishes partially — the rest stay pending, unpublished.
    const partial = buildResultPublishAccounting([
      ...Array.from({ length: 20 }, () => resultRow()),
      ...rows.slice(20),
    ]);
    assert.equal(partial.total, 877);
    assert.equal(partial.ready, 20);
    assert.equal(partial.publishable, true);
    const done = markResultsPublished(partial);
    assert.equal(done.published, 20);
    assert.equal(done.ready, 0);
    assert.match(resultsPublishedSummary(done), /857 records stay pending and unpublished/);
    assert.match(resultsPublishedSummary(done), /All 877 records from the file are accounted for/);
  });

  it("counts a voided record, never publishes it, and keeps the total", () => {
    const a = buildResultPublishAccounting([
      resultRow(),
      resultRow(),
      resultRow({ matchStatus: "invalid_course", isVoided: true }),
    ]);
    assert.equal(a.total, 3);
    assert.equal(a.voided, 1);
    assert.equal(a.ready, 2);
    assert.equal(a.pendingInvalidCourse, 0);
    assert.equal(a.publishable, true);
    const done = markResultsPublished(a);
    assert.equal(done.published, 2);
    assert.equal(done.voided, 1);
    assert.match(resultsPublishedSummary(done), /Published 2 result records/);
    assert.match(resultsPublishedSummary(done), /1 record was set aside by Admin/);
    assert.match(resultsPublishedSummary(done), /All 3 records from the file are accounted for/);
  });

  it("a voided record that was marked published counts as voided, exactly once", () => {
    const a = buildResultPublishAccounting([
      resultRow({ isPublished: true, isVoided: true }),
    ]);
    assert.equal(a.voided, 1);
    assert.equal(a.published, 0);
    assert.equal(a.total, 1);
  });

  it("pair blockers and blank cells are reported, not hidden in the total", () => {
    const a = buildResultPublishAccounting([resultRow(), resultRow()], {
      pairBlockers: 2,
      missingCourseCells: 3,
    });
    assert.equal(a.publishable, false);
    assert.match(resultsBlockedSummary(a), /2 page-pairing problems block publishing/);
    assert.match(resultAccountingLine(a), /3 blank course cells in the file/);
    const clean = buildResultPublishAccounting([resultRow(), resultRow()], {
      pairBlockers: 0,
      missingCourseCells: 3,
    });
    assert.equal(clean.publishable, true);
    assert.match(resultsPublishedSummary(markResultsPublished(clean)), /3 expected course cells were blank/);
  });

  it("markResultsPublished refuses while a real blocker remains (zero ready / pair gate)", () => {
    const zeroReady = buildResultPublishAccounting([resultRow({ matchStatus: "duplicate" })]);
    assert.throws(() => markResultsPublished(zeroReady), /ACCOUNTING_ERROR/);
    const pairBlocked = buildResultPublishAccounting([resultRow()], { pairBlockers: 1 });
    assert.equal(pairBlocked.publishable, false);
    assert.throws(() => markResultsPublished(pairBlocked), /ACCOUNTING_ERROR/);
  });

  it("duplicates stay pending (non-blocking) until the Admin confirms or replaces them", () => {
    const a = buildResultPublishAccounting([
      resultRow({ matchStatus: "duplicate" }),
      resultRow({ matchStatus: "duplicate" }),
      resultRow(),
    ]);
    assert.equal(a.pendingDuplicate, 2);
    assert.equal(a.ready, 1);
    // Partial publish: the matched record publishes, duplicates
    // stay pending and unpublished.
    assert.equal(a.publishable, true);
    assert.match(a.pendingNote ?? "", /2 duplicate/);
    const done = markResultsPublished(a);
    assert.equal(done.published, 1);
    assert.equal(done.pendingDuplicate, 2);
  });

  it("delta publish: already-published rows plus newly matched ready rows account exactly once", () => {
    const a = buildResultPublishAccounting([
      resultRow({ isPublished: true }),
      resultRow({ isPublished: true }),
      resultRow(),
      resultRow({ matchStatus: "unknown_student" }),
      resultRow({ matchStatus: "ambiguous" }),
      resultRow({ matchStatus: "inconsistent", isVoided: true }),
    ]);
    assert.equal(a.total, 6);
    assert.equal(a.published, 2);
    assert.equal(a.ready, 1);
    assert.equal(a.publishable, true);
    const done = markResultsPublished(a);
    assert.equal(done.published, 3);
    assert.equal(done.ready, 0);
    assert.equal(done.pendingUnknownStudent, 1);
    assert.equal(done.pendingAmbiguous, 1);
    assert.equal(done.voided, 1);
  });
});
