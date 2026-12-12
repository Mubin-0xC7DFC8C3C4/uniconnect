/**
 * Existing-student academic-information completion (Phase 2F, final
 * update §5 + D-9, default: build it, non-blocking).
 *
 * Students who were approved BEFORE Batch/Section collection existed
 * (migration 0027) have no enrollment: their application record
 * carries no `academic_selection`, so the approval CTE created
 * nothing and routine / results / attendance resolve through an
 * enrollment that does not exist. They get a NON-BLOCKING prompt on
 * the live student pages (routine, results, attendance): pick
 * Department / Batch / Section from the DB-backed options, validated
 * server-side exactly like registration. Submitting:
 * - stores the confirmed selection on the latest
 *   `verification_requests.academic_selection` (so the admin can see
 *   it, and the D-10 resolution path can use it later), and
 * - creates the enrollment directly when offerings exist for the
 *   batch + section in the ACTIVE session (per final update §5:
 *   "the enrollment is created from the student's confirmed
 *   batch/section + the matching offering in the current session").
 * When no offering exists yet, nothing is invented: the selection is
 * stored and the student stays pending enrolment for admin
 * resolution (`resolvePendingEnrollment`).
 *
 * Nothing here touches pending / rejected / suspended users:
 * `requireActiveStudent` refuses every non-`active` profile with
 * 403, so the completion flow can neither backfill nor disturb their
 * lifecycle or history. No `student_profiles.batch_id` /
 * `section_id` columns are added (A5: enrollments are the
 * authoritative academic identity).
 *
 * The submit runs inside ONE transaction (`withTransaction` in
 * production; injectable `tx` in tests): selection store +
 * enrollment creation + audit row commit together or roll back
 * together.
 */
import type { DbPort } from "./register.server.ts";
import { withTransaction } from "./register.server.ts";
import {
  academicSelectionJson,
  parseAcademicSelection,
  parsePendingAcademicSelection,
  parseStoredAcademicSelection,
  validateAcademicSelection,
  type AcademicSelection,
  type AcademicSelectionResolved,
  type PendingAcademicSelection,
} from "./academic-options.server.ts";
import { requireActiveStudent } from "./student-status.server.ts";
import {
  createEnrollmentsForBatchSection,
  ensureSelfEnrollment,
} from "../admin/enrollments.server.ts";

export type { PendingAcademicSelection };

/** The stored shape: a resolved selection + its display label. */
export type StoredAcademicSelection = AcademicSelectionResolved & {
  batchLabel: string;
};

async function resolveDb(deps: { db?: DbPort }): Promise<DbPort> {
  if (deps.db) return deps.db;
  const { getSql } = await import("../db.ts");
  const sql = await getSql();
  return { query: async (text, params = []) => sql.query(text, params) };
}

export interface AcademicCompletionStatus {
  /** True when the active student has no enrollment yet. */
  needsCompletion: boolean;
  /** How many enrollments the student currently has. */
  enrollmentCount: number;
  /** The selection already on file, if any (null for pre-0027 rows). */
  academicSelection: StoredAcademicSelection | null;
  /**
   * The pending free-text selection on file (collected at sign-up
   * while nothing was configured), when it has not resolved against
   * configured rows yet. The prompt prefills its dropdowns by
   * matching these values once options exist ("CSE · Batch 60 ·
   * Section A on file — confirm"), and names them in the
   * not-set-up-yet note while nothing is seeded.
   */
  pendingSelection: PendingAcademicSelection | null;
}

export async function getAcademicCompletionStatusImpl(
  userId: string,
  deps: { db?: DbPort } = {},
): Promise<AcademicCompletionStatus> {
  const db = await resolveDb(deps);
  await requireActiveStudent(userId, db);
  // Owner flow: department + batch + section on file auto-enrols —
  // a student approved before the structure/routine was seeded is
  // placed here, on first load after seeding, before the prompt
  // decides it is needed. Unresolved/no selection is swallowed
  // inside; the status below then reports the honest remainder.
  await ensureSelfEnrollment(db, userId);
  const countRows = await db.query(
    `select count(*)::int as n from enrollments where student_user_id = $1`,
    [userId],
  );
  const enrollmentCount = Number(countRows[0]?.n ?? 0);
  const requestRows = await db.query(
    `select academic_selection from verification_requests
      where user_id = $1 order by submitted_at desc limit 1`,
    [userId],
  );
  const academicSelection = parseStoredAcademicSelection(
    requestRows[0]?.academic_selection ?? null,
  );
  const pendingSelection = academicSelection
    ? null
    : parsePendingAcademicSelection(requestRows[0]?.academic_selection ?? null);
  return {
    needsCompletion: enrollmentCount === 0,
    enrollmentCount,
    academicSelection,
    pendingSelection,
  };
}

