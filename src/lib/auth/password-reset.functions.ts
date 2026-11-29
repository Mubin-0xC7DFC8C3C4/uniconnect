/**
 * Client-safe `createServerFn` wrappers for the password-reset OTP flow.
 *
 * Same pattern as `./registration.functions.ts` and
 * `../admin/review.functions.ts`: no server-only imports here — each
 * handler dynamically imports `../auth/password-reset.server`. Domain
 * failures are returned as a discriminated union (status + code are part
 * of the contract: 400 `OTP_INVALID_OR_EXPIRED`, 403
 * `OTP_ATTEMPTS_EXCEEDED`, 503 `EMAIL_NOT_CONFIGURED` /
 * `EMAIL_SEND_FAILED`, 429 rate limits),
 * because a thrown server-function error loses its status on the client.
 * `EMAIL_SEND_FAILED` (503 — the provider accepted the row but the send
 * itself failed) is mapped by the generic `toFailure` below: any
 * `PasswordResetError` (code + status) becomes the failure union, so it
 * surfaces as 503, never a raw 500 (Wave 1 fix 8).
 * The thin client (`@/lib/registration-api`) maps `{ ok: false, … }` to
 * `ApiError`; the forgot-password page keeps its anti-enumeration copy.
 */
import { createServerFn } from "@tanstack/react-start";
import {
  normalizeRequestResetInput,
  normalizeVerifyResetInput,
} from "../registration/registration-inputs";

export type PasswordResetFailure = {
  ok: false;
  code: string;
  status: number;
  message: string;
};

function toFailure(err: unknown): PasswordResetFailure {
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

export type RequestResetFnResult =
  | { ok: true; message: string }
  | PasswordResetFailure;

/**
 * Request a password-reset code. Always the generic message when email
 * delivery is configured — whether or not the account exists (the server
 * implementation enforces anti-enumeration). 503 `EMAIL_NOT_CONFIGURED`
 * when no email provider is set up: never fake "sent".
 */
export const requestPasswordReset = createServerFn({ method: "POST" })
  .validator((data: unknown) => normalizeRequestResetInput(data))
  .handler(async ({ data }): Promise<RequestResetFnResult> => {
    // Stream C — same-site check first (scripted cross-site POSTs are
    // rejected, so a third-party page cannot trigger reset mail), then pass
    // the client IP through: the per-IP limit inside `requestReset` was
    // dead code until now, because no caller ever supplied `ip`.
    const { assertSameSiteRequest } = await import("./isolation.server");
    assertSameSiteRequest();
    const { getClientIp } = await import("../rate-limit.server.ts");
    const { requestReset } = await import("./password-reset.server");
    try {
      const result = await requestReset(data.email, {
        ip: (await getClientIp()) ?? undefined,
      });
      return { ok: true, message: result.message };
    } catch (err) {
      return toFailure(err);
    }
  });

export type VerifyResetFnResult = { ok: true } | PasswordResetFailure;

/**
 * Verify a reset code and set the new password. Never auto-signs-in and
 * revokes all sessions on success (server implementation). A wrong/expired
 * code and an exhausted code are distinct statuses (400 vs 403) for the
 * page's copy; wrong vs expired stay indistinguishable by design.
 */
export const verifyAndResetPassword = createServerFn({ method: "POST" })
  .validator((data: unknown) => normalizeVerifyResetInput(data))
  .handler(async ({ data }): Promise<VerifyResetFnResult> => {
    // Stream C — same-site check, then a per-IP rate limit BEFORE the
    // scrypt verification: without it, the verify endpoint was an
    // unbounded CPU burn (one scrypt per attempt) gated only by the
    // per-code 5-attempt cap. The per-code cap still applies inside
    // `verifyAndReset`.
    const { assertSameSiteRequest } = await import("./isolation.server");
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
    const { verifyAndReset } = await import("./password-reset.server");
    try {
      await verifyAndReset(data.email, data.code, data.newPassword);
      return { ok: true };
    } catch (err) {
      return toFailure(err);
    }
  });
