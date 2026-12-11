/**
 * Client-safe `createServerFn` wrappers for Admin TOTP (Q-006).
 *
 * Same pattern as `../admin/review-record.functions.ts`: this file is
 * the ONLY module client code may import for TOTP — it contains no
 * server-only imports. Each handler dynamically imports its
 * implementation from `./totp.server` inside the handler. The
 * signed-in admin is taken from `authMiddleware` (`context.userId`);
 * there is no user-id parameter to forge. Rate limits are tight on
 * the confirm step (5/hr per admin — the DB lockout is the real
 * backstop; the rate limit only stops a confirm-step flood from
 * burning CPU on scrypt-free HMAC checks is cheap, but a flood of
 * QR generations is not).
 *
 * The QR PNG (base64) and the recovery codes cross this boundary
 * exactly once each; the raw secret NEVER does.
 */
import { createServerFn } from "@tanstack/react-start";
import { authMiddleware } from "@/lib/auth/middleware";
import type { RateLimitOptions } from "@/lib/rate-limit.server";

const TOTP_BEGIN_LIMIT: RateLimitOptions = { limit: 10, windowMs: 60 * 60 * 1000 };
const TOTP_CONFIRM_LIMIT: RateLimitOptions = { limit: 20, windowMs: 60 * 60 * 1000 };

async function checkTotpRateLimit(userId: string, kind: string, limit: RateLimitOptions): Promise<void> {
  const rateLimit = await import("@/lib/rate-limit.server");
  const ip = (await rateLimit.getClientIp()) ?? "unknown";
  rateLimit.checkRateLimit(`admin-totp:${kind}:ip:${ip}`, limit);
  rateLimit.checkRateLimit(`admin-totp:${kind}:user:${userId}`, limit);
}

export type TotpStateResponse = { state: string; lockedUntil: string | null };

export const getTotpState = createServerFn({ method: "GET" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<TotpStateResponse> => {
    const { getAdminTotpState } = await import("./totp.server");
    return getAdminTotpState(context.userId);
  });

export type BeginTotpEnrollmentResponse = { qrPngBase64: string; expiresAt: string };

export const beginTotpEnrollment = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<BeginTotpEnrollmentResponse> => {
    await checkTotpRateLimit(context.userId, "begin", TOTP_BEGIN_LIMIT);
    const { beginTotpEnrollment: begin } = await import("./totp.server");
    return begin(context.userId);
  });

export type ConfirmTotpEnrollmentResponse = { recoveryCodes: string[] };

export const confirmTotpEnrollment = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .validator((data: unknown) => {
    const code =
      data && typeof data === "object" && "code" in data
        ? String((data as { code: unknown }).code ?? "").trim()
        : "";
    if (!/^\d{6}$/.test(code)) throw new Error("INVALID_INPUT: the code must be 6 digits.");
    return { code };
  })
  .handler(async ({ data, context }): Promise<ConfirmTotpEnrollmentResponse> => {
    await checkTotpRateLimit(context.userId, "confirm", TOTP_CONFIRM_LIMIT);
    const { confirmTotpEnrollment: confirm } = await import("./totp.server");
    return confirm(context.userId, data.code);
  });

export const disableTotp = createServerFn({ method: "POST" })
  .middleware([authMiddleware])
  .handler(async ({ context }): Promise<{ ok: true }> => {
    const { disableTotp: disable } = await import("./totp.server");
    await disable(context.userId);
    return { ok: true as const };
  });
