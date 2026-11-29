/**
 * ID verification DECISION logic (server-only).
 *
 * Pure function `decideVerification()` turns a Gemini analysis + the
 * registration data into AUTO_VERIFY / PENDING_REVIEW / HARD_MISMATCH.
 * `decideAndRecordVerification()` applies that decision to the database,
 * including the duplicate-verified-student-ID guard.
 *
 * RULES (per the shared contract)
 * - AUTO_VERIFY only if ALL of: front readable; studentId confidence >= 0.75
 *   AND matches registration (normalised); fullName confidence >= 0.75 AND
 *   matches; university matches Metropolitan University; department is not a
 *   conflict; overallConfidence >= 0.70; back readable; back university
 *   matches; not expired; sameImageTwice == false; blankOrUnrelated == false.
 * - HARD_MISMATCH ONLY on high-confidence contradictions: the extracted
 *   student ID or name confidently differs (confidence >= 0.75), the card is
 *   confidently expired, or another VERIFIED/APPROVED row already holds that
 *   student ID (duplicate verified student ID).
 * - Everything uncertain — missing/low-confidence field, overallConfidence
 *   below threshold, back unreadable, non-hard batch conflict, manipulation
 *   signals (any confidence; < 0.8 is explicitly review, >= 0.8 is still
 *   review, NOT a hard mismatch, because the hard-mismatch list is closed) —
 *   routes to PENDING_REVIEW with reasons + field evidence for an admin.
 * - ADDRESS NEVER GATES IDENTITY. The address is extracted and kept as admin
 *   evidence only; a missing, mismatched or different address changes nothing.
 *
 * NORMALISATION
 * - studentId: trim, uppercase, strip spaces and hyphens.
 * - fullName: trim, uppercase, collapse whitespace, strip punctuation.
 * - university: contains "METROPOLITAN UNIVERSITY" after normalisation.
 * - department: normalised equality, with a small alias map (CSE / EEE / BBA
 *   and their full forms). A department that is merely unreadable or
 *   low-confidence is NOT a conflict — it is uncertainty (review).
 * - batch: normalised equality; a confident difference is a NON-HARD conflict
 *   (review), never a hard mismatch — batches are free text and cards print
 *   them in many formats.
 */
import type { GeminiAnalysis } from "./gemini.server.ts";

/** Registration data the decision is checked against. */
export type RegistrationIdentity = {
  fullName: string;
  studentId: string;
  /** Department/programme as typed at registration (free text). */
  department?: string | null;
  /** Batch as typed at registration (free text). */
  batch?: string | null;
};

export type VerificationDecision = "AUTO_VERIFY" | "PENDING_REVIEW" | "HARD_MISMATCH";

/** Field-level evidence kept for the admin review queue. */
export type FieldEvidence = {
  field: string;
  registered: string | null;
  extracted: string | null;
  confidence: number | null;
  match: boolean | null;
};

export type VerificationDecisionResult = {
  decision: VerificationDecision;
  /** Short machine-readable reason codes (also stored on the request row). */
  reasons: string[];
  /** Per-field evidence for the admin review screen. */
  fieldEvidence: FieldEvidence[];
};

export const AUTO_VERIFY_MIN_FIELD_CONFIDENCE = 0.75;
export const AUTO_VERIFY_MIN_OVERALL_CONFIDENCE = 0.7;
export const HARD_MISMATCH_MIN_CONFIDENCE = 0.75;
export const MANIPULATION_REVIEW_MIN_CONFIDENCE = 0.8;

/** Normalise a student ID: trim, uppercase, strip spaces and hyphens. */
export function normalizeStudentId(value: string | null | undefined): string {
  return (value ?? "").trim().toUpperCase().replace(/[\s-]/g, "");
}

