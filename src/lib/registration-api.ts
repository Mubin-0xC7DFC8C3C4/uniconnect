/**
 * Frontend client for the registration / activation / password-reset
 * contract (registration-workflow redesign, owner brief 2026-11-29).
 *
 * RESTORED 2026-11-30 (owner brief): the student activation client
 * wrappers in this file were restored, superseding the 2026-11-30 12:11
 * owner correction that removed them.
 *
 * Every call below is a TanStack Start `createServerFn` RPC —
 * `src/lib/registration/registration.functions.ts` (registration submit),
 * `src/lib/registration/activation.functions.ts` (activation link open +
 * OTP verify/resend), and `src/lib/auth/password-reset.functions.ts`
 * (password reset). There are no REST endpoints: server functions
 * natively carry the multipart `FormData` (including the ID image
 * `File`s), so no parallel REST surface was built. The pages call only
 * the exported functions below and must not change transport themselves.
 *
 * ACTIVATION (the only OTP flow): after an admin approves an
 * application, the student receives an activation LINK by email.
 * Opening it (`openActivationLink`) consumes the link, creates a
 * 60-minute activation SESSION, and issues the OTP. The OTP page uses
 * the SESSION token (kept in the browser's localStorage so it survives
 * refresh/tab-close) for verify/resend. The student cannot sign in
 * until the OTP activates the account — there is no session credential
 * in this flow. The link token and the session token are never user ids
 * and are never logged.
 *
 * Contract shapes (do not drift):
 * - register (multipart) -> { userId, verificationRequestId,
 *   status: "pending_review" } — always pending; no OTP, no token.
 *   A RE-registration (same email as a rejected application) must
 *   present the single-use token from `verifyReregistrationOtp` in
 *   the FormData as `reregistrationToken` (0021, H1); without a valid
 *   token it is refused with the generic 409 `DUPLICATE_REGISTRATION`.
 * - requestReregistrationOtp(email) -> always the generic message
 * - verifyReregistrationOtp(email, code) -> { token } (30-min,
 *   single-use), 400 OTP_INVALID_OR_EXPIRED, 403 OTP_ATTEMPTS_EXCEEDED,
 *   429 rate limits, 503 EMAIL_NOT_CONFIGURED / EMAIL_SEND_FAILED
 * - openActivationLink(token) -> { sessionToken, resumed, otpSent }
 * - verifyActivationOtp(sessionToken, code) -> 200 on success (account
 *   activated), 400 OTP_INVALID_OR_EXPIRED, 403 OTP_ATTEMPTS_EXCEEDED,
 *   404 ACTIVATION_SESSION_INVALID, 503 EMAIL_NOT_CONFIGURED (resend)
 * - resendActivationOtp(sessionToken) -> { alreadyVerified }
 * - requestReset(email) -> always generic 200
 * - verifyAndReset(email, code, newPassword) -> 200 on success,
 *   400 OTP_INVALID_OR_EXPIRED, 403 OTP_ATTEMPTS_EXCEEDED,
 *   503 EMAIL_NOT_CONFIGURED
 *
 * A call fails honestly (never claims success before the backend
 * confirms it) until the backend is configured and the migrations are
 * applied.
 */

import { getAcademicOptions as getAcademicOptionsFn, submitRegistration as submitRegistrationFn } from "@/lib/registration/registration.functions";
import type { AcademicOptions } from "@/lib/registration/academic-options.server";
import {
  openActivationLinkFn,
  resendActivationOtpFn,
  verifyActivationOtpFn,
} from "@/lib/registration/activation.functions";
import {
  requestReregistrationOtp as requestReregistrationOtpFn,
  verifyReregistrationOtp as verifyReregistrationOtpFn,
} from "@/lib/registration/reregistration.functions";
import {
  requestPasswordReset as requestPasswordResetFn,
  verifyAndResetPassword as verifyAndResetPasswordFn,
} from "@/lib/auth/password-reset.functions";

/**
 * localStorage key for the activation SESSION token (survives refresh /
 * tab-close — that is the resume mechanism). The link token is never
 * stored: it is consumed on first open and must not be re-used.
 */
export const ACTIVATION_SESSION_STORAGE_KEY = "uniconnect-activation-session";

export type RegisterResponse = {
  userId: string;
  verificationRequestId: string;
  /** Always `pending_review`: the application awaits manual admin review. */
  status: "pending_review";
};

