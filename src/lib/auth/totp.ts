/**
 * TOTP (RFC 6238 / RFC 4226) — pure functions, no I/O, no dependencies.
 *
 * Admin second factor (Q-006). 6 digits, 30 s steps, SHA-1 — the
 * authenticator-app standard. Verification accepts the current step
 * ±1 step to absorb clock skew (proposal D6) and NEVER an unbounded
 * window; replay protection (last-used step) lives in the server
 * layer (`totp.server.ts`), which stores the last accepted step.
 *
 * Secrets are 160-bit (RFC 4226) random bytes, base32-encoded for
 * the `otpauth://` URI. The raw secret is NEVER displayed as text:
 * enrollment returns a QR-as-PNG only (the 2026-11-26 UniLink
 * lesson), and this module never logs a secret or a code.
 */
import { createHmac, randomBytes } from "node:crypto";

export const TOTP_DIGITS = 6;
export const TOTP_STEP_SECONDS = 30;
export const TOTP_WINDOW_STEPS = 1;
export const TOTP_SECRET_BYTES = 20;

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** RFC 4648 base32 encode (no padding — authenticator apps accept both). */
export function base32Encode(bytes: Buffer): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** RFC 4648 base32 decode (accepts padding, spaces, lowercase). Returns null on invalid input. */
export function base32Decode(input: string): Buffer | null {
  const clean = input.replace(/[\s=]/g, "").toUpperCase();
  if (clean.length === 0 || /[^A-Z2-7]/.test(clean)) return null;
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;
  for (const char of clean) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(char);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/** Generate a fresh 160-bit TOTP secret (base32). */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(TOTP_SECRET_BYTES));
}

/** HOTP (RFC 4226): the 6-digit code for one counter value. */
export function hotpCode(secret: Buffer, counter: number | bigint): string {
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac("sha1", secret).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, "0");
}

/** The TOTP code for `timeMs` (defaults to now). */
export function totpCode(secret: Buffer, timeMs: number = Date.now()): string {
  const step = Math.floor(timeMs / 1000 / TOTP_STEP_SECONDS);
  return hotpCode(secret, step);
}

/**
 * Verify a 6-digit code against the secret at `timeMs`, accepting
 * the current step ±`TOTP_WINDOW_STEPS`. Returns the matched step
 * counter, or null. The caller must store the step and refuse any
 * code whose step is <= the last accepted step (replay protection)
 * — a code is single-use within its window even across the ±1
 * window. Returns null (never throws) for malformed input.
 */
export function verifyTotpCode(
  secretBase32: string,
  code: string,
  timeMs: number = Date.now(),
): { step: number } | null {
  if (!/^\d{6}$/.test(code)) return null;
  const secret = base32Decode(secretBase32);
  if (!secret) return null;
  const step = Math.floor(timeMs / 1000 / TOTP_STEP_SECONDS);
  for (let delta = -TOTP_WINDOW_STEPS; delta <= TOTP_WINDOW_STEPS; delta += 1) {
    if (hotpCode(secret, step + delta) === code) {
      return { step: step + delta };
    }
  }
  return null;
}

/** The `otpauth://` URI for an authenticator app. Returned to the QR generator only — never to a client as text. */
export function buildOtpAuthUri(args: { secretBase32: string; account: string; issuer?: string }): string {
  const issuer = args.issuer ?? "UniConnect";
  const label = `${issuer}:${args.account}`;
  const params = new URLSearchParams({
    secret: args.secretBase32,
    issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${encodeURIComponent(label)}?${params.toString()}`;
}
