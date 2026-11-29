/**
 * Frontend client for the registration / verification / password-reset
 * contract.
 *
 * WIRED (2026-11-27, Stream A; resubmit wired 2026-11-28, coordinator):
 * every call below is a TanStack Start `createServerFn` RPC —
 * `src/lib/registration/registration.functions.ts` (registration submit,
 * verification status), `src/lib/registration/resubmit.functions.ts`
 * (rejected-applicant resubmission + prefill), and
 * `src/lib/auth/password-reset.functions.ts` (password reset). There are no
 * REST endpoints to re-point any more: the previous `/api/registration*`
 * paths never existed as HTTP routes, and server functions natively carry
 * the multipart `FormData` (including the ID image `File`s), so no parallel
 * REST surface was built. The pages call only the exported functions below
 * and must not change transport themselves.
 *
 * VERIFICATION-STATUS LOOKUP (mismatch resolved): a pending applicant has
 * no session, so status is looked up by a short-lived, single-application,
 * server-issued status token — never by `applicationId` alone. Registration
 * returns the plaintext token once; it is stored in this browser
 * (`STATUS_TOKEN_STORAGE_KEY`) and sent with status polls; the server
 * stores only its SHA-256 hash, scoped to one verification request,
 * expiring in 7 days, consumed the first time it delivers a terminal
 * decision. Guessing another `applicationId` returns 404, not another
 * applicant's status. Applicants who ARE signed in (or who lost the token)
 * use the session lookup instead (`fetchMyVerificationStatus`).
 *
 * Contract shapes (do not drift):
 * - register (multipart) -> { userId, verificationRequestId,
 *   status: "pending_review", statusToken, documents: [{ side,
 *   byteSize, sha256Hex }] } — storage keys are never returned to the
 *   browser (Wave 1 fix 15); no client code used them.
 * - verification status -> { status, studentStatus, decisionReason,
 *   submittedAt, decidedAt }
 * - requestReset(email) -> always generic 200
 * - verifyAndReset(email, code, newPassword) -> 200 on success,
 *   400 OTP_INVALID_OR_EXPIRED, 403 OTP_ATTEMPTS_EXCEEDED,
 *   503 EMAIL_NOT_CONFIGURED
 *
 * No live backend, database, email service, or Gemini is available to
 * verify against here — a call fails honestly (never claims success before
 * the backend confirms it) until the backend is configured and the
 * migrations are applied.
 */

import {
  getMyVerificationStatus as getMyVerificationStatusFn,
  getVerificationStatusByToken as getVerificationStatusByTokenFn,
  submitRegistration as submitRegistrationFn,
} from "@/lib/registration/registration.functions";
import {
  getMyRecoveryState as getMyRecoveryStateFn,
  getRecoveryStateByToken as getRecoveryStateByTokenFn,
  recoverDocumentsByToken as recoverDocumentsByTokenFn,
  recoverMyDocuments as recoverMyDocumentsFn,
  retryMyVerification as retryMyVerificationFn,
  retryVerificationByToken as retryVerificationByTokenFn,
  type RecoverDocumentsResult,
  type RecoveryStateResult,
  type RetryVerificationResult,
} from "@/lib/registration/document-recovery.functions";
import {
  getResubmissionPrefill as getResubmissionPrefillFn,
  submitResubmission as submitResubmissionFn,
} from "@/lib/registration/resubmit.functions";
import {
  requestPasswordReset as requestPasswordResetFn,
  verifyAndResetPassword as verifyAndResetPasswordFn,
} from "@/lib/auth/password-reset.functions";
import {
  resendSignupOtpBySession as resendSignupOtpBySessionFn,
  resendSignupOtpByToken as resendSignupOtpByTokenFn,
  verifySignupOtpBySession as verifySignupOtpBySessionFn,
  verifySignupOtpByToken as verifySignupOtpByTokenFn,
} from "@/lib/registration/signup-otp.functions";
import type {
  VerificationAttemptOutcome,
  VerificationRequestStatus,
} from "@/lib/registration/verification-runner.server";

/** sessionStorage key for the pending applicant's status token (this tab only — Wave 1 fix 7). */
export const STATUS_TOKEN_STORAGE_KEY = "uniconnect-verification-status-token";

