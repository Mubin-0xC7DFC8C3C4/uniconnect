/**
 * Client-safe `createServerFn` wrappers for the registration email-OTP
 * flow (G1).
 *
 * Same pattern as `./document-recovery.functions.ts` and
 * `../auth/password-reset.functions.ts`: no server-only imports here —
 * each handler dynamically imports `./signup-otp.server`. Domain failures
 * are returned as a discriminated union (status + code are part of the
 * contract: 400 `OTP_INVALID_OR_EXPIRED`, 403 `OTP_ATTEMPTS_EXCEEDED`,
 * 503 `EMAIL_NOT_CONFIGURED` / `EMAIL_SEND_FAILED`, 429 rate limits),
 * because a thrown server-function error loses its status on the client.
 * The thin client (`@/lib/registration-api`) maps `{ ok: false, … }` to
 * `ApiError`.
 *
 * AUTH SPLIT (mirrors the status lookup / recovery): every operation
 * exists twice — a `*ByToken` variant for pending applicants (status
 * token, no session) and a `*BySession` variant for signed-in applicants
 * (session user id, never client input). The token path resolves the user
 * via the token's verification request (`resolveUserByStatusToken`) —
 * exactly like the recovery ByToken handlers — and never trusts a
 * client-supplied user id. An unknown/expired/consumed token returns the
 * same 404 `VERIFICATION_NOT_FOUND` as an unknown application.
 *
 * GUARDS: every POST handler runs the same-site check
 * (`assertSameSiteRequest`) plus a per-IP rate limit before any scrypt
 * work. The token handlers call the check explicitly; the session
 * handlers rely on `authMiddleware`, which already ran it before the
 * handler (same split as `document-recovery.functions.ts`). Verify
 * handlers use the shared `OTP_VERIFY_IP_LIMIT` preset (20/IP/hr) at
 * this layer — the verify implementation itself has no IP limit, exactly
 * like `verifyAndReset`. Resend handlers pass the client IP through to
 * `resendSignupOtp` / `issueSignupOtp`, which enforce the same 20/IP/hr
 * preset plus the 60 s/email cooldown and the DB-backed 5/email/hr cap
 * (same numbers, same mechanism as password-reset's `checkRateLimits`).
 *
 * GENERIC ERRORS: verify returns the same 400 for a wrong code and an
 * expired/missing code, so wrong vs expired is indistinguishable; no
 * handler reveals whether an email exists.
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import { normalizeStatusTokenInput } from "./registration-inputs";

export type SignupOtpFailure = {
  ok: false;
  code: string;
  status: number;
  message: string;
};

function toFailure(err: unknown): SignupOtpFailure {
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
  throw err;
}

/** A structurally parsed 6-digit signup code. */
export function normalizeSignupOtpCodeInput(data: unknown): { code: string } {
  const input = (data ?? {}) as Record<string, unknown>;
  const code = typeof input.code === "string" ? input.code.trim() : "";
  if (!/^\d{6}$/.test(code)) {
    throw new Error("INVALID_INPUT: the verification code must be 6 digits.");
  }
  return { code };
}

/** Status token + 6-digit code (signed-out verification path). */
export function normalizeSignupOtpByTokenInput(data: unknown): {
  token: string;
  code: string;
} {
  const { token } = normalizeStatusTokenInput(data);
  const { code } = normalizeSignupOtpCodeInput(data);
  return { token, code };
}

/** Per-IP rate limit for the verify handlers (OTP_VERIFY_IP_LIMIT, 20/hr). */
async function guardVerifyIp(): Promise<SignupOtpFailure | null> {
  const rateLimit = await import("../rate-limit.server.ts");
  try {
    const ip = (await rateLimit.getClientIp()) ?? "unknown";
    rateLimit.checkRateLimit(`signup-otp-verify:ip:${ip}`, rateLimit.OTP_VERIFY_IP_LIMIT);
    return null;
  } catch (err) {
    if (err instanceof rateLimit.RateLimitError) return toFailure(err);
    throw err;
  }
}

export type VerifySignupOtpFnResult = { ok: true } | SignupOtpFailure;
export type ResendSignupOtpFnResult =
  | { ok: true; alreadyVerified: boolean }
  | SignupOtpFailure;

/**
 * Verify a signup code for a pending applicant, by status token (no
 * session required). On success the email is marked verified.
 */
export const verifySignupOtpByToken = createServerFn({ method: "POST" })
  .validator((data: unknown) => normalizeSignupOtpByTokenInput(data))
  .handler(async ({ data }): Promise<VerifySignupOtpFnResult> => {
    const { assertSameSiteRequest } = await import("../auth/isolation.server");
    assertSameSiteRequest();
    const limited = await guardVerifyIp();
    if (limited) return limited;
    const { resolveUserByStatusToken, verifySignupOtp } = await import(
      "./signup-otp.server"
    );
    try {
      const user = await resolveUserByStatusToken(data.token);
      await verifySignupOtp({ userId: user.userId, code: data.code });
      return { ok: true };
    } catch (err) {
      return toFailure(err);
    }
  });

/** Verify a signup code for a signed-in applicant (session user id). */
export const verifySignupOtpBySession = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => normalizeSignupOtpCodeInput(data))
  .handler(async ({ context, data }): Promise<VerifySignupOtpFnResult> => {
    // No same-site check here — `authMiddleware` already ran it. Per-IP
    // limit before the scrypt verification (same preset as the token path).
    const limited = await guardVerifyIp();
    if (limited) return limited;
    const { verifySignupOtp } = await import("./signup-otp.server");
    try {
      await verifySignupOtp({ userId: context.userId, code: data.code });
      return { ok: true };
    } catch (err) {
      return toFailure(err);
    }
  });

/**
 * Resend a signup code to a pending applicant, by status token. The
 * client IP is passed through so the server layer enforces its
 * cooldown / hourly-cap / per-IP limits; an already-verified email
 * returns `alreadyVerified: true` without sending anything.
 */
export const resendSignupOtpByToken = createServerFn({ method: "POST" })
  .validator((data: unknown) => normalizeStatusTokenInput(data))
  .handler(async ({ data }): Promise<ResendSignupOtpFnResult> => {
    const { assertSameSiteRequest } = await import("../auth/isolation.server");
    assertSameSiteRequest();
    const { getClientIp } = await import("../rate-limit.server.ts");
    const { resolveUserByStatusToken, resendSignupOtp } = await import(
      "./signup-otp.server"
    );
    try {
      const user = await resolveUserByStatusToken(data.token);
      const result = await resendSignupOtp(user.userId, {
        ip: (await getClientIp()) ?? undefined,
      });
      return { ok: true, alreadyVerified: result.alreadyVerified };
    } catch (err) {
      return toFailure(err);
    }
  });

/** Resend a signup code to a signed-in applicant (session user id). */
export const resendSignupOtpBySession = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<ResendSignupOtpFnResult> => {
    // No same-site check here — `authMiddleware` already ran it.
    const { getClientIp } = await import("../rate-limit.server.ts");
    const { resendSignupOtp } = await import("./signup-otp.server");
    try {
      const result = await resendSignupOtp(context.userId, {
        ip: (await getClientIp()) ?? undefined,
      });
      return { ok: true, alreadyVerified: result.alreadyVerified };
    } catch (err) {
      return toFailure(err);
    }
  });
