/**
 * Client-safe `createServerFn` wrappers for the activation flow
 * (registration-workflow redesign, owner brief 2026-11-29).
 *
 * RESTORED 2026-11-30 (owner brief): this file was restored whole,
 * superseding the 2026-11-30 12:11 owner correction that deleted the
 * student activation wrappers.
 *
 * Same pattern as the (deleted) `./signup-otp.functions.ts`: no
 * server-only imports here — each handler dynamically imports
 * `./activation.server` / `./activation-otp.server`. Domain failures are
 * returned as a discriminated union (status + code are part of the
 * contract), because a thrown server-function error loses its status on
 * the client. The thin client (`@/lib/registration-api`) maps
 * `{ ok: false, … }` to `ApiError`.
 *
 * AUTH: the activation flow needs NO signed-in session — the student
 * cannot sign in until the account is active. The credentials are the
 * tokens themselves: the LINK token opens the page (once), the SESSION
 * token (returned by the open, kept in the browser's localStorage) is
 * the credential for OTP verify/resend. Neither token is ever a user id,
 * and no handler trusts a client-supplied user id.
 *
 * GUARDS: every POST handler runs the same-site check
 * (`assertSameSiteRequest`) plus a per-IP rate limit before any scrypt
 * work. Verify uses the shared `OTP_VERIFY_IP_LIMIT` preset (20/IP/hr);
 * resend passes the client IP through so the OTP layer enforces its
 * cooldown / hourly-cap / per-IP limits.
 *
 * GENERIC ERRORS: an unknown / expired / fully-used link or session
 * returns the same 404 `ACTIVATION_LINK_INVALID` /
 * `ACTIVATION_SESSION_INVALID` as an unknown application, so wrong vs
 * expired vs used is indistinguishable; no handler reveals whether a
 * token ever existed.
 */
import { createServerFn } from "@tanstack/react-start";

export type ActivationFailure = {
  ok: false;
  code: string;
  status: number;
  message: string;
};

function toFailure(err: unknown): ActivationFailure {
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

/** A 43-char base64url token (activation SESSION token). */
function normalizeTokenField(data: unknown, field: string): string {
  const input = (data ?? {}) as Record<string, unknown>;
  const token = typeof input[field] === "string" ? input[field].trim() : "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error(`INVALID_INPUT: ${field} is required.`);
  }
  return token;
}

/**
 * Which activation flow a link token belongs to, by SHAPE alone.
 *
 * A signed faculty token starts with the `v1.` version marker
 * (`v1.<base64url payload>.<base64url HMAC>`); a student link token
 * is 43 dot-free base64url chars and can never carry that prefix.
 * Anything else routes student-first — the server 404s unknown
 * tokens either way, so a garbage token still ends at the generic
 * invalid-link page.
 */
export function activationLinkKind(token: string): "student" | "faculty" {
  return token.startsWith("v1.") ? "faculty" : "student";
}

/** A signed faculty link token: `v1.<payload>.<43-char HMAC>`. */
const FACULTY_LINK_TOKEN_RE = /^v1\.[A-Za-z0-9_-]{1,512}\.[A-Za-z0-9_-]{43}$/;

/**
 * Activation LINK token from the email (`?token=`). Accepts BOTH token
 * shapes the system mints — the 43-char student token AND the signed
 * `v1.…` faculty token — and lets the server 404 unknown ones.
 *
 * (Before this fix the link validator required exactly 43 chars, so
 * EVERY faculty link threw INVALID_INPUT here, the client mapped it
 * to NETWORK_ERROR, and the `/activate` page never attempted the
 * faculty open. The session-token validator above stays 43-char:
 * student sessions are always 43-char, and faculty sessions go
 * through the faculty wrappers' own validator.)
 */
export function normalizeActivationLinkInput(data: unknown): { token: string } {
  const input = (data ?? {}) as Record<string, unknown>;
  const token = typeof input.token === "string" ? input.token.trim() : "";
  if (/^[A-Za-z0-9_-]{43}$/.test(token) || FACULTY_LINK_TOKEN_RE.test(token)) {
    return { token };
  }
  throw new Error("INVALID_INPUT: token is required.");
}

/** Activation SESSION token (the OTP page's credential). */
export function normalizeActivationSessionInput(data: unknown): {
  sessionToken: string;
} {
  return { sessionToken: normalizeTokenField(data, "sessionToken") };
}

/** Session token + 6-digit OTP code. */
export function normalizeActivationVerifyInput(data: unknown): {
  sessionToken: string;
  code: string;
} {
  const { sessionToken } = normalizeActivationSessionInput(data);
  const input = (data ?? {}) as Record<string, unknown>;
  const code = typeof input.code === "string" ? input.code.trim() : "";
  if (!/^\d{6}$/.test(code)) {
    throw new Error("INVALID_INPUT: the activation code must be 6 digits.");
  }
  return { sessionToken, code };
}