/** Normalise a name: trim, uppercase, collapse whitespace, strip punctuation. */
export function normalizeName(value: string | null | undefined): string {
  return (value ?? "")
    .trim()
    .toUpperCase()
    .replace(/['’.,-]/g, "")
    .replace(/\s+/g, " ");
}

/** Normalise a university/department/batch string for comparison. */
export function normalizeText(value: string | null | undefined): string {
  return (value ?? "")
    .trim()
    .toUpperCase()
    .replace(/&/g, "AND")
    .replace(/[^A-Z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const DEPARTMENT_ALIASES: Record<string, string> = {
  CSE: "COMPUTER SCIENCE AND ENGINEERING",
  "COMPUTER SCIENCE AND ENGINEERING": "COMPUTER SCIENCE AND ENGINEERING",
  "COMPUTER SCIENCE ENGINEERING": "COMPUTER SCIENCE AND ENGINEERING",
  EEE: "ELECTRICAL AND ELECTRONIC ENGINEERING",
  "ELECTRICAL AND ELECTRONIC ENGINEERING": "ELECTRICAL AND ELECTRONIC ENGINEERING",
  "ELECTRICAL ELECTRONIC ENGINEERING": "ELECTRICAL AND ELECTRONIC ENGINEERING",
  BBA: "BUSINESS ADMINISTRATION",
  "BUSINESS ADMINISTRATION": "BUSINESS ADMINISTRATION",
};

/** Canonical department form (alias-resolved) for comparison. */
export function canonicalDepartment(value: string | null | undefined): string {
  const normalized = normalizeText(value);
  return DEPARTMENT_ALIASES[normalized] ?? normalized;
}

/** True when the extracted university text names Metropolitan University. */
export function universityMatchesMetropolitan(
  value: string | null | undefined,
): boolean {
  return normalizeText(value).includes("METROPOLITAN UNIVERSITY");
}

/**
 * True when a printed validity string is a date in the past.
 * Accepts YYYY-MM-DD, DD/MM/YYYY, MM/YYYY and bare years. Unparseable or
 * absent values return false — expiry is then decided by the `expired` flag
 * alone, never by guessing.
 */
export function validityIsExpired(validity: string | null | undefined): boolean {
  if (!validity) return false;
  const text = validity.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(text);
  const dmy = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/.exec(text);
  const my = /^(\d{1,2})[/.-](\d{4})$/.exec(text);
  let date: Date | null = null;
  if (iso) date = new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
  else if (dmy) date = new Date(Number(dmy[3]), Number(dmy[2]) - 1, Number(dmy[1]));
  else if (my) date = new Date(Number(my[2]), Number(my[1]), 0); // end of month
  if (!date || Number.isNaN(date.getTime())) return false;
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  return date < today;
}

/**
 * Pure decision function. `duplicateVerifiedStudentId` is true when another
 * VERIFIED/APPROVED row already holds this student ID (checked by the caller
 * inside the verdict transaction — see `decideAndRecordVerification`).
 */
export function decideVerification(input: {
  registration: RegistrationIdentity;
  gemini: GeminiAnalysis;
  duplicateVerifiedStudentId?: boolean;
}): VerificationDecisionResult {
  const { registration, gemini } = input;
  const reasons: string[] = [];
  const fieldEvidence: FieldEvidence[] = [];

  const regStudentId = normalizeStudentId(registration.studentId);
  const extStudentId = normalizeStudentId(gemini.front.studentId);
  const regName = normalizeName(registration.fullName);
  const extName = normalizeName(gemini.front.fullName);
  const conf = gemini.front.fieldConfidence;

  const studentIdPresent = extStudentId.length > 0;
  const studentIdConfident = conf.studentId >= HARD_MISMATCH_MIN_CONFIDENCE;
  const studentIdMatches = studentIdPresent && extStudentId === regStudentId;
  const namePresent = extName.length > 0;
  const nameConfident = conf.fullName >= HARD_MISMATCH_MIN_CONFIDENCE;
  const nameMatches = namePresent && extName === regName;

  fieldEvidence.push({
    field: "studentId",
    registered: regStudentId || null,
    extracted: extStudentId || null,
    confidence: conf.studentId,
    match: studentIdPresent ? studentIdMatches : null,
  });
  fieldEvidence.push({
    field: "fullName",
    registered: regName || null,
    extracted: extName || null,
    confidence: conf.fullName,
    match: namePresent ? nameMatches : null,
  });
  fieldEvidence.push({
    field: "university",
    registered: "METROPOLITAN UNIVERSITY",
    extracted: gemini.front.university,
    confidence: conf.university,
    match: gemini.front.university
      ? universityMatchesMetropolitan(gemini.front.university)
      : null,
  });

  // ── HARD_MISMATCH: closed list of high-confidence contradictions ──
  if (studentIdPresent && studentIdConfident && !studentIdMatches) {
    reasons.push("student_id_mismatch");
  }
  if (namePresent && nameConfident && !nameMatches) {
    reasons.push("name_mismatch");
  }
  const expired =
    gemini.back.expired ||
    validityIsExpired(gemini.front.validity) ||
    validityIsExpired(gemini.back.validity);
  if (expired && gemini.back.readable) {
    reasons.push("card_expired");
  } else if (expired && !gemini.back.readable && gemini.back.expired) {
    // The model explicitly flagged expiry even though the back is unreadable.
    reasons.push("card_expired");
  }
  if (input.duplicateVerifiedStudentId) {
    reasons.push("duplicate_student_id");
  }
  if (reasons.length > 0) {
    return { decision: "HARD_MISMATCH", reasons, fieldEvidence };
  }

  // ── AUTO_VERIFY: every gate must pass ──
  const autoReasons: string[] = [];
  if (!gemini.front.readable) autoReasons.push("front_unreadable");
  if (!studentIdMatches || conf.studentId < AUTO_VERIFY_MIN_FIELD_CONFIDENCE) {
    autoReasons.push("student_id_unconfirmed");
  }
  if (!nameMatches || conf.fullName < AUTO_VERIFY_MIN_FIELD_CONFIDENCE) {
    autoReasons.push("name_unconfirmed");
  }
  if (!universityMatchesMetropolitan(gemini.front.university)) {
    autoReasons.push("university_unconfirmed");
  }
  // Department: a confident difference is a conflict (blocks auto-verify);
  // a missing / low-confidence department is uncertainty (also blocks it).
  const regDept = canonicalDepartment(registration.department);
  const extDept = canonicalDepartment(gemini.front.department);
  if (regDept && extDept) {
    fieldEvidence.push({
      field: "department",
      registered: regDept,
      extracted: extDept,
      confidence: conf.department,
      match: extDept === regDept,
    });
    if (extDept !== regDept && conf.department >= HARD_MISMATCH_MIN_CONFIDENCE) {
      autoReasons.push("department_conflict");
    } else if (extDept !== regDept) {
      autoReasons.push("department_unconfirmed");
    }
  } else if (regDept) {
    fieldEvidence.push({
      field: "department",
      registered: regDept,
      extracted: gemini.front.department,
      confidence: conf.department,
      match: null,
    });
    autoReasons.push("department_unconfirmed");
  }
  if (gemini.overallConfidence < AUTO_VERIFY_MIN_OVERALL_CONFIDENCE) {
    autoReasons.push("overall_confidence_low");
  }
  if (!gemini.back.readable) autoReasons.push("back_unreadable");
  if (
    gemini.back.university &&
    !universityMatchesMetropolitan(gemini.back.university)
  ) {
    autoReasons.push("back_university_mismatch");
  } else if (!gemini.back.university) {
    autoReasons.push("back_university_unconfirmed");
  }
  if (gemini.checks.sameImageTwice) autoReasons.push("same_image_twice");
  if (gemini.checks.blankOrUnrelated) autoReasons.push("blank_or_unrelated");
  if (!gemini.checks.looksLikeIdCard) autoReasons.push("not_an_id_card");
  // Manipulation signals: any confidence -> review. (Deliberately NOT a hard
  // mismatch: the hard-mismatch list above is closed.)
  if (gemini.checks.possibleManipulationSignals.length > 0) {
    autoReasons.push(
      gemini.checks.manipulationConfidence >= MANIPULATION_REVIEW_MIN_CONFIDENCE
        ? "possible_manipulation"
        : "possible_manipulation_low_confidence",
    );
  }
  // Batch: a confident difference is a NON-HARD conflict -> review only.
  const regBatch = normalizeText(registration.batch);
  const extBatch = normalizeText(gemini.front.batch);
  if (regBatch && extBatch && extBatch !== regBatch) {
    fieldEvidence.push({
      field: "batch",
      registered: regBatch,
      extracted: extBatch,
      confidence: conf.batch,
      match: false,
    });
    autoReasons.push(
      conf.batch >= HARD_MISMATCH_MIN_CONFIDENCE
        ? "batch_conflict"
        : "batch_unconfirmed",
    );
  }
  // Address is extracted for evidence only and NEVER gates the decision.
  fieldEvidence.push({
    field: "address",
    registered: null,
    extracted: gemini.front.address ?? gemini.back.address ?? null,
    confidence: null,
    match: null,
  });

  if (autoReasons.length === 0) {
    return { decision: "AUTO_VERIFY", reasons: [], fieldEvidence };
  }
  // The model's own verdict is advisory: a model AUTO_VERIFY never overrides
  // a failed gate above, and a model HARD_MISMATCH with no high-confidence
  // contradiction of its own still lands in review with its reasons kept.
  const mergedReasons =
    gemini.verdict === "MANUAL_REVIEW" || gemini.verdict === "HARD_MISMATCH"
      ? [...new Set([...autoReasons, ...gemini.reasons])]
      : autoReasons;
  return { decision: "PENDING_REVIEW", reasons: mergedReasons, fieldEvidence };
}

/**
 * Minimal DB port for recording a decision. The caller supplies a client
 * whose `query` runs inside ONE database transaction (see below) — the
 * duplicate check and the verdict write MUST be atomic, otherwise two
 * concurrent verifications of the same student ID could both auto-verify.
 *
 * SCHEMA (verified against `migrations/0002_registration.sql`, DB stream):
 * - verification_requests(id, user_id, status, decision_reason, ocr_json,
 *   confidence, submitted_at, decided_at, decided_by); status CHECK is
 *   ('pending_review','manual_review','auto_verified','verification_failed',
 *   'rejected','approved'). Evidence lives in `ocr_json`; the model's
 *   overall confidence in `confidence`. NO created_at / updated_at columns.
 * - student_profiles(user_id, status, student_id, ...); status CHECK is
 *   ('pending_review','active','rejected','suspended') — a verified student
 *   is 'active' (there is NO 'verified' status value).
 * Status mapping used here: AUTO_VERIFY -> request 'auto_verified' +
 * profile 'active'; PENDING_REVIEW -> request 'manual_review' (decided_at
 * stays NULL — an admin still has to decide) + profile stays
 * 'pending_review'; HARD_MISMATCH -> request 'rejected' + profile stays
 * 'pending_review' (a verdict, not a ban; the student can resubmit).
 */
export type VerificationDb = {
  query: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
};

export type RecordVerificationInput = {
  verificationRequestId: string;
  userId: string;
  registration: RegistrationIdentity;
  gemini: GeminiAnalysis;
  /** SHA-256 prefixes / hashes for the audit trail (never image bytes). */
  frontSha256: string;
  backSha256: string;
  referenceSha256?: string;
};

/**
 * Thrown when a verification attempt arrives for a request a human admin
 * (or an earlier attempt) already decided. Mirrors
 * `decideApplicationImpl` (`ALREADY_DECIDED`, 409): a stale/slow attempt
 * must never silently overwrite that decision. Callers that fail closed
 * (`attemptVerification`) report it as `unavailable`; the status lookup
 * remains the source of truth for the decided outcome.
 */
export class VerificationAlreadyDecidedError extends Error {
  readonly code = "ALREADY_DECIDED";
  readonly status = 409;
  constructor(status: string) {
    super(`ALREADY_DECIDED: verification request was already decided (status: ${status}).`);
    this.name = "VerificationAlreadyDecidedError";
  }
}

/** Statuses a verification attempt may still decide. */
const DECIDABLE_REQUEST_STATUSES = new Set([
  "pending_review",
  "manual_review",
  "verification_failed",
]);

/**
 * Check the duplicate-verified-student-ID guard, decide, and record the
 * verdict — intended to be called INSIDE one transaction supplied by the
 * caller (e.g. via the `withTransaction` helper in
 * `@/lib/registration/register.server`). The `db` passed here must already
 * be the transactional client; this function does not open its own
 * transaction because `getSql()` exposes no transaction API and a
 * BEGIN/COMMIT issued through a pooled client would not be atomic.
 */
export async function decideAndRecordVerification(
  db: VerificationDb,
  input: RecordVerificationInput,
): Promise<VerificationDecisionResult & { verificationRequestId: string }> {
  // Guard FIRST, inside the transaction, with the request row locked:
  // a slow/stale attempt (first registration, resubmit, or recovery —
  // all three run through this function) must never overwrite a human
  // admin decision that landed while Gemini was running. Only an
  // undecided request may proceed (Wave 1 fix 2).
  //
  // The guard also reads the applicant's `"emailVerified"` (G1): an
  // automated `auto_verified` verdict requires a verified email. The
  // join can only yield NULL when the user row is missing — impossible
  // in production, because `verification_requests.user_id` is
  // `REFERENCES "user"(id) ON DELETE CASCADE`, so a missing user deletes
  // the request with it. Only an explicit `false` blocks auto-verify;
  // NULL (no row to read) does not invent a block.
  // E2E harness finding (2026-11-28, Worker 4): a bare `FOR UPDATE`
  // on this query FAILS on real Postgres with 0A000 "FOR UPDATE cannot
  // be applied to the nullable side of an outer join" — the clause
  // tries to lock the LEFT JOIN's nullable `"user"` side. Every Gemini
  // attempt then failed closed with VERDICT_WRITE_FAILED and no verdict
  // could ever be recorded (all prior tests used fake DbPorts, so the
  // SQL never ran against real Postgres). `FOR UPDATE OF vr` locks
  // only the request row — the row this guard exists to lock — and is
  // legal with the outer join; the user row needs no lock (its
  // `emailVerified` is read, never written, here).
  const locked = await db.query(
    `select vr.status, u."emailVerified" as email_verified
       from verification_requests vr
       left join "user" u on u.id = vr.user_id
      where vr.id = $1 for update of vr limit 1`,
    [input.verificationRequestId],
  );
  if (locked.length === 0) {
    throw new Error(
      `VERIFICATION_NOT_FOUND: no verification request ${input.verificationRequestId}.`,
    );
  }
  const currentStatus = String(locked[0].status ?? "");
  if (!DECIDABLE_REQUEST_STATUSES.has(currentStatus)) {
    throw new VerificationAlreadyDecidedError(currentStatus);
  }
  const emailVerified = locked[0].email_verified;
  const studentId = normalizeStudentId(input.registration.studentId);
  const duplicates = await db.query(
    `select user_id from student_profiles
      where student_id = $1 and status = 'active' and user_id <> $2 limit 1`,
    [studentId, input.userId],
  );
  const duplicateVerifiedStudentId = duplicates.length > 0;
  const result = decideVerification({
    registration: input.registration,
    gemini: input.gemini,
    duplicateVerifiedStudentId,
  });
  // G1 — block AUTOMATED activation only: an otherwise auto-verifiable
  // application whose email is still unverified routes to manual review
  // instead of auto-verifying, with a reason naming the cause. A human
  // admin decision is never blocked on email verification (see
  // `decideApplicationImpl` — it does not check `emailVerified`).
  let decision = result.decision;
  let reasons = result.reasons;
  if (decision === "AUTO_VERIFY" && emailVerified === false) {
    decision = "PENDING_REVIEW";
    reasons = [...reasons, "email_not_verified"];
  }
  const requestStatus =
    decision === "AUTO_VERIFY"
      ? "auto_verified"
      : decision === "HARD_MISMATCH"
        ? "rejected"
        : "manual_review";
  const studentStatus =
    decision === "AUTO_VERIFY" ? "active" : "pending_review";
  const now = new Date().toISOString();
  // decided_at is set only for final verdicts; a manual-review routing is
  // not a decision yet, so it stays NULL for an admin to fill in.
  const decidedAt = decision === "PENDING_REVIEW" ? null : now;
  // `ocr_json` is a LEGACY column name: it stores the Gemini analysis
  // JSON (fieldEvidence, geminiVerdict, geminiReasons,
  // overallConfidence), not output from an OCR engine — no OCR engine
  // exists in this repo. The column is not renamed: renaming would
  // need a schema migration touching every reader/writer for zero
  // functional benefit (see the final pre-deployment report).
  await db.query(
    `update verification_requests set status = $1, decision_reason = $2,
       ocr_json = $3::jsonb, confidence = $4, decided_at = $5 where id = $6`,
    [
      requestStatus,
      reasons.join(",") || null,
      JSON.stringify({
        fieldEvidence: result.fieldEvidence,
        geminiVerdict: input.gemini.verdict,
        geminiReasons: input.gemini.reasons,
        overallConfidence: input.gemini.overallConfidence,
        frontSha256: input.frontSha256,
        backSha256: input.backSha256,
        // Honest reference flag: true only when a reference image actually
        // calibrated the prompt (its SHA-256 is recorded, never the image).
        // False (the normal case) means the prompt's words-only layout
        // description was used and no secure reference was available.
        referenceAvailable: Boolean(input.referenceSha256),
        ...(input.referenceSha256
          ? { referenceSha256: input.referenceSha256 }
          : {}),
      }),
      input.gemini.overallConfidence,
      decidedAt,
      input.verificationRequestId,
    ],
  );
  await db.query(
    `update student_profiles set status = $1, updated_at = $2 where user_id = $3`,
    [studentStatus, now, input.userId],
  );
  // `decision` / `reasons` are the FORCED values when the email gate
  // (G1) rerouted an AUTO_VERIFY to manual review — the caller must see
  // the verdict that was actually recorded, not the pre-gate one.
  return {
    ...result,
    decision,
    reasons,
    verificationRequestId: input.verificationRequestId,
  };
}
