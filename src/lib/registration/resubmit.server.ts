/**
 * Rejected-applicant resubmission (server-only, Stream C).
 *
 * A student whose verification request was REJECTED can submit corrected
 * details and/or new front/back ID images. The resubmission creates a NEW
 * `verification_requests` row — the old request (its `rejected` status,
 * `decision_reason` and any admin review rows) is NEVER overwritten or
 * deleted, so the decision history stays auditable.
 *
 * Flow (same building blocks as first registration):
 * 1. Validate the corrected identity with `step1Schema` from
 *    `register.server.ts` (fullName / studentId / optional department /
 *    batch) and both images with `validateIdImage` (magic bytes, <= 5 MB,
 *    front != back).
 * 2. Guards, in ONE transaction: the previous request must exist, belong
 *    to this user and be `rejected`; the user must have no other open
 *    request; the corrected student ID must not already belong to a
 *    DIFFERENT verified (`active`) student — the same duplicate-verified-ID
 *    guard `decideAndRecordVerification` uses. A different verified ID
 *    does not block; the resubmitter's own ID never blocks.
 * 3. Insert the new request (`pending_review`), set the profile back to
 *    `pending_review` with the corrected name/ID (clearing
 *    `rejection_reason`), write an `audit_logs` row
 *    (`verification.resubmitted`, with previous + new request ids).
 * 4. Store the new images with `uploadIdDocuments` (same as registration).
 * 5. Gemini decision path: the fail-closed attempt in
 *    `./verification-runner.server.ts` (`attemptVerification`) — the
 *    SAME runner and the SAME policy as first registration and
 *    document recovery. When Gemini cannot run, the resubmission still
 *    succeeds: the new request stays `pending_review` and the result
 *    reports `verification.outcome: "unavailable"` (retryable via
 *    document recovery). A Gemini outage never fails a resubmission
 *    whose documents were stored, and never auto-verifies. When no
 *    runner is supplied (`deps.runVerification` absent), the attempt
 *    is reported `not_attempted` and the request stays `pending_review`
 *    for the admin queue. Nothing here calls Gemini or the network
 *    directly — the runner owns the adapter call — so this module stays
 *    unit-testable with fakes.
 *
 * AUTH: `userId` must come from the verified session (a rejected applicant
 * can still sign in — the account exists; only the profile is `rejected`),
 * never from client input. `previousRequestId` comes from the client but
 * is only ever used as a lookup key scoped to that user.
 *
 * ENDPOINT CONTRACT (for Stream A to wire — no route exists yet, same as
 * first registration):
 * - `POST /api/registration/resubmit` (multipart: previousRequestId,
 *   fullName, studentId, department?, batch?, idFront, idBack)
 *   -> 200 `{ userId, verificationRequestId, previousRequestId,
 *   status: "pending_review", verificationDecision?: {...} }`
 *   -> 404 `VERIFICATION_NOT_FOUND` (unknown request, or not the caller's)
 *   -> 409 `RESUBMIT_NOT_ALLOWED` (previous request is not `rejected`, or
 *   another request is already open) / `STUDENT_ID_TAKEN` (another verified
 *   student holds this ID)
 *   -> 400 `ID_CARD_SAME_IMAGE` / validation errors, 503
 *   `STORAGE_NOT_CONFIGURED`
 * - `GET /api/registration/resubmit?applicationId=<previousRequestId>`
 *   (same session auth) -> 200 `{ fullName, studentId, department, batch }`
 *   — the NON-SENSITIVE fields the user originally entered, for pre-filling
 *   the resubmit form. Phone, email and password are NEVER returned.
 *
 * SCHEMA (verified against `migrations/0002_registration.sql`): same tables
 * as `register.server.ts`. No new migration is needed: resubmission reuses
 * `verification_requests` (history is kept — the one-open-per-user partial
 * unique index only covers `pending_review`/`manual_review`, so a new row
 * after a `rejected` one is legal) and `audit_logs`.
 */
import { randomUUID } from "node:crypto";
import {
  ID_CARD_SAME_IMAGE,
  RegistrationError,
  STUDENT_ID_TAKEN,
  step1Schema,
  uploadIdDocuments,
  validateIdImage,
  withTransaction,
  type DbPort,
  type IdImageInput,
  type StoragePort,
} from "./register.server.ts";
import { normalizeStudentId } from "../verification/verify-id.server.ts";
import type { VerificationDecisionResult } from "../verification/verify-id.server.ts";
import { requireActiveStudent } from "./student-status.server.ts";
import {
  attemptVerification,
  resolveVerificationRunner,
  type VerificationAttemptOutcome,
  type VerificationRequestStatus,
  type VerificationRunnerArgs,
  type VerificationRunnerFn,
} from "./verification-runner.server.ts";

