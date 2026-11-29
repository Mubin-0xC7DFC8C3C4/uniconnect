/**
 * Registration submission core (server-only).
 *
 * `processRegistrationSubmission` is the ordering-sensitive core of the
 * `submitRegistration` server function, extracted here (a server-only
 * module with only relative imports) so it is unit-testable in plain
 * `node:test` — the `createServerFn` handler in
 * `./registration.functions.ts` cannot be imported there (it pulls in
 * the `@/` alias and the framework). The handler dynamically imports
 * this module and delegates to it.
 *
 * `toFailure` here mirrors the one in `./registration.functions.ts`
 * (same mapping: domain error with code+status, ZodError ->
 * INVALID_INPUT 400, anything else re-thrown). It is duplicated rather
 * than imported because this module must stay free of the framework /
 * `@/` imports that the `.functions.ts` file carries. Keep the two in
 * sync.
 */
import type { RegisterFnResult } from "./registration.functions.ts";

/**
 * ORDER (2026-11-29, registration-flow fix): the ID images are validated
 * BEFORE the account is created, and the signup OTP is issued only AFTER
 * both images are stored. A genuine image-validation failure (wrong
 * type, too large, empty, front == back) therefore creates NO account
 * and sends NO OTP — the applicant corrects the submission on the
 * sign-up form and resubmits. A storage failure still creates the
 * account (partial registration) but sends no OTP either; the applicant
 * uploads the photos via document recovery and requests a code then.
 * No automatic check of the card's CONTENTS (name, student ID,
 * university, clarity, authenticity) runs here: that requires Gemini,
 * which is disabled by owner decision, so content verification is
 * manual university review — see `verification-runner.server.ts`.
 */
/** Domain error carried by a server-only implementation (`code` + `status`). */
type ServerFnFailure = {
  ok: false;
  code: string;
  status: number;
  message: string;
};

function toFailure(err: unknown): ServerFnFailure {
  const record = (err ?? {}) as { code?: unknown; status?: unknown; message?: unknown };
  if (typeof record.code === "string" && typeof record.status === "number") {
    return {
      ok: false,
      code: record.code,
      status: record.status,
      message: typeof record.message === "string" ? record.message : record.code,
    };
  }
  if (err instanceof Error && err.name === "ZodError") {
    return { ok: false, code: "INVALID_INPUT", status: 400, message: err.message };
  }
  // Not a domain failure — let the caller surface it as a 500.
  throw err;
}

export type SubmitRegistrationDeps = {
  registerStudent?: typeof import("./register.server").registerStudent;
  uploadIdDocuments?: typeof import("./register.server").uploadIdDocuments;
  validateIdImage?: typeof import("./register.server").validateIdImage;
  issueSignupOtp?: typeof import("./signup-otp.server").issueSignupOtp;
  attemptVerification?: typeof import("./verification-runner.server").attemptVerification;
  resolveVerificationRunner?: typeof import("./verification-runner.server").resolveVerificationRunner;
  runVerificationWithImages?: typeof import("./verification-runner.server").runVerificationWithImages;
  issueVerificationStatusToken?: typeof import("./verification-status.server").issueVerificationStatusToken;
};

export type SubmitRegistrationInput = {
  fields: Record<string, string>;
  front: { bytes: Buffer; mimeType: string };
  back: { bytes: Buffer; mimeType: string };
  ip: string;
};

/**
 * The registration core, extracted from the `submitRegistration` handler
 * so the ordering is unit-testable (the handler itself is a framework
 * `createServerFn` and cannot be invoked directly in `node:test`).
 * `deps` overrides the real implementations — tests inject fakes/spies
 * to prove that a validation failure creates no account and issues no
 * OTP, and that an upload failure issues no OTP. Production passes no
 * deps and the real modules are dynamically imported (this file is
 * client-importable, so server-only modules must never be statically
 * imported here).
 */
