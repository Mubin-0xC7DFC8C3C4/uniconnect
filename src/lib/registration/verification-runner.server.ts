/**
 * Shared Gemini verification runner (server-only, Stream C).
 *
 * THE ONE VERIFICATION PATH. First registration, document recovery and
 * resubmission all run Gemini through `runVerificationWithImages` — the
 * same adapter call, the same decision function, the same recording
 * transaction — so the verification policy is one policy in code, not
 * three copies that can drift. The per-flow `.functions.ts` modules used
 * to inline an identical ~20-line closure each; they now import this.
 *
 * POLICY (see `docs/GEMINI_FIRST_REGISTRATION.md` for the full record):
 * - Gemini runs AFTER both ID images are stored, never before. The
 *   images sent are the bytes just stored (first registration /
 *   resubmission) or re-read from storage (recovery retry) — never
 *   client-supplied URLs.
 * - `runVerificationWithImages` THROWS `GeminiUnavailableError` (503
 *   `VERIFICATION_UNAVAILABLE`) when Gemini cannot run at all (no key,
 *   API down, timeout). It never returns a success in that case.
 * - `attemptVerification` is the fail-closed wrapper the submission
 *   flows use: any failure of the attempt — Gemini unavailable, DB
 *   error writing the verdict — leaves the request `pending_review`
 *   and reports `outcome: "unavailable"`. The request is then owned by
 *   the admin queue and retryable via document recovery; it is never
 *   reported as verified, and never a false success.
 * - Uncertainty never auto-verifies: `decideAndRecordVerification`
 *   routes every uncertain case to `manual_review` (see
 *   `../verification/verify-id.server.ts` for the closed hard-mismatch
 *   list and the auto-verify gates).
 *
 * CPU: the flow costs ~105 ms of local-Node CPU for two 5 MiB images
 * (Gemini request `JSON.stringify` ~78 ms dominates) — 7.8x over the
 * Workers Free 10 ms budget, fine on Workers Paid (30 s). That cost
 * is a property of the flow, identical in all three callers; it is
 * not a reason to leave first registration admin-only while recovery
 * and resubmission auto-verify. See `docs/WORKERS_COMPATIBILITY.md`
 * §5 for the measurements.
 */
import { analyzeIdCard, GeminiUnavailableError, isGeminiIdVerificationEnabled, type GeminiCallResult, type GeminiInput } from "../verification/gemini.server.ts";
import {
  decideAndRecordVerification,
  type VerificationDecisionResult,
} from "../verification/verify-id.server.ts";
import {
  ID_CARD_SAME_IMAGE,
  RegistrationError,
  validateIdImage,
  withTransaction,
  type DbPort,
  type IdImageInput,
} from "./register.server.ts";

/**
 * Everything one verification attempt needs. `frontSha256` /
 * `backSha256` are the hashes the caller already computed (e.g. from
 * `uploadIdDocuments`); the runner re-derives them from the bytes with
 * `validateIdImage` and records the DERIVED hashes, so the audit trail
 * always describes the exact bytes Gemini saw.
 */
export type VerificationRunnerArgs = {
  verificationRequestId: string;
  userId: string;
  registration: {
    fullName: string;
    studentId: string;
    department?: string;
    batch?: string;
  };
  front: IdImageInput;
  back: IdImageInput;
  frontSha256: string;
  backSha256: string;
};

/** The runner's contract: one attempt, decision recorded, or throw. */
export type VerificationRunnerFn = (
  args: VerificationRunnerArgs,
) => Promise<VerificationDecisionResult & { verificationRequestId: string }>;

export type VerificationRunnerDeps = {
  /** Override for tests: replaces the real Gemini call. */
  analyzeIdCardImpl?: (input: GeminiInput) => Promise<GeminiCallResult>;
  /** Override for tests: replaces `withTransaction`. */
  transact?: <T>(fn: (db: DbPort) => Promise<T>) => Promise<T>;
};

/**
 * THE Gemini gate (2026-11-29, owner decision — consent does NOT
 * override Google's Free Tier restriction).
 *
 * Gemini may be called for a verification request ONLY when BOTH hold:
 *   1. `GEMINI_ID_VERIFICATION_ENABLED=true` — the explicit opt-in flag
 *      (default OFF). It must stay OFF in production unless an
 *      appropriately authorized data-protection arrangement exists (a
 *      paid tier or a university arrangement — an owner/university
 *      decision, never assumed). With the flag off, real student ID
 *      verification routes to MANUAL university review.
 *   2. `consent` — the student's explicit consent recorded with the
 *      registration (`verification_requests.gemini_consent`). Consent
 *      is NECESSARY but NOT sufficient: it never authorises a Gemini
 *      send on its own.
 *
 * When the gate is closed the callers pass a `null` runner to
 * `attemptVerification`, which reports `{attempted:false, outcome:
 * "not_attempted"}` and leaves the request `pending_review` for the
 * admin queue. Gemini is never called, no key is needed, and no image
 * leaves the private store.
 */
export function shouldRunGeminiVerification(consent: boolean): boolean {
  return consent === true && isGeminiIdVerificationEnabled();
}

/**
 * Resolve the runner a submission flow should pass to
 * `attemptVerification`: the real runner when the Gemini gate is open,
 * `null` (skip verification, request stays `pending_review`) when it
 * is closed. `runner` is the flow's runner (or an injected test
 * double); it is only returned when the gate is open.
 */