export const RESUBMIT_NOT_ALLOWED = "RESUBMIT_NOT_ALLOWED";
export const VERIFICATION_NOT_FOUND = "VERIFICATION_NOT_FOUND";

/**
 * Partial-resubmission state: the new request + profile flip already
 * committed when the image upload failed. The caller must report it
 * honestly (the resubmission is resumable via document recovery) instead
 * of claiming the resubmission failed outright (Wave 1 fix 6 — mirrors
 * the `partialRegistration` shape of first registration).
 */
export type PartialResubmission = {
  userId: string;
  verificationRequestId: string;
  previousRequestId: string;
};

/**
 * A `RegistrationError` from the upload step of a resubmission,
 * carrying the committed partial state. The server-function layer
 * (`./resubmit.functions.ts`) copies `partialResubmission` into the
 * failure union, and the thin client (`@/lib/registration-api`) onto
 * `ApiError`, so the page can point the student at document recovery.
 */
export class ResubmitPartialError extends RegistrationError {
  readonly partialResubmission: PartialResubmission;
  constructor(code: string, status: number, message: string, partial: PartialResubmission) {
    super(code, status, message);
    this.name = "ResubmitPartialError";
    this.partialResubmission = partial;
  }
}

export type ResubmitInput = {
  userId: string;
  previousRequestId: string;
  fullName: string;
  studentId: string;
  department?: string;
  batch?: string;
  /**
   * Explicit Gemini consent from the resubmit form (default false).
   * Recorded with the new request; the Gemini gate requires it AND
   * GEMINI_ID_VERIFICATION_ENABLED. Absent = no consent = manual review.
   */
  geminiConsent?: boolean;
  front: IdImageInput;
  back: IdImageInput;
};

export type ResubmitResult = {
  userId: string;
  verificationRequestId: string;
  previousRequestId: string;
  /**
   * Request status AFTER the verification attempt — `pending_review`
   * when Gemini could not run, the recorded decision status
   * (`auto_verified` / `manual_review` / `rejected`) when it ran.
   * (Coordinator fix 2026-11-28: this was hardcoded to
   * `"pending_review"` even when the attempt had decided, so the
   * client could never report an auto-verified resubmission honestly.)
   */
  status: "pending_review" | VerificationRequestStatus;
  /**
   * The verification attempt, same shape as first registration and
   * document recovery. `unavailable` means Gemini could not run — the
   * new request stays `pending_review` and is retryable via document
   * recovery. `not_attempted` means no runner was supplied.
   */
  verification: VerificationAttemptOutcome;
  /**
   * Present only when the attempt ran and decided. Kept alongside
   * `verification.decision` for existing callers.
   */
  verificationDecision?: VerificationDecisionResult & {
    verificationRequestId: string;
  };
};

/**
 * Optional Gemini step, supplied by the route layer. Receives everything
 * the first-submission verification needs; the shared runner
 * (`./verification-runner.server.ts`) is the standard implementation.
 * A `null` / absent runner means "do not attempt" — the request stays
 * `pending_review` and the attempt is reported `not_attempted`.
 */
export type RunVerificationFn = VerificationRunnerFn;

export type ResubmitDeps = {
  /**
   * Transaction runner. Generic (like `withTransaction` in
   * `register.server.ts`) so the SAME runner can be passed through to
   * `uploadIdDocuments`, whose result type differs.
   */
  db?: <T>(fn: (db: DbPort) => Promise<T>) => Promise<T>;
  storage?: StoragePort | null;
  runVerification?: RunVerificationFn;
};

type PreviousRequestRow = {
  id: string;
  user_id: string;
  status: string;
};

/**
 * Resubmit a rejected verification request with corrected details and/or
 * new ID images. Creates a NEW request; the old decision is preserved.
 *
 * @throws {RegistrationError} 404 `VERIFICATION_NOT_FOUND`, 409
 *   `RESUBMIT_NOT_ALLOWED` / `STUDENT_ID_TAKEN`, 400 on invalid input or
 *   identical front/back images, 503 `STORAGE_NOT_CONFIGURED`.
 */