export async function processRegistrationSubmission(
  input: SubmitRegistrationInput,
  deps: SubmitRegistrationDeps = {},
): Promise<RegisterFnResult> {
  const registerServer = await import("./register.server.ts");
  const registerStudent = deps.registerStudent ?? registerServer.registerStudent;
  const uploadIdDocuments =
    deps.uploadIdDocuments ?? registerServer.uploadIdDocuments;
  const validateIdImage = deps.validateIdImage ?? registerServer.validateIdImage;
  // 1. Validate BOTH images BEFORE creating any account. A failure here
  // is a plain 400 — no user row, no verification request, no OTP.
  // (`uploadIdDocuments` re-validates below; this early check is what
  // keeps a bad image from creating a partial registration.)
  try {
    const frontChecked = validateIdImage(input.front);
    const backChecked = validateIdImage(input.back);
    if (frontChecked.sha256 === backChecked.sha256) {
      throw new registerServer.RegistrationError(
        registerServer.ID_CARD_SAME_IMAGE,
        400,
        "The front and back images must be different photos",
      );
    }
  } catch (err) {
    return toFailure(err);
  }
  // 2. Create the account (duplicates + field validation inside).
  let registered: { userId: string; verificationRequestId: string };
  try {
    registered = await registerStudent(input.fields);
  } catch (err) {
    return toFailure(err);
  }
  // 3. Store both images. A failure here is a partial registration
  // (account exists, no images) — and NO OTP is sent, so the applicant
  // cannot verify an email for an application with no photos.
  let uploaded: {
    front: { storageKey: string; sha256: string };
    back: { storageKey: string; sha256: string };
  };
  try {
    uploaded = await uploadIdDocuments({
      userId: registered.userId,
      verificationRequestId: registered.verificationRequestId,
      front: input.front,
      back: input.back,
    });
  } catch (err) {
    const failure = toFailure(err);
    return {
      ...failure,
      partialRegistration: {
        userId: registered.userId,
        verificationRequestId: registered.verificationRequestId,
      },
    };
  }
  // 4. Signup email OTP (G1): issue best-effort ONLY after the account
  // AND both images exist. Email down / unconfigured must NEVER fail a
  // registration — log server-side and continue; the applicant stays
  // unverified and can request a code later, which then fails honestly
  // with 503.
  try {
    const issueSignupOtp =
      deps.issueSignupOtp ??
      (await import("./signup-otp.server.ts")).issueSignupOtp;
    await issueSignupOtp(
      {
        userId: registered.userId,
        email: input.fields.personalEmail,
      },
      { ip: input.ip },
    );
  } catch (err) {
    console.error(
      "[registration] signup OTP could not be issued for user",
      registered.userId,
      err,
    );
  }
  // 5. Gemini verification attempt, AFTER the documents are stored —
  // the same fail-closed attempt recovery and resubmission run (one
  // policy, one runner). Synchronous by design: the applicant waits
  // for the verdict and the response carries it, exactly as the
  // recovery/resubmit handlers do. A failure here is reported as
  // `verification.outcome: "unavailable"`; the request stays
  // `pending_review` and is retryable via document recovery.
  // The decision layer normalises the identity (student ID / name)
  // itself — see `decideVerification` — so the raw fields are passed.
  // GATE (2026-11-29, owner decision): Gemini runs ONLY when the
  // GEMINI_ID_VERIFICATION_ENABLED flag is on AND the student
  // consented (`input.fields.geminiConsent`). Otherwise the runner is
  // `null` and the attempt reports `not_attempted` — the request
  // stays `pending_review` for MANUAL university review and no image
  // is sent to Gemini. Consent is necessary but NOT sufficient.
  const runnerServer = await import("./verification-runner.server.ts");
  const attemptVerification =
    deps.attemptVerification ?? runnerServer.attemptVerification;
  const resolveVerificationRunner =
    deps.resolveVerificationRunner ?? runnerServer.resolveVerificationRunner;
  const runVerificationWithImages =
    deps.runVerificationWithImages ?? runnerServer.runVerificationWithImages;
  const verification = await attemptVerification(
    {
      verificationRequestId: registered.verificationRequestId,
      userId: registered.userId,
      registration: {
        fullName: input.fields.fullName.trim(),
        studentId: input.fields.studentId,
        department: input.fields.department,
        batch: input.fields.batch,
      },
      front: input.front,
      back: input.back,
      frontSha256: uploaded.front.sha256,
      backSha256: uploaded.back.sha256,
    },
    resolveVerificationRunner(
      input.fields.geminiConsent === "true",
      runVerificationWithImages,
    ),
  );
  const status =
    verification.outcome === "decided"
      ? verification.requestStatus
      : "pending_review";
  // 6. Status token (best-effort): a failure does not fail a completed
  // registration — log server-side, return null, and let the status
  // page fall back to the signed-in session lookup.
  let statusToken: string | null = null;
  try {
    const statusServer = await import("./verification-status.server.ts");
    const issueVerificationStatusToken =
      deps.issueVerificationStatusToken ??
      statusServer.issueVerificationStatusToken;
    statusToken = await issueVerificationStatusToken(
      registered.verificationRequestId,
    );
  } catch (err) {
    console.error(
      "[registration] status token could not be issued for request",
      registered.verificationRequestId,
      err,
    );
  }
  return {
    ok: true,
    userId: registered.userId,
    verificationRequestId: registered.verificationRequestId,
    status,
    verification,
    statusToken,
    statusTokenUnavailable: statusToken === null,
    documents: [
      {
        side: "front" as const,
        byteSize: input.front.bytes.length,
        sha256Hex: uploaded.front.sha256,
      },
      {
        side: "back" as const,
        byteSize: input.back.bytes.length,
        sha256Hex: uploaded.back.sha256,
      },
    ],
  };
}