export interface AcademicCompletionResult {
  createdOfferingIds: string[];
  alreadyEnrolledOfferingIds: string[];
  /** True when no offering exists yet — selection stored, pending. */
  enrollmentPending: boolean;
  academicSelection: StoredAcademicSelection;
}

/**
 * The submit body, on an already-open transaction port: validate the
 * selection against the academic core, store it on the latest
 * application record, create the enrollments, audit. Exported for
 * tests; production callers go through
 * `submitAcademicCompletionImpl`, which wraps this in
 * `withTransaction`.
 */
export async function submitAcademicCompletionOn(
  db: DbPort,
  userId: string,
  selection: AcademicSelection,
): Promise<AcademicCompletionResult> {
  await requireActiveStudent(userId, db);
  // A student who already has enrollments has completed already —
  // the prompt never offers a re-submit, and the endpoint must not
  // let one silently switch batch/section (and strand the old
  // enrollments) with no admin review. The pending case (selection
  // stored, no offering yet, zero enrollments) is still submittable.
  const existing = await db.query(
    `select count(*)::int as n from enrollments where student_user_id = $1`,
    [userId],
  );
  if (Number(existing[0]?.n ?? 0) > 0) {
    throw new Error(
      "ALREADY_COMPLETED: academic information is already completed for this student.",
    );
  }
  const resolved = await validateAcademicSelection(db, selection);
  // Store exactly the canonical shape registration stores
  // (`academicSelectionJson` — no programId), then read it back
  // through the same parser every consumer uses, so the returned
  // selection and the stored one can never drift apart.
  const storedJson = academicSelectionJson(resolved);
  const stored = parseStoredAcademicSelection(storedJson);
  if (!stored) {
    throw new Error("INTERNAL: the validated selection did not round-trip.");
  }
  // Store the confirmed selection on the latest application record
  // (the same column registration writes). A student with no request
  // row at all cannot exist — registration always creates one — so a
  // zero-row update here is a data inconsistency, not a silent skip.
  const updated = await db.query(
    `update verification_requests vr set academic_selection = $2::jsonb
      where vr.id = (select id from verification_requests
                     where user_id = $1 order by submitted_at desc limit 1)
      returning vr.id`,
    [userId, JSON.stringify(storedJson)],
  );
  if (updated.length === 0) {
    throw new Error(
      "NO_APPLICATION: no application record exists for this student.",
    );
  }
  const created = await createEnrollmentsForBatchSection(db, {
    studentUserId: userId,
    batchId: resolved.batchId,
    sectionId: resolved.sectionId,
    // The routine session may still be draft (see enrollments.server).
    sessionSelection: "current_routine_or_latest",
  });
  await db.query(
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
     values ($1, 'academic_information.completed', $1, 'student', $1, $2::jsonb, now())`,
    [
      userId,
      JSON.stringify({
        batchId: resolved.batchId,
        sectionId: resolved.sectionId,
        createdOfferingIds: created.createdOfferingIds,
        enrollmentPending: created.createdOfferingIds.length === 0,
      }),
    ],
  );
  return {
    createdOfferingIds: created.createdOfferingIds,
    alreadyEnrolledOfferingIds: created.alreadyEnrolledOfferingIds,
    enrollmentPending: created.createdOfferingIds.length === 0,
    academicSelection: stored,
  };
}

export async function submitAcademicCompletionImpl(
  userId: string,
  input: { departmentId?: string | null; batchId?: string | null; sectionId?: string | null },
  deps: {
    /** Direct port (tests): run without opening a transaction. */
    db?: DbPort;
    /** Transaction runner (tests inject one over their DB). Defaults to `withTransaction`. */
    tx?: <T>(fn: (db: DbPort) => Promise<T>) => Promise<T>;
  } = {},
): Promise<AcademicCompletionResult> {
  const selection = parseAcademicSelection(input);
  if (!selection) {
    throw new Error(
      "INVALID_ACADEMIC_SELECTION: department, batch and section are all required.",
    );
  }
  if (deps.tx) {
    return deps.tx((txDb) => submitAcademicCompletionOn(txDb, userId, selection));
  }
  if (deps.db) {
    return submitAcademicCompletionOn(deps.db, userId, selection);
  }
  return withTransaction((txDb) => submitAcademicCompletionOn(txDb, userId, selection));
}
