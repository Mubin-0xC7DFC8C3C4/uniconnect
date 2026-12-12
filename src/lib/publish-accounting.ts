/**
 * Publish completeness accounting (Part 3, owner directive 2026-12-11).
 *
 * After the Admin publishes a routine or results, ALL data must be
 * properly collected — nothing silently lost. This module is the
 * single, tested definition of "accounted for": a pure function that
 * takes the stored rows of one upload and partitions EVERY row into
 * exactly one bucket, so that
 *
 *   total = published + ready + pending(...) + noOffering + removed   (routine)
 *   total = published + ready + pending(...) + voided                 (results)
 *
 * The partition is checked by `assertAccountingComplete`, which the
 * publish implementations call before they write anything — a
 * publish that cannot account for every row fails closed. For
 * RESULTS, publishing is partial by design (owner directive
 * 2026-12-12): only `matched` records publish; every non-matched
 * record is non-blocking pending — it stays unpublished and
 * invisible, `unknown_student` records auto-link when the student
 * registers and activates, and the rest wait for Admin correction.
 * A later delta publish on the same (already-published) upload
 * publishes whatever has become matched since. What still blocks a
 * results publish: page-pair problems, and having zero ready
 * records. (Routine accounting is unchanged: pending classes still
 * block.)
 *
 * Buckets, in plain language:
 * - published: already live for students.
 * - ready: matched (and, for routine, with a class offering) and
 *   waiting only for the publish itself. A successful publish moves
 *   every ready row to published.
 * - pending_*: extracted but not matched — held for Admin review.
 *   Each row sits in exactly one pending bucket, by its primary
 *   match status. `pendingOther` catches any stored status the
 *   matcher never produces (e.g. a legacy `duplicate` routine
 *   entry): such a row must never fall through the cracks between
 *   the validator and the match counts.
 * - noOffering (routine only): matched on course, teacher and
 *   batch/section, but no class offering exists for the session
 *   yet — the Admin creates it in Academic management.
 * - removed (routine only): a class the Admin deliberately removed
 *   while resolving a conflict. The row is kept (migration 0045),
 *   never published, and counted here — never silently deleted.
 * - voided (results only): a record the Admin set aside as
 *   spurious. The row is kept for audit, never published, and
 *   counted here.
 *
 * `validationErrors` (routine) and `pairBlockers` /
 * `missingCourseCells` (results) are DIAGNOSTICS, not buckets:
 * validation problems are counted per problem (one class can carry
 * several; one conflict problem covers several classes), and blank
 * course cells are course slots the PDF never contained. They are
 * reported alongside the buckets and never added into the total.
 */
export interface RoutineAccountingRow {
  matchStatus: string;
  courseOfferingId: string | null;
  /** True once the row is linked to a published version. */
  isPublished: boolean;
}

export interface RoutinePublishAccounting {
  kind: "routine";
  total: number;
  published: number;
  ready: number;
  pendingUnknownCourse: number;
  pendingUnknownFaculty: number;
  pendingMissingBatchSection: number;
  pendingAmbiguous: number;
  /** Stored statuses no other bucket names (never silently uncounted). */
  pendingOther: number;
  noOffering: number;
  removed: number;
  /** Error-severity validation problems (per problem, not per class). */
  validationErrors: number;
  publishable: boolean;
  blockedReasons: string[];
}

export interface ResultAccountingRow {
  matchStatus: string;
  isPublished: boolean;
  isVoided: boolean;
}

export interface ResultPublishAccounting {
  kind: "results";
  total: number;
  published: number;
  ready: number;
  pendingUnknownStudent: number;
  pendingDuplicate: number;
  pendingMissingField: number;
  pendingInvalidCourse: number;
  pendingWrongSemester: number;
  pendingAmbiguous: number;
  pendingInconsistent: number;
  voided: number;
  /** Page-pair problems still blocking publication (0031 gate). */
  pairBlockers: number;
  /** Expected course cells the PDF never contained (blank cells). */
  missingCourseCells: number | null;
  publishable: boolean;
  blockedReasons: string[];
  /**
   * Plain-language note about the non-blocking pending records
   * (they stay unpublished; unknown students auto-link on
   * activation). Null when nothing is pending. NOT a blocker.
   */
  pendingNote: string | null;
}

export function routinePendingTotal(a: RoutinePublishAccounting): number {
  return (
    a.pendingUnknownCourse +
    a.pendingUnknownFaculty +
    a.pendingMissingBatchSection +
    a.pendingAmbiguous +
    a.pendingOther
  );
}