export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(status: number, code: string | null, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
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

export type { AcademicOptions };

/**
 * Read the admin-configured academic structure for the registration
 * form's Department → Batch → Section dropdowns (Phase 2a, A5).
 * Empty lists mean nothing is configured yet — the form shows its
 * empty state and the applicant registers without a selection.
 */
export async function getAcademicOptions(): Promise<AcademicOptions> {
  try {
    return await getAcademicOptionsFn();
  } catch (err) {
    throw toApiError(err);
  }
}

/**
 * Submit the registration as one multipart FormData. `form` must carry:
 * fullName, studentId, phone, personalEmail, password, confirmPassword,
 * idFront (File), idBack (File). On success the application is
 * `pending_review` — the page sends the applicant to
 * `/registration-submitted`.
 *
 * RE-REGISTRATION (0021, H1): a rejected applicant re-submits with the
 * same email only after verifying it first — `form` must then also
 * carry `reregistrationToken` (the single-use token from
 * `verifyReregistrationOtp`). Without a valid token the submit is
 * refused with the generic 409 `DUPLICATE_REGISTRATION`.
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
  };
}

export type OpenActivationLinkResponse = {
  /** Plaintext SESSION token (once) — store it under ACTIVATION_SESSION_STORAGE_KEY. */
  sessionToken: string;
  /** True when the session was resumed (rotated) rather than freshly created. */
  resumed: boolean;
  /** True when a code was sent as part of THIS open. */
  otpSent: boolean;
};

/**
 * Open an activation LINK (the `?token=` from the approval email).
 * Consumes the link, creates (or resumes) the 60-minute session, and
 * issues the OTP on a fresh open. An unknown / expired / fully-used
 * link is 404 `ACTIVATION_LINK_INVALID` — the caller cannot tell which.
 *
 * A malformed link token is rejected by the server-function validator
 * before the handler runs (a thrown RPC error). That is an invalid
 * LINK, not a network failure: when the transport preserves the
 * validator's message it is surfaced here as the generic 404, so the
 * caller (the `/activate` page's faculty fall-through) treats it as
 * "not a student link" instead of giving up.
 */
export async function openActivationLink(
  token: string,
): Promise<OpenActivationLinkResponse> {
  let result: Awaited<ReturnType<typeof openActivationLinkFn>>;
  try {
    result = await openActivationLinkFn({ data: { token } });
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("INVALID_INPUT")) {
      throw new ApiError(
        404,
        "ACTIVATION_LINK_INVALID",
        "This activation link is invalid or has expired.",
      );
    }
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
  return {
    sessionToken: result.sessionToken,
    resumed: result.resumed,
    otpSent: result.otpSent,
  };
}

/**
 * Verify an activation code, by SESSION token. On success the account
 * is activated (email verified + profile `active` + request `active`).
 * A wrong/expired code is 400 `OTP_INVALID_OR_EXPIRED`; 5 wrong
 * attempts is 403 `OTP_ATTEMPTS_EXCEEDED`.
 */
export async function verifyActivationOtp(input: {
  sessionToken: string;
  code: string;
}): Promise<void> {
  let result: Awaited<ReturnType<typeof verifyActivationOtpFn>>;
  try {
    result = await verifyActivationOtpFn({ data: input });
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
}

export type ResendActivationOtpResponse = {
  /** True when the account is already active — no code was sent. */
  alreadyVerified: boolean;
};

/**
 * Request a (new) activation code, by SESSION token. Returns
 * `alreadyVerified: true` when the account is already active (no code
 * sent). 429 while inside the 60 s resend cooldown; 503
 * `EMAIL_NOT_CONFIGURED` / `EMAIL_SEND_FAILED` when delivery is
 * unavailable — never a fake "sent".
 */
export async function resendActivationOtp(
  sessionToken: string,
): Promise<ResendActivationOtpResponse> {
  let result: Awaited<ReturnType<typeof resendActivationOtpFn>>;
  try {
    result = await resendActivationOtpFn({ data: { sessionToken } });
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
  return { alreadyVerified: result.alreadyVerified };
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

/**
 * Stage 1 of OTP-gated re-registration (0021, H1): ask for a verification
 * code for a rejected application. Always resolves with the generic
 * message when email delivery is configured — the caller must show the
 * same message whether or not the email has a rejected application
 * (SEC-29). Returns the message so the page can display exactly what
 * the server said.
 */
export async function requestReregistrationOtp(email: string): Promise<string> {
  let result: Awaited<ReturnType<typeof requestReregistrationOtpFn>>;
  try {
    result = await requestReregistrationOtpFn({ data: { email } });
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
  return result.message;
}

export type VerifyReregistrationOtpResponse = {
  /** Plaintext single-use token (once) — hand it to the re-registration submit. */
  token: string;
};

/**
 * Stage 2 of OTP-gated re-registration (0021, H1): verify the code and
 * receive the single-use re-registration token (30 minutes). A
 * wrong/expired code is 400 `OTP_INVALID_OR_EXPIRED`; 5 wrong attempts
 * is 403 `OTP_ATTEMPTS_EXCEEDED`. The token itself is never stored by
 * the client beyond the in-progress re-registration.
 */
export async function verifyReregistrationOtp(input: {
  email: string;
  code: string;
}): Promise<VerifyReregistrationOtpResponse> {
  let result: Awaited<ReturnType<typeof verifyReregistrationOtpFn>>;
  try {
    result = await verifyReregistrationOtpFn({ data: input });
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
  return { token: result.token };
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
