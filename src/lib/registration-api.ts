/**
 * Frontend client for the registration / password-reset contract
 * (registration-workflow redesign, owner brief 2026-11-29; student
 * activation removed by owner correction 2026-11-30).
 *
 * Every call below is a TanStack Start `createServerFn` RPC —
 * `src/lib/registration/registration.functions.ts` (registration submit)
 * and `src/lib/auth/password-reset.functions.ts` (password reset).
 * There are no REST endpoints: server functions natively carry the
 * multipart `FormData` (including the ID image `File`s), so no parallel
 * REST surface was built. The pages call only the exported functions
 * below and must not change transport themselves.
 *
 * STUDENT LOGIN (owner correction 2026-11-30): after an admin approves
 * an application the account is immediately login-eligible — the
 * student signs in directly with the email and password from
 * registration. There is NO student activation link, OTP, or second
 * step. The activation SESSION storage key below is kept because the
 * FACULTY activation page (`/activate`, faculty-only) still uses it.
 *
 * Contract shapes (do not drift):
 * - register (multipart) -> { userId, verificationRequestId,
 *   status: "pending_review" } — always pending; no OTP, no token.
 * - requestReset(email) -> always generic 200
 * - verifyAndReset(email, code, newPassword) -> 200 on success,
 *   400 OTP_INVALID_OR_EXPIRED, 403 OTP_ATTEMPTS_EXCEEDED,
 *   503 EMAIL_NOT_CONFIGURED
 *
 * A call fails honestly (never claims success before the backend
 * confirms it) until the backend is configured and the migrations are
 * applied.
 */

import { submitRegistration as submitRegistrationFn } from "@/lib/registration/registration.functions";
import {
  requestPasswordReset as requestPasswordResetFn,
  verifyAndResetPassword as verifyAndResetPasswordFn,
} from "@/lib/auth/password-reset.functions";

/**
 * localStorage key for the activation SESSION token (survives refresh /
 * tab-close — that is the resume mechanism). Kept for the FACULTY
 * activation page (`/activate`, faculty-only); the student flow no
 * longer has an activation session. The link token is never stored: it
 * is consumed on first open and must not be re-used.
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

/**
 * Submit the registration as one multipart FormData. `form` must carry:
 * fullName, studentId, phone, personalEmail, password, confirmPassword,
 * idFront (File), idBack (File). On success the application is
 * `pending_review` — the page sends the applicant to
 * `/registration-submitted`.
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