export function resolveVerificationRunner(
  consent: boolean,
  runner: VerificationRunnerFn | null,
): VerificationRunnerFn | null {
  return shouldRunGeminiVerification(consent) ? runner : null;
}

/**
 * Run one Gemini verification attempt on two in-hand ID images and
 * record the decision in one transaction.
 *
 * Callers MUST route through `resolveVerificationRunner` (or
 * `shouldRunGeminiVerification`) first: this function itself always
 * calls Gemini when invoked. The gate lives at the call sites so the
 * runner stays a pure "attempt + record" unit for tests.
 *
 * @throws {RegistrationError} 400 `ID_CARD_SAME_IMAGE` (or invalid
 *   image) — the caller validated already, so this is defence in depth.
 * @throws {GeminiUnavailableError} 503 `VERIFICATION_UNAVAILABLE`
 *   when Gemini cannot run (no key, API down, timeout). Fail closed.
 */
export async function runVerificationWithImages(
  args: VerificationRunnerArgs,
  deps: VerificationRunnerDeps = {},
): Promise<VerificationDecisionResult & { verificationRequestId: string }> {
  // Re-derive the detected MIME type from the bytes (the declared type
  // is never trusted) — Gemini needs the type that matches the payload.
  const frontChecked = validateIdImage(args.front);
  const backChecked = validateIdImage(args.back);
  if (frontChecked.sha256 === backChecked.sha256) {
    throw new RegistrationError(
      ID_CARD_SAME_IMAGE,
      400,
      "The front and back images must be different photos",
    );
  }
  const analyze = deps.analyzeIdCardImpl ?? analyzeIdCard;
  const { analysis } = await analyze({
    frontBase64: args.front.bytes.toString("base64"),
    frontMimeType: frontChecked.mimeType,
    backBase64: args.back.bytes.toString("base64"),
    backMimeType: backChecked.mimeType,
  });
  const transact = deps.transact ?? withTransaction;
  return transact(async (db) =>
    decideAndRecordVerification(db, {
      verificationRequestId: args.verificationRequestId,
      userId: args.userId,
      registration: args.registration,
      gemini: analysis,
      frontSha256: frontChecked.sha256,
      backSha256: backChecked.sha256,
    }),
  );
}

/** The request status a recorded decision leaves behind. */
export type VerificationRequestStatus =
  | "auto_verified"
  | "manual_review"
  | "rejected";

export type VerificationAttemptOutcome =
  | {
      attempted: true;
      outcome: "decided";
      decision: VerificationDecisionResult & { verificationRequestId: string };
      /** Request status after the recorded decision. */
      requestStatus: VerificationRequestStatus;
    }
  | {
      attempted: true;
      outcome: "unavailable";
      /**
       * WHY the attempt did not decide (Wave 1 fix 12 — observability):
       * `VERIFICATION_UNAVAILABLE` — Gemini could not run at all (no key,
       * API down, timeout); `VERDICT_WRITE_FAILED` — anything else that
       * failed inside the attempt (e.g. a DB error recording the verdict).
       * Both leave the request `pending_review`; the distinction tells an
       * operator whether to look at Gemini or at the database.
       */
      reason: "VERIFICATION_UNAVAILABLE" | "VERDICT_WRITE_FAILED";
    }
  | { attempted: false; outcome: "not_attempted" };

/**
 * Fail-closed verification attempt for the submission flows. `runner`
 * is the verification runner to use; `null` means the caller
 * deliberately skips verification (the request stays `pending_review`
 * and the outcome says so — used when a flow has no runner wired).
 *
 * Any failure inside the attempt — Gemini unavailable, timeout, DB
 * error recording the verdict — is caught, logged server-side with the
 * error class + message (never image bytes or keys), and reported as
 * `outcome: "unavailable"` with a `reason` distinguishing a Gemini
 * outage (`VERIFICATION_UNAVAILABLE`) from a verdict-write failure
 * (`VERDICT_WRITE_FAILED`, e.g. a DB error — Wave 1 fix 12). The request
 * stays `pending_review`: the admin queue owns it and document recovery
 * can retry it. Nothing here ever reports a verification success that
 * did not happen.
 */
export async function attemptVerification(
  args: VerificationRunnerArgs,
  runner: VerificationRunnerFn | null,
): Promise<VerificationAttemptOutcome> {
  if (!runner) {
    return { attempted: false, outcome: "not_attempted" };
  }
  try {
    const decision = await runner(args);
    const requestStatus: VerificationRequestStatus =
      decision.decision === "AUTO_VERIFY"
        ? "auto_verified"
        : decision.decision === "HARD_MISMATCH"
          ? "rejected"
          : "manual_review";
    return { attempted: true, outcome: "decided", decision, requestStatus };
  } catch (err) {
    const code = (err as unknown as { code?: unknown } | null | undefined)?.code;
    const kind =
      typeof code === "string"
        ? code
        : err instanceof Error
          ? err.name
          : "unknown";
    // Gemini could not run at all vs the verdict could not be written:
    // different causes, different runbooks — report them distinctly.
    const reason =
      err instanceof GeminiUnavailableError || code === "VERIFICATION_UNAVAILABLE"
        ? "VERIFICATION_UNAVAILABLE"
        : "VERDICT_WRITE_FAILED";
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      `[verification] verification attempt failed for request ${args.verificationRequestId} (${kind}): ${message} — reason ${reason}; request stays pending_review`,
    );
    return { attempted: true, outcome: "unavailable", reason };
  }
}
