/**
 * Client-safe `createServerFn` wrappers for the OTP-gated re-registration
 * flow (0021, owner decision H1).
 *
 * Same pattern as `./registration.functions.ts` and
 * `../auth/password-reset.functions.ts`: no server-only imports here —
 * each handler dynamically imports `./reregistration-otp.server`. Domain
 * failures are returned as a discriminated union (status + code are part
 * of the contract), because a thrown server-function error loses its
 * status on the client. The thin client (`@/lib/registration-api`) maps
 * `{ ok: false, … }` to `ApiError`.
 *
 * FLOW: a rejected applicant requests a code for their email
 * (`requestReregistrationOtp` — always the generic message, SEC-29),
 * verifies it (`verifyReregistrationOtp` — returns the single-use
 * 30-minute token once), and submits the full re-registration form
 * with that token (`submitRegistration` carries `reregistrationToken`
 * through the FormData; `registerStudent` consumes it atomically in
 * the re-registration transaction). Without a valid token the submit
 * is refused with the generic 409 `DUPLICATE_REGISTRATION`.
 */
import { createServerFn } from "@tanstack/react-start";
import {
  normalizeRequestResetInput,
  normalizeVerifyReregistrationInput,
} from "./registration-inputs";

export type ReregistrationOtpFailure = {
  ok: false;
  code: string;
  status: number;
  message: string;
};

function toFailure(err: unknown): ReregistrationOtpFailure {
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

export type RequestReregistrationOtpFnResult =
  | { ok: true; message: string }
  | ReregistrationOtpFailure;

/**
 * Request a re-registration verification code. Always the generic
 * message when email delivery is configured — whether or not the email
 * has a rejected application (the server implementation enforces
 * anti-enumeration). 503 `EMAIL_NOT_CONFIGURED` when no email provider
 * is set up: never fake "sent".
 */
export const requestReregistrationOtp = createServerFn({ method: "POST" })
  .validator((data: unknown) => normalizeRequestResetInput(data))
  .handler(async ({ data }): Promise<RequestReregistrationOtpFnResult> => {
    // Stream C — same-site check first (scripted cross-site POSTs are
    // rejected, so a third-party page cannot trigger verification mail),
    // then pass the client IP through for the per-IP limit.
    const { assertSameSiteRequest } = await import("@/lib/auth/isolation.server");
    assertSameSiteRequest();
    const { getClientIp } = await import("../rate-limit.server.ts");
    const { requestReregistrationOtp: request } = await import(
      "./reregistration-otp.server"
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

export type VerifyReregistrationOtpFnResult =
  | { ok: true; token: string }
  | ReregistrationOtpFailure;

/**
 * Verify a re-registration code and receive the single-use token (once).
 * A wrong/expired code is 400 `OTP_INVALID_OR_EXPIRED`; 5 wrong
 * attempts is 403 `OTP_ATTEMPTS_EXCEEDED`. The token is valid 30
 * minutes and is consumed by the re-registration submit itself.
 */
export const verifyReregistrationOtp = createServerFn({ method: "POST" })
  .validator((data: unknown) => normalizeVerifyReregistrationInput(data))
  .handler(async ({ data }): Promise<VerifyReregistrationOtpFnResult> => {
    // Stream C — same-site check, then a per-IP rate limit BEFORE the
    // scrypt verification: without it, the verify endpoint was an
    // unbounded CPU burn (one scrypt per attempt) gated only by the
    // per-code 5-attempt cap. The per-code cap still applies inside
    // `verifyReregistrationOtp`.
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
    const { verifyReregistrationOtp: verify } = await import(
      "./reregistration-otp.server"
    );
    try {
      const result = await verify(data.email, data.code);
      return { ok: true, token: result.token };
    } catch (err) {
      return toFailure(err);
    }
  });