/** Per-IP rate limit for the verify handler (OTP_VERIFY_IP_LIMIT, 20/hr). */
async function guardVerifyIp(): Promise<ActivationFailure | null> {
  const rateLimit = await import("../rate-limit.server.ts");
  try {
    const ip = (await rateLimit.getClientIp()) ?? "unknown";
    rateLimit.checkRateLimit(`activation-verify:ip:${ip}`, rateLimit.OTP_VERIFY_IP_LIMIT);
    return null;
  } catch (err) {
    if (err instanceof rateLimit.RateLimitError) return toFailure(err);
    throw err;
  }
}

export type OpenActivationLinkFnResult =
  | {
      ok: true;
      /** Plaintext SESSION token (once) — the page stores it in localStorage. */
      sessionToken: string;
      /** True when the session was resumed (rotated) rather than freshly created. */
      resumed: boolean;
      /** True when a code was sent as part of THIS open. False on resume (no new code) or when the send failed. */
      otpSent: boolean;
    }
  | ActivationFailure;

export type VerifyActivationOtpFnResult = { ok: true } | ActivationFailure;
export type ResendActivationOtpFnResult =
  | { ok: true; alreadyVerified: boolean }
  | ActivationFailure;

/**
 * Open an activation LINK (the `?token=` from the approval email).
 * Consumes the link, creates (or resumes) the 60-minute session, and
 * transitions the request to `pending_email_verification`. On a FRESH
 * open the OTP is issued (best-effort: a send failure is logged and
 * reported as `otpSent: false`, but the session is still returned — the
 * student can use Resend on the OTP page). On a RESUMED open no new
 * code is sent (the code from the first open is still the live one).
 */
export const openActivationLinkFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => normalizeActivationLinkInput(data))
  .handler(async ({ data }): Promise<OpenActivationLinkFnResult> => {
    const { assertSameSiteRequest } = await import("../auth/isolation.server");
    assertSameSiteRequest();
    const rateLimit = await import("../rate-limit.server.ts");
    try {
      const ip = (await rateLimit.getClientIp()) ?? "unknown";
      rateLimit.checkRateLimit(
        `activation-open:ip:${ip}`,
        rateLimit.STATUS_TOKEN_IP_LIMIT,
      );
    } catch (err) {
      if (err instanceof rateLimit.RateLimitError) return toFailure(err);
      throw err;
    }
    const { openActivationLink } = await import("./activation.server");
    const { issueActivationOtp } = await import("./activation-otp.server");
    try {
      const opened = await openActivationLink(data.token);
      let otpSent = false;
      if (!opened.resumed) {
        // Fresh open: issue the OTP. Best-effort — a send failure must
        // not strand the student (the session is live and Resend works).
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
            "[activation] OTP could not be issued on link open for request",
            opened.verificationRequestId,
            err instanceof Error ? err.message : String(err),
          );
        }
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
 * Verify an activation code (by SESSION token). On success the account
 * is activated (email verified + profile `active` + request `active`).
 */
export const verifyActivationOtpFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => normalizeActivationVerifyInput(data))
  .handler(async ({ data }): Promise<VerifyActivationOtpFnResult> => {
    const { assertSameSiteRequest } = await import("../auth/isolation.server");
    assertSameSiteRequest();
    const limited = await guardVerifyIp();
    if (limited) return limited;
    const { verifyActivationOtp } = await import("./activation-otp.server");
    try {
      await verifyActivationOtp({ sessionToken: data.sessionToken, code: data.code });
      return { ok: true };
    } catch (err) {
      return toFailure(err);
    }
  });

/**
 * Resend an activation code (by SESSION token). The client IP is passed
 * through so the OTP layer enforces its cooldown / hourly-cap / per-IP
 * limits; an already-active account returns `alreadyVerified: true`
 * without sending anything.
 */
export const resendActivationOtpFn = createServerFn({ method: "POST" })
  .validator((data: unknown) => normalizeActivationSessionInput(data))
  .handler(async ({ data }): Promise<ResendActivationOtpFnResult> => {
    const { assertSameSiteRequest } = await import("../auth/isolation.server");
    assertSameSiteRequest();
    const { getClientIp } = await import("../rate-limit.server.ts");
    const { resendActivationOtp } = await import("./activation-otp.server");
    try {
      const result = await resendActivationOtp(data.sessionToken, {
        ip: (await getClientIp()) ?? undefined,
      });
      return { ok: true, alreadyVerified: result.alreadyVerified };
    } catch (err) {
      return toFailure(err);
    }
  });