export async function resubmitVerification(
  rawInput: ResubmitInput,
  deps: ResubmitDeps = {},
): Promise<ResubmitResult> {
  const parsed = step1Schema.parse({
    fullName: rawInput.fullName,
    studentId: rawInput.studentId,
    department: rawInput.department,
    batch: rawInput.batch,
  });
  // Step-1 identity only: resubmission never changes phone, email or
  // password, so those fields are not accepted here at all.
  const identity = {
    fullName: parsed.fullName.trim(),
    studentId: normalizeStudentId(parsed.studentId),
    department: parsed.department?.trim() || undefined,
    batch: parsed.batch?.trim() || undefined,
  };

  // Validate images BEFORE any database write, so a bad upload cannot
  // create a stray request row. `uploadIdDocuments` re-checks the
  // same-image rule at store time as well.
  const front = validateIdImage(rawInput.front);
  const back = validateIdImage(rawInput.back);
  if (front.sha256 === back.sha256) {
    throw new RegistrationError(
      ID_CARD_SAME_IMAGE,
      400,
      "The front and back images must be different photos",
    );
  }

  const run = deps.db ?? withTransaction;
  const created = await run(async (db) => {
    const previous = (await db.query(
      `select id, user_id, status from verification_requests where id = $1 limit 1`,
      [rawInput.previousRequestId],
    )) as unknown as PreviousRequestRow[];
    if (previous.length === 0 || previous[0].user_id !== rawInput.userId) {
      throw new RegistrationError(
        VERIFICATION_NOT_FOUND,
        404,
        "No verification request found for this application",
      );
    }
    if (previous[0].status !== "rejected") {
      throw new RegistrationError(
        RESUBMIT_NOT_ALLOWED,
        409,
        "Only a rejected verification request can be resubmitted",
      );
    }
    // SEC-33 — a suspended student must not be able to flip their own
    // profile back to pending_review by resubmitting. (Unreachable
    // through the UI today — suspension only applies to active
    // students, whose requests are approved, not rejected — but the
    // server function is the enforcement point, not the UI.)
    await requireActiveStudent(rawInput.userId, db);
    const open = await db.query(
      `select id from verification_requests
        where user_id = $1 and status in ('pending_review', 'manual_review') limit 1`,
      [rawInput.userId],
    );
    if (open.length > 0) {
      throw new RegistrationError(
        RESUBMIT_NOT_ALLOWED,
        409,
        "A verification request is already in progress for this account",
      );
    }
    // Duplicate-verified-ID guard: only a DIFFERENT verified student blocks.
    // The resubmitter's own ID (profile status 'rejected', not 'active')
    // never blocks, and neither does any unverified holder.
    const duplicates = await db.query(
      `select user_id from student_profiles
        where student_id = $1 and status = 'active' and user_id <> $2 limit 1`,
      [identity.studentId, rawInput.userId],
    );
    if (duplicates.length > 0) {
      throw new RegistrationError(
        STUDENT_ID_TAKEN,
        409,
        "This student ID is already verified for another student",
      );
    }

    const verificationRequestId = randomUUID();
    const now = new Date().toISOString();
    // NEW request row — the previous row is left untouched on purpose.
    // Consent is recorded with it (flag + timestamp when given).
    const consentGiven = rawInput.geminiConsent === true;
    await db.query(
      `insert into verification_requests (id, user_id, status, submitted_at, gemini_consent, gemini_consent_at)
       values ($1, $2, 'pending_review', $3, $4, $5)`,
      [verificationRequestId, rawInput.userId, now, consentGiven, consentGiven ? now : null],
    );
    await db.query(
      `update student_profiles
          set full_name = $1, student_id = $2, department = $3, batch = $4,
              status = 'pending_review', rejection_reason = null, updated_at = $5
        where user_id = $6`,
      [
        identity.fullName,
        identity.studentId,
        identity.department ?? null,
        identity.batch ?? null,
        now,
        rawInput.userId,
      ],
    );
    await db.query(
      `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       values ($1, 'verification.resubmitted', $1, 'verification_request', $2, $3::jsonb, $4)`,
      [
        rawInput.userId,
        verificationRequestId,
        JSON.stringify({
          previousRequestId: rawInput.previousRequestId,
          verificationRequestId,
          studentId: identity.studentId,
        }),
        now,
      ],
    );
    return {
      userId: rawInput.userId,
      verificationRequestId,
      previousRequestId: rawInput.previousRequestId,
      status: "pending_review" as const,
    };
  });

  // Store the new images against the NEW request (same helper as
  // registration; same-image + storage errors surface here). The create
  // transaction above already committed, so an upload failure leaves a
  // PARTIAL resubmission: the new request exists with no documents and
  // the profile is already flipped to pending_review. That state is
  // resumable via document recovery, so the error carries it (Wave 1
  // fix 6) instead of reporting a bare failure.
  const partial: PartialResubmission = {
    userId: rawInput.userId,
    verificationRequestId: created.verificationRequestId,
    previousRequestId: rawInput.previousRequestId,
  };
  try {
    await uploadIdDocuments(
      {
        userId: rawInput.userId,
        verificationRequestId: created.verificationRequestId,
        front: rawInput.front,
        back: rawInput.back,
      },
      { storage: deps.storage, db: deps.db },
    );
  } catch (err) {
    if (err instanceof RegistrationError) {
      throw new ResubmitPartialError(err.code, err.status, err.message, partial);
    }
    throw new ResubmitPartialError(
      "STORAGE_UPLOAD_FAILED",
      503,
      "Could not save your ID photos. Your resubmission was created — upload the photos from your verification page to continue.",
      partial,
    );
  }

  // Gemini decision path — fail-closed, same policy as first
  // registration and document recovery: a Gemini outage never fails
  // this resubmission (the new request stays pending_review and the
  // result says `verification.outcome: "unavailable"`), and
  // uncertainty routes to manual review inside the decision function.
  // GATE (2026-11-29, owner decision): Gemini runs ONLY when the
  // GEMINI_ID_VERIFICATION_ENABLED flag is on AND the student
  // consented on the resubmit form. Otherwise the runner resolves to
  // `null` and the attempt reports `not_attempted` — manual review.
  const verification = await attemptVerification(
    {
      verificationRequestId: created.verificationRequestId,
      userId: rawInput.userId,
      registration: identity,
      front: rawInput.front,
      back: rawInput.back,
      frontSha256: front.sha256,
      backSha256: back.sha256,
    } satisfies VerificationRunnerArgs,
    resolveVerificationRunner(
      rawInput.geminiConsent === true,
      deps.runVerification ?? null,
    ),
  );
  return {
    ...created,
    // Honest post-attempt status: the recorded decision status when the
    // attempt decided, `pending_review` when Gemini could not run.
    status:
      verification.outcome === "decided"
        ? verification.requestStatus
        : created.status,
    verification,
    verificationDecision:
      verification.outcome === "decided" ? verification.decision : undefined,
  };
}

