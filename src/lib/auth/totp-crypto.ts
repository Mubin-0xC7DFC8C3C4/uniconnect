/**
 * AES-256-GCM cipher for TOTP secrets at rest (Q-006, D3).
 *
 * Same construction as the faculty module's `AesGcmTokenCipher`
 * (`src/lib/faculty/adapters/defaults.ts`) — AES-256-GCM, per-secret
 * random 12-byte IV + auth tag, wire format
 * `v1.<iv>.<tag>.<ciphertext>` (base64url) — so a ciphertext
 * produced here is decipherable by the same code shape there, and
 * vice versa. The class is intentionally separate (not imported from
 * the faculty adapters): admin auth must not depend on the faculty
 * module, and the KEY differs — a dedicated env secret
 * `TOTP_ENCRYPTION_KEY` (32 bytes, base64), NEVER the Better Auth
 * secret, NEVER `ADMIN_*`, never committed.
 *
 * Key management ($0, D4): one env-held data-encryption key on
 * Render (owner-set, rotated manually). Rotation procedure: set the
 * new key, then re-enroll TOTP (the old secret cannot be decrypted
 * under the new key, so rotation is a re-enrollment, not a silent
 * re-encryption — documented in `docs/ADMIN_TOTP.md`). No paid
 * KMS/HSM exists under $0; the design fails closed if the key and
 * the database are taken together, and that is accepted explicitly.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export const TOTP_ENCRYPTION_KEY_ENV = "TOTP_ENCRYPTION_KEY";

export class TotpAesGcmCipher {
  private readonly key: Buffer;
  constructor(base64Key: string) {
    this.key = Buffer.from(base64Key, "base64");
    if (this.key.length !== 32) {
      throw new Error("TOTP_ENCRYPTION_KEY must be 32 bytes, base64-encoded");
    }
  }

  encrypt(plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return [
      "v1",
      iv.toString("base64url"),
      cipher.getAuthTag().toString("base64url"),
      ciphertext.toString("base64url"),
    ].join(".");
  }

  decrypt(ciphertext: string): string {
    const [version, iv, tag, data] = ciphertext.split(".");
    if (version !== "v1" || !iv || !tag || !data) {
      throw new Error("Unsupported ciphertext format");
    }
    const decipher = createDecipheriv(
      "aes-256-gcm",
      this.key,
      Buffer.from(iv, "base64url"),
    );
    decipher.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([
      decipher.update(Buffer.from(data, "base64url")),
      decipher.final(),
    ]).toString("utf8");
  }
}

/**
 * The cipher for this process, from the environment. Throws when the
 * key is missing or malformed — TOTP enrollment/verification fail
 * CLOSED without it, never falling back to an unencrypted store or
 * to the Better Auth secret.
 */
export function getTotpCipher(env: NodeJS.ProcessEnv = process.env): TotpAesGcmCipher {
  const key = (env[TOTP_ENCRYPTION_KEY_ENV] ?? "").trim();
  if (!key) {
    throw new Error(
      "TOTP_ENCRYPTION_KEY is not set — TOTP cannot be used until the owner sets the dedicated data-encryption key (see docs/ADMIN_TOTP.md).",
    );
  }
  return new TotpAesGcmCipher(key);
}
