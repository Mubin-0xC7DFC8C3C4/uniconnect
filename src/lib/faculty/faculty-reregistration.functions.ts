/**
 * Client-safe `createServerFn` wrappers for the OTP-gated faculty
 * re-registration flow (Phase 2F: A13).
 *
 * Same pattern as `../registration/reregistration.functions.ts`: no
 * server-only imports here — each handler dynamically imports
 * `./faculty-reregistration.server`. Domain failures are returned as
 * a discriminated union (status + code are part of the contract),
 * because a thrown server-function error loses its status on the
 * client. The thin client (`./reregistration-api`) maps
 * `{ ok: false, … }` to `ApiError`.
 *
 * FLOW: a rejected faculty member requests a code for their email
 * (`requestFacultyReregistrationOtp` — always the generic message,
 * SEC-29) and verifies it (`verifyFacultyReregistrationOtp` —
 * returns the single-use 30-minute token once). The SUBMIT
 * (`submitFacultyReregistration`) consumes that token and creates
 * the new PENDING application on the same user row (P-10 / 0029).
 */
import { createServerFn } from "@tanstack/react-start";
import {
  normalizeRequestResetInput,
  normalizeSubmitFacultyReregistrationInput,
  normalizeVerifyReregistrationInput,
} from "../registration/registration-inputs.ts";

export type FacultyReregistrationFailure = {
  ok: false;
  code: string;
  status: number;
  message: string;
};

function toFailure(err: unknown): FacultyReregistrationFailure {
  const record = (err ?? {}) as { code?: unknown; status?: unknown; message?: unknown };
  if (typeof record.code === "string" && typeof record.status === "number") {
    return {
      ok: false,
      code: record.code,
      status: record.status,
      message: typeof record.message === "string" ? record.message : record.code,
    };
  }
  throw err;
}

export type RequestFacultyReregistrationOtpFnResult =
  | { ok: true; message: string }
  | FacultyReregistrationFailure;

/**
 * Request a faculty re-registration verification code. Always the
 * generic message when email delivery is configured — whether or not
 * the email has a rejected faculty application (the server
 * implementation enforces anti-enumeration). 503
 * `EMAIL_NOT_CONFIGURED` when no email provider is set up: never
 * fake "sent".
 */
export const requestFacultyReregistrationOtp = createServerFn({ method: "POST" })
  .validator((data: unknown) => normalizeRequestResetInput(data))
  .handler(async ({ data }): Promise<RequestFacultyReregistrationOtpFnResult> => {
    // Same-site check first (scripted cross-site POSTs are rejected,
    // so a third-party page cannot trigger verification mail), then
    // pass the client IP through for the per-IP limit.
    const { assertSameSiteRequest } = await import("@/lib/auth/isolation.server");
    assertSameSiteRequest();
    const { getClientIp } = await import("../rate-limit.server.ts");
    const { requestFacultyReregistrationOtp: request } = await import(
      "./faculty-reregistration.server"
    );
    try {
      const result = await request(data.email, {
        ip: (await getClientIp()) ?? undefined,
      });
      return { ok: true, message: result.message };
    } catch (err) {
      return toFailure(err);
    }
  });

export type VerifyFacultyReregistrationOtpFnResult =
  | { ok: true; token: string }
  | FacultyReregistrationFailure;

/**
 * Verify a faculty re-registration code and receive the single-use
 * token (once). A wrong/expired code is 400
 * `OTP_INVALID_OR_EXPIRED`; 5 wrong attempts is 403
 * `OTP_ATTEMPTS_EXCEEDED`. The token is valid 30 minutes and is
 * consumed by the re-registration submit itself.
 */
export const verifyFacultyReregistrationOtp = createServerFn({ method: "POST" })
  .validator((data: unknown) => normalizeVerifyReregistrationInput(data))
  .handler(async ({ data }): Promise<VerifyFacultyReregistrationOtpFnResult> => {
    // Same-site check, then a per-IP rate limit BEFORE the scrypt
    // verification (same reason as the student flow: without it the
    // verify endpoint is an unbounded CPU burn gated only by the
    // per-code 5-attempt cap).
    const { assertSameSiteRequest } = await import("@/lib/auth/isolation.server");
    assertSameSiteRequest();
    const rateLimit = await import("../rate-limit.server.ts");
    try {
      const ip = (await rateLimit.getClientIp()) ?? "unknown";
      rateLimit.checkRateLimit(
        `otp-verify:ip:${ip}`,
        rateLimit.OTP_VERIFY_IP_LIMIT,
      );
    } catch (err) {
      if (err instanceof rateLimit.RateLimitError) return toFailure(err);
      throw err;
    }
    const { verifyFacultyReregistrationOtp: verify } = await import(
      "./faculty-reregistration.server"
    );
    try {
      const result = await verify(data.email, data.code);
      return { ok: true, token: result.token };
    } catch (err) {
      return toFailure(err);
    }
  });

export type SubmitFacultyReregistrationFnResult =
  | {
      ok: true;
      profileId: string;
      attemptNo: number;
      attemptsRemaining: number;
    }
  | FacultyReregistrationFailure;

/**
 * Submit a faculty re-registration (P-10 / 0029): consume the
 * single-use token from `verifyFacultyReregistrationOtp` and create
 * the new PENDING application on the same user row. 409
 * `DUPLICATE_REGISTRATION` for a non-eligible email or a bad token
 * (SEC-29 generic); 409 `RE_REGISTRATION_LIMIT_REACHED` when the
 * 3-attempt cap is reached (the caller then shows "contact the
 * admin" — the token stays usable after an admin grant).
 */
export const submitFacultyReregistration = createServerFn({ method: "POST" })
  .validator((data: unknown) => normalizeSubmitFacultyReregistrationInput(data))
  .handler(async ({ data }): Promise<SubmitFacultyReregistrationFnResult> => {
    const { assertSameSiteRequest } = await import("@/lib/auth/isolation.server");
    assertSameSiteRequest();
    const { submitFacultyReregistration: submit } = await import(
      "./faculty-reregistration.server"
    );
    try {
      const result = await submit(data);
      return {
        ok: true,
        profileId: result.profileId,
        attemptNo: result.attemptNo,
        attemptsRemaining: result.attemptsRemaining,
      };
    } catch (err) {
      return toFailure(err);
    }
  });
