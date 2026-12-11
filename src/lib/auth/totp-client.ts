/**
 * Thin typed client for the Admin TOTP endpoints.
 * Components call these; they call the `createServerFn` wrappers in
 * `./totp.functions`, whose handlers run the server-only
 * implementations in `./totp.server`.
 */
import {
  beginTotpEnrollment as beginTotpEnrollmentFn,
  confirmTotpEnrollment as confirmTotpEnrollmentFn,
  disableTotp as disableTotpFn,
  getTotpState as getTotpStateFn,
} from "@/lib/auth/totp.functions";

export async function fetchTotpState(): Promise<{ state: string; lockedUntil: string | null }> {
  return getTotpStateFn();
}

export async function beginTotpEnrollment(): Promise<{ qrPngBase64: string; expiresAt: string }> {
  return beginTotpEnrollmentFn();
}

export async function confirmTotpEnrollment(code: string): Promise<{ recoveryCodes: string[] }> {
  return confirmTotpEnrollmentFn({ data: { code } });
}

export async function disableTotp(): Promise<{ ok: true }> {
  return disableTotpFn();
}