export type ResubmitPrefill = {
  fullName: string;
  studentId: string;
  department: string | null;
  batch: string | null;
};

/**
 * Non-sensitive prefill for the resubmit form: the name / student ID /
 * department / batch the user originally entered (from their own profile
 * row). Only for the owner of a `rejected` request — phone, email and
 * password are never returned. Throws 404 `VERIFICATION_NOT_FOUND` when
 * the request is unknown or not the caller's, 409 `RESUBMIT_NOT_ALLOWED`
 * when it is not `rejected`.
 */
export async function getResubmissionPrefill(
  userId: string,
  previousRequestId: string,
  deps: { db?: DbPort } = {},
): Promise<ResubmitPrefill> {
  const db =
    deps.db ??
    (await (async (): Promise<DbPort> => {
      const { getSql } = await import("../db.ts");
      const sql = await getSql();
      return { query: async (text, params = []) => sql.query(text, params) };
    })());
  const previous = (await db.query(
    `select id, user_id, status from verification_requests where id = $1 limit 1`,
    [previousRequestId],
  )) as unknown as PreviousRequestRow[];
  if (previous.length === 0 || previous[0].user_id !== userId) {
    throw new RegistrationError(
      VERIFICATION_NOT_FOUND,
      404,
      "No verification request found for this application",
    );
  }
  if (previous[0].status !== "rejected") {
    throw new RegistrationError(
      RESUBMIT_NOT_ALLOWED,
      409,
      "Only a rejected verification request can be resubmitted",
    );
  }
  const profiles = await db.query(
    `select full_name, student_id, department, batch from student_profiles where user_id = $1 limit 1`,
    [userId],
  );
  if (profiles.length === 0) {
    throw new RegistrationError(
      VERIFICATION_NOT_FOUND,
      404,
      "No student profile found for this account",
    );
  }
  const row = profiles[0] as Record<string, unknown>;
  return {
    fullName: String(row.full_name ?? ""),
    studentId: String(row.student_id ?? ""),
    department: (row.department as string | null) ?? null,
    batch: (row.batch as string | null) ?? null,
  };
}
