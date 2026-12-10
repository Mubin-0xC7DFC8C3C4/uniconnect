/**
 * Frontend client for the faculty re-registration contract
 * (Phase 2F: A13).
 *
 * Every call below is a TanStack Start `createServerFn` RPC —
 * `./faculty-reregistration.functions.ts`. The Faculty tab on
 * /register calls only the exported functions below.
 *
 * Contract shapes (do not drift):
 * - requestFacultyReregistrationOtp(email) -> always the generic
 *   message, 429 rate limits, 503 EMAIL_NOT_CONFIGURED /
 *   EMAIL_SEND_FAILED
 * - verifyFacultyReregistrationOtp(email, code) -> { token }
 *   (30-min, single-use), 400 OTP_INVALID_OR_EXPIRED, 403
 *   OTP_ATTEMPTS_EXCEEDED
 *
 * STOP (Phase 2F, 2026-12-08): the SUBMIT that would consume the
 * token is blocked by a schema gap — `fac_faculty_profiles.user_id`
 * is UNIQUE (migration 0015), so a new PENDING row on the same user
 * row is impossible without a migration (see
 * `./faculty-reregistration.server.ts` header). No submit client
 * exists in this stage.
 */
import { ApiError } from "@/lib/registration-api";
import {
  requestFacultyReregistrationOtp as requestFacultyReregistrationOtpFn,
  verifyFacultyReregistrationOtp as verifyFacultyReregistrationOtpFn,
} from "@/lib/faculty/faculty-reregistration.functions";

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
 * Stage 1 of OTP-gated faculty re-registration (A13): ask for a
 * verification code for a rejected faculty application. Always
 * resolves with the generic message when email delivery is
 * configured — the caller must show the same message whether or not
 * the email has a rejected application (SEC-29).
 */
export async function requestFacultyReregistrationOtp(email: string): Promise<string> {
  let result: Awaited<ReturnType<typeof requestFacultyReregistrationOtpFn>>;
  try {
    result = await requestFacultyReregistrationOtpFn({ data: { email } });
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
  return result.message;
}

export type VerifyFacultyReregistrationOtpResponse = {
  /** Plaintext single-use token (once) — hand it to the re-registration submit. */
  token: string;
};

/**
 * Stage 2 of OTP-gated faculty re-registration (A13): verify the
 * code and receive the single-use re-registration token (30
 * minutes). A wrong/expired code is 400 `OTP_INVALID_OR_EXPIRED`;
 * 5 wrong attempts is 403 `OTP_ATTEMPTS_EXCEEDED`. The token itself
 * is never stored by the client beyond the in-progress
 * re-registration.
 */
export async function verifyFacultyReregistrationOtp(input: {
  email: string;
  code: string;
}): Promise<VerifyFacultyReregistrationOtpResponse> {
  let result: Awaited<ReturnType<typeof verifyFacultyReregistrationOtpFn>>;
  try {
    result = await verifyFacultyReregistrationOtpFn({ data: input });
  } catch (err) {
    throw toApiError(err);
  }
  if (!result.ok) {
    throw new ApiError(result.status, result.code, result.message);
  }
  return { token: result.token };
}