/** Kept for display/back-compat: the application id is NOT a credential. */
export const REGISTRATION_APPLICATION_STORAGE_KEY =
  "uniconnect-registration-application";

export type IdDocumentSide = "front" | "back";

export type UploadedDocument = {
  side: IdDocumentSide;
  byteSize: number;
  sha256Hex: string;
};

export type RegisterResponse = {
  userId: string;
  verificationRequestId: string;
  /**
   * Request status AFTER the first-submission verification attempt —
   * `pending_review` when Gemini could not run, the recorded decision
   * status when it ran. (Coordinator fix 2026-11-28: this was hardcoded
   * to `"pending_review"` and the attempt outcome was dropped, so the
   * page could never report an auto-verified registration honestly.)
   */
  status: "pending_review" | VerificationRequestStatus;
  /** The first-submission verification attempt (see `RegisterFnResult`). */
  verification: VerificationAttemptOutcome;
  /** Plaintext status token (once) — null when the server could not issue one. */
  statusToken: string | null;
  statusTokenUnavailable: boolean;
  documents: UploadedDocument[];
};

export type { VerificationState } from "./registration/registration-inputs";
export { toVerificationState } from "./registration/registration-inputs";

/**
 * Partial-registration document recovery (Stream D — the verification page
 * previously imported the six server functions directly from
 * `@/lib/registration/document-recovery.functions`; the wrappers below are
 * the same thin-client shape as every other call in this file: `{ ok: true,
 * …payload }` is returned unwrapped, `{ ok: false, … }` becomes `ApiError`,
 * transport failures become `ApiError(0, "NETWORK_ERROR")`. Pages should
 * call these wrappers, not the server functions, so the transport stays in
 * exactly one place.
 */
export type { RecoverDocumentsResult, RecoveryStateResult, RetryVerificationResult };

/**
 * Recovery state for a PENDING applicant, by status token (no session).
 * The token is NOT consumed by this read.
 */
