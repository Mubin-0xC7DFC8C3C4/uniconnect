/**
 * Client-safe `createServerFn` wrappers for the faculty activation flow
 * (Phase 2 Stage B).
 *
 * Mirrors `src/lib/registration/activation.functions.ts` (student) with
 * the same contract shape: no server-only imports here — each handler
 * dynamically imports `./activation.server` /
 * `../registration/activation-otp.server`. Domain failures are returned
 * as a discriminated union (status + code are part of the contract),
 * because a thrown server-function error loses its status on the client.
 *
 * AUTH: the activation flow needs NO signed-in session — the faculty
 * member cannot sign in until the account is active. The credentials
 * are the tokens themselves: the LINK token opens the page (it is not
 * consumed — see `./activation-tokens.ts`), the SESSION token (returned
 * by the open, kept in the browser's localStorage) is the credential
 * for OTP verify/resend. Neither token is ever a user id, and no
 * handler trusts a client-supplied user id.
 *
 * GUARDS: every POST handler runs the same-site check
 * (`assertSameSiteRequest`) plus a per-IP rate limit before any scrypt
 * work. Verify uses the shared `OTP_VERIFY_IP_LIMIT` preset (20/IP/hr);
 * resend passes the client IP through so the OTP layer enforces its
 * cooldown / hourly-cap / per-IP limits.
 *
 * GENERIC ERRORS: an unknown / expired / tampered link or session
 * returns the same 404 `ACTIVATION_LINK_INVALID` /
 * `ACTIVATION_SESSION_INVALID` as an unknown application, so wrong vs
 * expired vs used is indistinguishable; no handler reveals whether a
 * token ever existed.
 */
import { createServerFn } from "@tanstack/react-start";

export type FacultyActivationFailure = {
  ok: false;
  code: string;
  status: number;
  message: string;
};