export function resultPendingTotal(a: ResultPublishAccounting): number {
  return (
    a.pendingUnknownStudent +
    a.pendingDuplicate +
    a.pendingMissingField +
    a.pendingInvalidCourse +
    a.pendingWrongSemester +
    a.pendingAmbiguous +
    a.pendingInconsistent
  );
}

/**
 * Throws unless the buckets add up to the total. The publish
 * implementations call this on the accounting they just built, so a
 * row that fits no bucket (or is counted twice) blocks the publish
 * instead of slipping through.
 */
export function assertAccountingComplete(
  a: RoutinePublishAccounting | ResultPublishAccounting,
): void {
  const counted =
    a.kind === "routine"
      ? a.published +
        a.ready +
        routinePendingTotal(a) +
        a.noOffering +
        a.removed
      : a.published +
        a.ready +
        resultPendingTotal(a) +
        a.voided;
  if (counted !== a.total) {
    throw new Error(
      `ACCOUNTING_ERROR: publish accounting does not add up — ${counted} rows counted in buckets but ${a.total} rows stored. Refusing to publish until every row is accounted for.`,
    );
  }
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

export function buildRoutinePublishAccounting(
  rows: RoutineAccountingRow[],
  opts: { validationErrors?: number; extraBlockedReasons?: string[] } = {},
): RoutinePublishAccounting {
  const a: RoutinePublishAccounting = {
    kind: "routine",
    total: rows.length,
    published: 0,
    ready: 0,
    pendingUnknownCourse: 0,
    pendingUnknownFaculty: 0,
    pendingMissingBatchSection: 0,
    pendingAmbiguous: 0,
    pendingOther: 0,
    noOffering: 0,
    removed: 0,
    validationErrors: opts.validationErrors ?? 0,
    publishable: false,
    blockedReasons: [],
  };
  for (const r of rows) {
    if (r.matchStatus === "removed") {
      // A removed class stays removed even if it was linked to an
      // older published version: it must never be counted as
      // published, and never resurrected by a restore.
      a.removed += 1;
      continue;
    }
    if (r.isPublished) {
      a.published += 1;
      continue;
    }
    if (r.matchStatus === "matched") {
      if (r.courseOfferingId) a.ready += 1;
      else a.noOffering += 1;
    } else if (r.matchStatus === "unknown_course") a.pendingUnknownCourse += 1;
    else if (r.matchStatus === "unknown_faculty") a.pendingUnknownFaculty += 1;
    else if (r.matchStatus === "missing_batch_section") a.pendingMissingBatchSection += 1;
    else if (r.matchStatus === "ambiguous") a.pendingAmbiguous += 1;
    else a.pendingOther += 1;
  }
  assertAccountingComplete(a);
  const pending = routinePendingTotal(a);
  if (pending > 0) {
    const parts: string[] = [];
    if (a.pendingUnknownCourse > 0) parts.push(`${a.pendingUnknownCourse} unknown course`);
    if (a.pendingUnknownFaculty > 0) parts.push(`${a.pendingUnknownFaculty} unknown teacher`);
    if (a.pendingMissingBatchSection > 0) parts.push(`${a.pendingMissingBatchSection} missing batch/section`);
    if (a.pendingAmbiguous > 0) parts.push(`${a.pendingAmbiguous} ambiguous`);
    if (a.pendingOther > 0) parts.push(`${a.pendingOther} need review`);
    a.blockedReasons.push(
      `${pending} ${plural(pending, "class", "classes")} still need${pending === 1 ? "s" : ""} review (${parts.join(", ")}). Correct them in the timetable preview below.`,
    );
  }
  if (a.noOffering > 0) {
    a.blockedReasons.push(
      `${a.noOffering} matched ${plural(a.noOffering, "class has", "classes have")} no class offering yet. Create the offering in Academic management first.`,
    );
  }
  if (a.validationErrors > 0) {
    a.blockedReasons.push(
      `${a.validationErrors} validation ${plural(a.validationErrors, "problem remains", "problems remain")} (counted per problem — one class can have more than one). Resolve them in the timetable preview below.`,
    );
  }
  for (const extra of opts.extraBlockedReasons ?? []) a.blockedReasons.push(extra);
  a.publishable = a.blockedReasons.length === 0;
  return a;
}

export function buildResultPublishAccounting(
  rows: ResultAccountingRow[],
  opts: {
    pairBlockers?: number;
    missingCourseCells?: number | null;
    extraBlockedReasons?: string[];
  } = {},
): ResultPublishAccounting {
  const a: ResultPublishAccounting = {
    kind: "results",
    total: rows.length,
    published: 0,
    ready: 0,
    pendingUnknownStudent: 0,
    pendingDuplicate: 0,
    pendingMissingField: 0,
    pendingInvalidCourse: 0,
    pendingWrongSemester: 0,
    pendingAmbiguous: 0,
    pendingInconsistent: 0,
    voided: 0,
    pairBlockers: opts.pairBlockers ?? 0,
    missingCourseCells: opts.missingCourseCells ?? null,
    publishable: false,
    blockedReasons: [],
    pendingNote: null,
  };
  for (const r of rows) {
    // A voided record is never published, even if it was marked
    // published before being voided: voided wins, and the row is
    // counted exactly once, here.
    if (r.isVoided) {
      a.voided += 1;
      continue;
    }
    if (r.isPublished) {
      a.published += 1;
      continue;
    }
    if (r.matchStatus === "matched") a.ready += 1;
    else if (r.matchStatus === "unknown_student") a.pendingUnknownStudent += 1;
    else if (r.matchStatus === "duplicate") a.pendingDuplicate += 1;
    else if (r.matchStatus === "missing_field") a.pendingMissingField += 1;
    else if (r.matchStatus === "invalid_course") a.pendingInvalidCourse += 1;
    else if (r.matchStatus === "wrong_semester") a.pendingWrongSemester += 1;
    else if (r.matchStatus === "ambiguous") a.pendingAmbiguous += 1;
    else if (r.matchStatus === "inconsistent") a.pendingInconsistent += 1;
    else {
      // No other status exists in the CHECK, but if one ever
      // appears it must block, not vanish: count it as ambiguous
      // (needs review) rather than dropping it.
      a.pendingAmbiguous += 1;
    }
  }
  assertAccountingComplete(a);
  const pending = resultPendingTotal(a);
  if (pending > 0) {
    // Pending records do NOT block publishing (owner directive
    // 2026-12-12): they stay unpublished and invisible. Unknown
    // students auto-link when they register and activate; the rest
    // wait for Admin correction / re-match, then a delta publish.
    const parts: string[] = [];
    if (a.pendingUnknownStudent > 0) parts.push(`${a.pendingUnknownStudent} unknown student`);
    if (a.pendingDuplicate > 0) parts.push(`${a.pendingDuplicate} duplicate`);
    if (a.pendingMissingField > 0) parts.push(`${a.pendingMissingField} missing field`);
    if (a.pendingInvalidCourse > 0) parts.push(`${a.pendingInvalidCourse} invalid course`);
    if (a.pendingWrongSemester > 0) parts.push(`${a.pendingWrongSemester} wrong semester`);
    if (a.pendingAmbiguous > 0) parts.push(`${a.pendingAmbiguous} ambiguous`);
    if (a.pendingInconsistent > 0) parts.push(`${a.pendingInconsistent} inconsistent`);
    a.pendingNote =
      `${pending} ${plural(pending, "record stays", "records stay")} pending and unpublished (${parts.join(", ")}). ` +
      `Unknown students link automatically when they register and activate; ` +
      `correct the rest in the records table below — use the status filter — or re-match the pending records, then publish again to release them.`;
  }
  if (a.ready === 0) {
    a.blockedReasons.push(
      pending > 0
        ? "No matched records are ready to publish yet — every record is still pending (see the pending note). Re-match the pending records or correct them first."
        : "No matched records are ready to publish.",
    );
  }
  if (a.pairBlockers > 0) {
    a.blockedReasons.push(
      `${a.pairBlockers} page-pairing ${plural(a.pairBlockers, "problem blocks", "problems block")} publishing. Review the page pairs below.`,
    );
  }
  for (const extra of opts.extraBlockedReasons ?? []) a.blockedReasons.push(extra);
  a.publishable = a.blockedReasons.length === 0;
  return a;
}

/**
 * The accounting after a successful publish: every ready row is now
 * published. Refuses (throws) if anything still blocks — a publish
 * that leaves pending rows behind must never be reported as a
 * clean success.
 */
export function markRoutinePublished(
  a: RoutinePublishAccounting,
): RoutinePublishAccounting {
  if (!a.publishable) {
    throw new Error(
      `ACCOUNTING_ERROR: cannot report a routine publish as complete — ${a.blockedReasons.join(" ")}`,
    );
  }
  const next: RoutinePublishAccounting = {
    ...a,
    published: a.published + a.ready,
    ready: 0,
    blockedReasons: [],
    publishable: true,
  };
  assertAccountingComplete(next);
  return next;
}

/**
 * The results accounting after a successful (partial or delta)
 * publish: every ready record is now published; pending records
 * stay pending and unpublished — that is a clean success, not a
 * block. Refuses only while a real blocker remains (pair gate,
 * zero ready, or an extra reason from the publish path).
 */
export function markResultsPublished(
  a: ResultPublishAccounting,
): ResultPublishAccounting {
  if (!a.publishable) {
    throw new Error(
      `ACCOUNTING_ERROR: cannot report a results publish as complete — ${a.blockedReasons.join(" ")}`,
    );
  }
  const next: ResultPublishAccounting = {
    ...a,
    published: a.published + a.ready,
    ready: 0,
    blockedReasons: [],
    publishable: true,
  };
  assertAccountingComplete(next);
  return next;
}

/** One plain-language line stating where every row stands. */
export function routineAccountingLine(a: RoutinePublishAccounting): string {
  const pending = routinePendingTotal(a);
  const parts = [
    `${a.total} ${plural(a.total, "class", "classes")} in total`,
    `${a.published} published`,
    `${a.ready} ready to publish`,
    `${pending} waiting for review`,
    `${a.noOffering} without a class offering`,
    `${a.removed} removed by Admin`,
  ];
  return parts.join(" · ");
}

export function resultAccountingLine(a: ResultPublishAccounting): string {
  const pending = resultPendingTotal(a);
  const parts = [
    `${a.total} ${plural(a.total, "record", "records")} in total`,
    `${a.published} published`,
    `${a.ready} ready to publish`,
    `${pending} waiting for review`,
    `${a.voided} set aside (voided)`,
  ];
  if (a.missingCourseCells !== null && a.missingCourseCells > 0) {
    parts.push(`${a.missingCourseCells} blank course cells in the file`);
  }
  return parts.join(" · ");
}

/** Plain-language summary of a successful publish. */
export function routinePublishedSummary(
  a: RoutinePublishAccounting,
  versionNo: number,
): string {
  const removed =
    a.removed > 0
      ? ` ${a.removed} ${plural(a.removed, "class was", "classes were")} removed by Admin before publishing and ${a.removed === 1 ? "was" : "were"} not published — the removed ${plural(a.removed, "class is", "classes are")} still listed in the preview.`
      : "";
  return (
    `Routine published as version ${versionNo} — ${a.published} ${plural(a.published, "class", "classes")}. ` +
    `All ${a.total} classes from the file are accounted for (${a.published} published${a.removed > 0 ? `, ${a.removed} removed` : ""}).` +
    removed
  );
}

export function resultsPublishedSummary(a: ResultPublishAccounting): string {
  const voided =
    a.voided > 0
      ? ` ${a.voided} ${plural(a.voided, "record was", "records were")} set aside by Admin and ${a.voided === 1 ? "was" : "were"} not published — the set-aside ${plural(a.voided, "record is", "records are")} still listed in the records table.`
      : "";
  const blank =
    a.missingCourseCells !== null && a.missingCourseCells > 0
      ? ` ${a.missingCourseCells} expected course cells were blank in the file — no record exists for them, so there was nothing to publish for those cells.`
      : "";
  const pending = resultPendingTotal(a);
  const pendingText =
    pending > 0
      ? ` ${pending} ${plural(pending, "record stays", "records stay")} pending and unpublished — unknown students will link automatically when they register and activate, and the rest can be corrected or re-matched and released with another publish.`
      : "";
  return (
    `Published ${a.published} result ${plural(a.published, "record", "records")}. ` +
    `All ${a.total} records from the file are accounted for (${a.published} published${pending > 0 ? `, ${pending} pending` : ""}${a.voided > 0 ? `, ${a.voided} set aside` : ""}).` +
    pendingText +
    voided +
    blank
  );
}

/** Plain-language explanation of a blocked publish attempt. */
export function routineBlockedSummary(a: RoutinePublishAccounting): string {
  return (
    `Publishing is blocked — ${routineAccountingLine(a)}. ` +
    `What is blocking it: ${a.blockedReasons.join(" ")}`
  );
}

export function resultsBlockedSummary(a: ResultPublishAccounting): string {
  return (
    `Publishing is blocked — ${resultAccountingLine(a)}. ` +
    `What is blocking it: ${a.blockedReasons.join(" ")}`
  );
}
