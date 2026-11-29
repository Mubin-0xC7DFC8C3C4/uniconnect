/**
 * One-time-code hashing — server-only.
 *
 * Contract (shared with the other registration streams):
 * - `node:crypto` scrypt only, no new dependencies.
 * - Plaintext codes are NEVER stored or logged. Only the scrypt hash and a
 *   random per-code salt are persisted (otp_codes.code_hash / code_salt in
 *   migrations/0002_registration.sql); verification re-derives the hash with
 *   the stored salt and compares in constant time.
 */
import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

const SCRYPT_KEY_LENGTH = 64;
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1 } as const;

export interface HashedOtp {
  /** Hex-encoded scrypt output. */
  codeHash: string;
  /** Hex-encoded random salt; store alongside the hash. */
  codeSalt: string;
}

function scryptAsync(code: string, salt: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(code, salt, SCRYPT_KEY_LENGTH, SCRYPT_OPTIONS, (err, derived) => {
      if (err) reject(err);
      else resolve(derived);
    });
  });
}

/** Hash a freshly generated plaintext code. Call once at creation time. */
export async function hashOtpCode(code: string): Promise<HashedOtp> {
  const salt = randomBytes(16);
  const derived = await scryptAsync(code, salt);
  return { codeHash: derived.toString("hex"), codeSalt: salt.toString("hex") };
}

/**
 * Verify a candidate code against a stored hash + salt. Returns false (never
 * throws) for malformed stored values so a corrupt row cannot crash the
 * verification path.
 */
export async function verifyOtpCode(
  code: string,
  codeHash: string,
  codeSalt: string,
): Promise<boolean> {
  try {
    const salt = Buffer.from(codeSalt, "hex");
    const expected = Buffer.from(codeHash, "hex");
    if (salt.length === 0 || expected.length !== SCRYPT_KEY_LENGTH) return false;
    const derived = await scryptAsync(code, salt);
    return timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

// ── Atomic attempt counting (Stream D, S-16) ────────────────────────────────

/**
 * Minimal query port for the atomic increment — structurally identical to
 * the `DbPort` in `register.server.ts` / `password-reset.server.ts`, kept
 * local so this module stays free of their imports.
 */
export type OtpDbPort = {
  query: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
};

/**
 * Atomically increment one OTP row's attempt counter (Stream D, S-16).
 *
 * The old path read `attempts`, then ran a plain
 * `UPDATE … SET attempts = attempts + 1` — two concurrent wrong guesses
 * could both read `attempts = 4` and both increment, allowing a 6th guess
 * against a 5-attempt code (TOCTOU). This single statement increments
 * ONLY when the row is still under its cap, under the row lock Postgres
 * takes for the UPDATE, and returns the new count:
 *
 *   UPDATE otp_codes SET attempts = attempts + 1
 *    WHERE id = $1 AND attempts < max_attempts
 *    RETURNING attempts
 *
 * Returns `{ attempts }` (the new count) on success, or `null` when no row
 * was updated — i.e. a concurrent guess exhausted the code between the
 * caller's read and this update. The caller must treat `null` as
 * "exhausted" (consume the code, 403 `OTP_ATTEMPTS_EXCEEDED`), never as a
 * counted attempt. At most `max_attempts` increments can ever succeed for
 * one row, whatever the concurrency.
 */
export async function incrementOtpAttemptAtomic(
  db: OtpDbPort,
  otpId: string,
): Promise<{ attempts: number } | null> {
  const rows = await db.query(
    `update otp_codes set attempts = attempts + 1
      where id = $1 and attempts < max_attempts
      returning attempts`,
    [otpId],
  );
  if (rows.length === 0) return null;
  return { attempts: Number(rows[0].attempts) };
}