export async function getRecoveryStateByToken(
  statusToken: string,
): Promise<RecoveryStateResult> {
  let result: Awaited<ReturnType<typeof getRecoveryStateByTokenFn>>;
  try {
    result = await getRecoveryStateByTokenFn({ data: { token: statusToken } });
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
  const { ok: _ok, ...state } = result;
  return state;
}

/** Recovery state for a SIGNED-IN applicant (session user id). */
export async function getMyRecoveryState(): Promise<RecoveryStateResult> {
  let result: Awaited<ReturnType<typeof getMyRecoveryStateFn>>;
  try {
    result = await getMyRecoveryStateFn();
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
  const { ok: _ok, ...state } = result;
  return state;
}

/**
 * Re-upload front/back ID images for a pending applicant, by status token.
 * `form` must carry: idFront (File), idBack (File), token. On success the
 * documents are saved against the SAME request and a fresh verification
 * attempt runs; `verification.outcome: "unavailable"` means Gemini could
 * not run — the documents ARE saved and the request stays `pending_review`.
 */
export async function recoverDocumentsByToken(
  form: FormData,
): Promise<RecoverDocumentsResult> {
  let result: Awaited<ReturnType<typeof recoverDocumentsByTokenFn>>;
  try {
    result = await recoverDocumentsByTokenFn({ data: form });
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
  const { ok: _ok, ...recovered } = result;
  return recovered;
}

/** Re-upload front/back ID images for a SIGNED-IN applicant. */
export async function recoverMyDocuments(
  form: FormData,
): Promise<RecoverDocumentsResult> {
  let result: Awaited<ReturnType<typeof recoverMyDocumentsFn>>;
  try {
    result = await recoverMyDocumentsFn({ data: form });
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
  const { ok: _ok, ...recovered } = result;
  return recovered;
}

/**
 * Re-run verification for a pending applicant whose documents are already
 * complete, by status token. No image bytes come from the client — the
 * stored images are re-read server-side.
 */
export async function retryVerificationByToken(
  statusToken: string,
): Promise<RetryVerificationResult> {
  let result: Awaited<ReturnType<typeof retryVerificationByTokenFn>>;
  try {
    result = await retryVerificationByTokenFn({ data: { token: statusToken } });
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
  const { ok: _ok, ...retried } = result;
  return retried;
}

/** Re-run verification for a SIGNED-IN applicant (documents already complete). */
export async function retryMyVerification(): Promise<RetryVerificationResult> {
  let result: Awaited<ReturnType<typeof retryMyVerificationFn>>;
  try {
    result = await retryMyVerificationFn();
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
  const { ok: _ok, ...retried } = result;
  return retried;
}

export type VerificationStatusResponse = {
  status: string;
  studentStatus: string;
  decisionReason: string | null;
  submittedAt: string | null;
  decidedAt: string | null;
  /** Whether the applicant's email has been verified with a signup OTP (G1). */
  emailVerified: boolean;
};

export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  /**
   * Set on a resubmission failure when the new request + profile flip
   * already committed but the image upload failed: the resubmission is
   * resumable via document recovery (Wave 1 fix 6). Undefined otherwise.
   */
  readonly partialResubmission?: {
    userId: string;
    verificationRequestId: string;
    previousRequestId: string;
  };

  constructor(
    status: number,
    code: string | null,
    message: string,
    partialResubmission?: {
      userId: string;
      verificationRequestId: string;
      previousRequestId: string;
    },
  ) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.partialResubmission = partialResubmission;
  }
}

function toApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if (err instanceof Error && err.message === "Unauthorized") {
    return new ApiError(401, "UNAUTHORIZED", "You are not signed in.");
  }
  return new ApiError(
    0,
    "NETWORK_ERROR",
    "Could not reach the server. Check your connection and try again.",
  );
}

/**
 * Submit Step 1 + Step 2 as one multipart FormData to the registration
 * server function. `form` must carry: fullName, studentId, phone,
 * personalEmail, password, confirmPassword, idFront (File), idBack (File).
 */
export async function submitRegistration(form: FormData): Promise<RegisterResponse> {
  let result: Awaited<ReturnType<typeof submitRegistrationFn>>;
  try {
    result = await submitRegistrationFn({ data: form });
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
  return {
    userId: result.userId,
    verificationRequestId: result.verificationRequestId,
    status: result.status,
    verification: result.verification,
    statusToken: result.statusToken,
    statusTokenUnavailable: result.statusTokenUnavailable,
    documents: result.documents,
  };
}

/**
 * Verification status for a pending applicant, by status token. A wrong /
 * expired / already-consumed token (or an unknown application) is a 404 —
 * the caller cannot tell which, by design.
 */
export async function fetchVerificationStatusByToken(
  statusToken: string,
): Promise<VerificationStatusResponse> {
  let result: Awaited<ReturnType<typeof getVerificationStatusByTokenFn>>;
  try {
    result = await getVerificationStatusByTokenFn({ data: { token: statusToken } });
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
  return {
    status: result.status,
    studentStatus: result.studentStatus ?? "",
    decisionReason: result.decisionReason,
    submittedAt: result.submittedAt,
    decidedAt: result.decidedAt,
    emailVerified: result.emailVerified === true,
  };
}

/**
 * Verification status for a signed-in user (session lookup). 401 when
 * there is no session — the caller should fall back to the status token
 * or ask the visitor to sign in.
 */
export async function fetchMyVerificationStatus(): Promise<VerificationStatusResponse> {
  let result: Awaited<ReturnType<typeof getMyVerificationStatusFn>>;
  try {
    result = await getMyVerificationStatusFn();
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
  return {
    status: result.status,
    studentStatus: result.studentStatus ?? "",
    decisionReason: result.decisionReason,
    submittedAt: result.submittedAt,
    decidedAt: result.decidedAt,
    emailVerified: result.emailVerified === true,
  };
}

/** Stage 1 of forgot-password. Always resolves on generic 200 — the caller
 *  must show the same message whether or not the email exists. */
export async function requestPasswordReset(email: string): Promise<void> {
  let result: Awaited<ReturnType<typeof requestPasswordResetFn>>;
  try {
    result = await requestPasswordResetFn({ data: { email } });
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
}

export async function verifyAndResetPassword(input: {
  email: string;
  code: string;
  newPassword: string;
}): Promise<void> {
  let result: Awaited<ReturnType<typeof verifyAndResetPasswordFn>>;
  try {
    result = await verifyAndResetPasswordFn({ data: input });
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
}

/**
 * Registration email verification (G1) — verify a 6-digit signup code,
 * by status token (pending applicant, no session) or by signed-in
 * session. On success the email is marked verified. A wrong/expired
 * code is 400 `OTP_INVALID_OR_EXPIRED`; 5 wrong attempts is 403
 * `OTP_ATTEMPTS_EXCEEDED`.
 */
export async function verifySignupOtpByToken(input: {
  token: string;
  code: string;
}): Promise<void> {
  let result: Awaited<ReturnType<typeof verifySignupOtpByTokenFn>>;
  try {
    result = await verifySignupOtpByTokenFn({ data: input });
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
}

/** Verify a signup code for a signed-in applicant (session user id). */
export async function verifySignupOtpBySession(code: string): Promise<void> {
  let result: Awaited<ReturnType<typeof verifySignupOtpBySessionFn>>;
  try {
    result = await verifySignupOtpBySessionFn({ data: { code } });
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
}

export type ResendSignupOtpResponse = {
  /** True when the email was already verified — no code was sent. */
  alreadyVerified: boolean;
};

/**
 * Request a (new) signup verification code, by status token or by
 * signed-in session. Returns `alreadyVerified: true` when the email
 * was already verified (no code sent). 429 while inside the 60 s
 * resend cooldown; 503 `EMAIL_NOT_CONFIGURED` / `EMAIL_SEND_FAILED`
 * when delivery is unavailable — never a fake "sent".
 */
export async function resendSignupOtpByToken(
  token: string,
): Promise<ResendSignupOtpResponse> {
  let result: Awaited<ReturnType<typeof resendSignupOtpByTokenFn>>;
  try {
    result = await resendSignupOtpByTokenFn({ data: { token } });
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
  return { alreadyVerified: result.alreadyVerified };
}

/** Request a (new) signup verification code for a signed-in applicant. */
export async function resendSignupOtpBySession(): Promise<ResendSignupOtpResponse> {
  let result: Awaited<ReturnType<typeof resendSignupOtpBySessionFn>>;
  try {
    result = await resendSignupOtpBySessionFn();
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
  return { alreadyVerified: result.alreadyVerified };
}

export type ResubmissionPrefillResponse = {
  fullName: string;
  studentId: string;
  department: string | null;
  batch: string | null;
};

export type ResubmitResponse = {
  userId: string;
  verificationRequestId: string;
  previousRequestId: string;
  /** Request status AFTER the resubmission verification attempt. */
  status: "pending_review" | VerificationRequestStatus;
  /** The resubmission verification attempt (see `ResubmitResult`). */
  verification: VerificationAttemptOutcome;
};

/**
 * Non-sensitive prefill for the resubmit form (name / student ID /
 * department / batch the applicant originally entered). Signed-in session
 * only; phone, email and password are never returned. Throws ApiError
 * 404 VERIFICATION_NOT_FOUND / 409 RESUBMIT_NOT_ALLOWED when the
 * application cannot be resubmitted.
 */
export async function getResubmissionPrefill(
  previousRequestId: string,
): Promise<ResubmissionPrefillResponse> {
  let result: Awaited<ReturnType<typeof getResubmissionPrefillFn>>;
  try {
    result = await getResubmissionPrefillFn({ data: { previousRequestId } });
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
  return {
    fullName: result.fullName,
    studentId: result.studentId,
    department: result.department,
    batch: result.batch,
  };
}

/**
 * Submit a resubmission: corrected Step 1 identity + new front/back ID
 * images for a REJECTED application. `form` must carry:
 * previousRequestId, fullName, studentId, idFront (File), idBack (File).
 * Creates a NEW verification request; the old decision is preserved.
 * When the upload fails after the new request was created, the thrown
 * `ApiError` carries `partialResubmission` (the committed request ids)
 * so the page can point the student at document recovery instead of
 * claiming the resubmission failed outright.
 */
export async function submitResubmission(form: FormData): Promise<ResubmitResponse> {
  let result: Awaited<ReturnType<typeof submitResubmissionFn>>;
  try {
    result = await submitResubmissionFn({ data: form });
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(
      result.status,
      result.code,
      result.message,
      result.partialResubmission,
    );
  }
  return {
    userId: result.userId,
    verificationRequestId: result.verificationRequestId,
    previousRequestId: result.previousRequestId,
    status: result.status,
    verification: result.verification,
  };
}
