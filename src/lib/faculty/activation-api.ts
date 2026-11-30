/**
 * Frontend client for the faculty activation contract (Phase 2 Stage B).
 *
 * Mirrors `@/lib/registration-api` (student activation) for the faculty
 * flow: every call is a TanStack Start `createServerFn` RPC from
 * `./activation.functions`. The `/activate` page calls these when the
 * link turns out to be a faculty link (the student open returns 404
 * `ACTIVATION_LINK_INVALID` first).
 *
 * Contract shapes (do not drift):
 * - openFacultyActivationLink(token) -> { sessionToken, resumed, otpSent }
 * - verifyFacultyActivationOtp(sessionToken, code) -> 200 on success
 *   (email verified), 400 OTP_INVALID_OR_EXPIRED, 403
 *   OTP_ATTEMPTS_EXCEEDED, 404 ACTIVATION_SESSION_INVALID, 503
 *   FACULTY_ACTIVATION_UNAVAILABLE
 * - resendFacultyActivationOtp(sessionToken) -> { alreadyVerified }
 */
import {
  openFacultyActivationLinkFn,
  resendFacultyActivationOtpFn,
  verifyFacultyActivationOtpFn,
} from "./activation.functions";
import { ApiError } from "@/lib/registration-api";

/**
 * localStorage key for the activation kind (`student` | `faculty`) —
 * stored next to the session token so a refresh resumes with the right
 * verify/resend endpoints. Absent means `student` (backwards
 * compatible with sessions stored before faculty activation existed).
 */
export const ACTIVATION_KIND_STORAGE_KEY = "uniconnect-activation-kind";

export type FacultyOpenActivationLinkResponse = {
  /** Plaintext SESSION token (once) — store it under ACTIVATION_SESSION_STORAGE_KEY. */
  sessionToken: string;
  /** Stateless faculty links are never consumed, so always false. */
  resumed: boolean;
  /** True when a code was sent as part of THIS open. */
  otpSent: boolean;
};

/**
 * Open a faculty activation LINK (the `?token=` from the approval
 * email). Verifies the link, creates the 60-minute session, and issues
 * the OTP. An unknown / expired / tampered link is 404
 * `ACTIVATION_LINK_INVALID` — the caller cannot tell which.
 */
export async function openFacultyActivationLink(
  token: string,
): Promise<FacultyOpenActivationLinkResponse> {
  let result: Awaited<ReturnType<typeof openFacultyActivationLinkFn>>;
  try {
    result = await openFacultyActivationLinkFn({ data: { token } });
  } catch (err) {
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
 * Verify a faculty activation code, by SESSION token. On success the
 * account is activated (email verified) and the faculty member can
 * sign in. A wrong/expired code is 400 `OTP_INVALID_OR_EXPIRED`; 5
 * wrong attempts is 403 `OTP_ATTEMPTS_EXCEEDED`.
 */
export async function verifyFacultyActivationOtp(input: {
  sessionToken: string;
  code: string;
}): Promise<void> {
  let result: Awaited<ReturnType<typeof verifyFacultyActivationOtpFn>>;
  try {
    result = await verifyFacultyActivationOtpFn({ data: input });
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
}

export type ResendFacultyActivationOtpResponse = {
  /** True when the account is already active — no code was sent. */
  alreadyVerified: boolean;
};

/**
 * Request a (new) faculty activation code, by SESSION token. Returns
 * `alreadyVerified: true` when the account is already active (no code
 * sent). 429 while inside the 60 s resend cooldown; 503
 * `FACULTY_ACTIVATION_UNAVAILABLE` when activation is unconfigured —
 * never a fake "sent".
 */
export async function resendFacultyActivationOtp(
  sessionToken: string,
): Promise<ResendFacultyActivationOtpResponse> {
  let result: Awaited<ReturnType<typeof resendFacultyActivationOtpFn>>;
  try {
    result = await resendFacultyActivationOtpFn({ data: { sessionToken } });
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
  return { alreadyVerified: result.alreadyVerified };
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