function toFailure(err: unknown): FacultyActivationFailure {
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

/**
 * A signed faculty token: `v1.<base64url payload>.<base64url HMAC>`
 * (see `./activation-tokens.ts`). Longer than the student's 43-char
 * token — validated by shape, not by the student length.
 */
function normalizeFacultyTokenField(data: unknown, field: string): string {
  const input = (data ?? {}) as Record<string, unknown>;
  const token = typeof input[field] === "string" ? input[field].trim() : "";
  if (token.length > 512 || !/^v1\.[A-Za-z0-9_-]{1,512}\.[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error(`INVALID_INPUT: ${field} is required.`);
  }
  return token;
}

/** Faculty activation LINK token from the email (`?token=`). */
export function normalizeFacultyActivationLinkInput(data: unknown): { token: string } {
  return { token: normalizeFacultyTokenField(data, "token") };
}

/** Faculty activation SESSION token (the OTP page's credential). */
export function normalizeFacultyActivationSessionInput(data: unknown): {
  sessionToken: string;
} {
  return { sessionToken: normalizeFacultyTokenField(data, "sessionToken") };
}

/** Session token + 6-digit OTP code. */
export function normalizeFacultyActivationVerifyInput(data: unknown): {
  sessionToken: string;
  code: string;
} {
  const { sessionToken } = normalizeFacultyActivationSessionInput(data);
  const input = (data ?? {}) as Record<string, unknown>;
  const code = typeof input.code === "string" ? input.code.trim() : "";
  if (!/^\d{6}$/.test(code)) {
    throw new Error("INVALID_INPUT: the activation code must be 6 digits.");
  }
  return { sessionToken, code };
}

/** Per-IP rate limit for the verify handler (OTP_VERIFY_IP_LIMIT, 20/hr). */
async function guardVerifyIp(): Promise<FacultyActivationFailure | null> {
  const rateLimit = await import("../rate-limit.server.ts");
  try {
    const ip = (await rateLimit.getClientIp()) ?? "unknown";
    rateLimit.checkRateLimit(`faculty-activation-verify:ip:${ip}`, rateLimit.OTP_VERIFY_IP_LIMIT);
    return null;
  } catch (err) {
    if (err instanceof rateLimit.RateLimitError) return toFailure(err);
    throw err;
  }
}

export type OpenFacultyActivationLinkFnResult =
  | {
      ok: true;
      /** Plaintext SESSION token (once) — the page stores it in localStorage. */
      sessionToken: string;
      /** Stateless faculty links are never consumed, so a re-open is never a resume — always false. */
      resumed: false;
      /** True when a code was sent as part of THIS open. */
      otpSent: boolean;
    }
  | FacultyActivationFailure;

export type VerifyFacultyActivationOtpFnResult = { ok: true } | FacultyActivationFailure;
export type ResendFacultyActivationOtpFnResult =
  | { ok: true; alreadyVerified: boolean }
  | FacultyActivationFailure;

/**
 * Open a faculty activation LINK (the `?token=` from the approval
 * email). Verifies the link, creates the 60-minute session, and issues
 * the OTP (best-effort: a send failure is logged and reported as
 * `otpSent: false`, but the session is still returned — the faculty
 * member can use Resend on the OTP page).
 */
export const openFacultyActivationLinkFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => normalizeFacultyActivationLinkInput(data))
  .handler(async ({ data }): Promise<OpenFacultyActivationLinkFnResult> => {
    const { assertSameSiteRequest } = await import("../auth/isolation.server");
    assertSameSiteRequest();
    const rateLimit = await import("../rate-limit.server.ts");
    try {
      const ip = (await rateLimit.getClientIp()) ?? "unknown";
      rateLimit.checkRateLimit(
        `faculty-activation-open:ip:${ip}`,
        rateLimit.STATUS_TOKEN_IP_LIMIT,
      );
    } catch (err) {
      if (err instanceof rateLimit.RateLimitError) return toFailure(err);
      throw err;
    }
    const { openFacultyActivationLink } = await import("./activation.server");
    const { issueActivationOtp } = await import("../registration/activation-otp.server");
    try {
      const opened = await openFacultyActivationLink(data.token);
      let otpSent = false;
      // Fresh open: issue the OTP. Best-effort — a send failure must
      // not strand the faculty member (the session is live and Resend works).
      try {
        if (opened.email) {
          const { getClientIp } = await import("../rate-limit.server.ts");
          await issueActivationOtp(
            { userId: opened.userId, email: opened.email },
            { ip: (await getClientIp()) ?? undefined },
          );
          otpSent = true;
        }
      } catch (err) {
        console.error(
          "[faculty-activation] OTP could not be issued on link open for profile",
          opened.profileId,
          err instanceof Error ? err.message : String(err),
        );
      }
      return {
        ok: true,
        sessionToken: opened.sessionToken,
        resumed: opened.resumed,
        otpSent,
      };
    } catch (err) {
      return toFailure(err);
    }
  });

/**
 * Verify a faculty activation code (by SESSION token). On success the
 * account is activated (email verified) and the faculty member can
 * sign in.
 */
export const verifyFacultyActivationOtpFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => normalizeFacultyActivationVerifyInput(data))
  .handler(async ({ data }): Promise<VerifyFacultyActivationOtpFnResult> => {
    const { assertSameSiteRequest } = await import("../auth/isolation.server");
    assertSameSiteRequest();
    const limited = await guardVerifyIp();
    if (limited) return limited;
    const { verifyFacultyActivationOtp } = await import("./activation.server");
    try {
      await verifyFacultyActivationOtp({ sessionToken: data.sessionToken, code: data.code });
      return { ok: true };
    } catch (err) {
      return toFailure(err);
    }
  });

/**
 * Resend a faculty activation code (by SESSION token). The client IP
 * is passed through so the OTP layer enforces its cooldown /
 * hourly-cap / per-IP limits; an already-active account returns
 * `alreadyVerified: true` without sending anything.
 */
export const resendFacultyActivationOtpFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => normalizeFacultyActivationSessionInput(data))
  .handler(async ({ data }): Promise<ResendFacultyActivationOtpFnResult> => {
    const { assertSameSiteRequest } = await import("../auth/isolation.server");
    assertSameSiteRequest();
    const { getClientIp } = await import("../rate-limit.server.ts");
    const { resendFacultyActivationOtp } = await import("./activation.server");
    try {
      const result = await resendFacultyActivationOtp(data.sessionToken, {
        ip: (await getClientIp()) ?? undefined,
      });
      return { ok: true, alreadyVerified: result.alreadyVerified };
    } catch (err) {
      return toFailure(err);
    }
  });
