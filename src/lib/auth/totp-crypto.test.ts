/**
 * AES-256-GCM cipher for TOTP secrets (Q-006, D3).
 *
 * Same `v1.iv.tag.ciphertext` (base64url) wire format as the faculty
 * `AesGcmTokenCipher` precedent. The test key below is generated
 * fresh per run and never leaves this file.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { getTotpCipher, TotpAesGcmCipher, TOTP_ENCRYPTION_KEY_ENV } from "./totp-crypto.ts";

const TEST_KEY = randomBytes(32).toString("base64");

describe("TotpAesGcmCipher", () => {
  it("round-trips and uses the v1 format", () => {
    const cipher = new TotpAesGcmCipher(TEST_KEY);
    const ct = cipher.encrypt("JBSWY3DPEHPK3PXP");
    assert.match(ct, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    assert.equal(cipher.decrypt(ct), "JBSWY3DPEHPK3PXP");
  });

  it("never stores the plaintext in the ciphertext", () => {
    const cipher = new TotpAesGcmCipher(TEST_KEY);
    const secret = "JBSWY3DPEHPK3PXP";
    const ct = cipher.encrypt(secret);
    assert.ok(!ct.includes(secret));
    assert.ok(!ct.includes(Buffer.from(secret).toString("base64")));
  });

  it("a different key cannot decrypt (fail closed)", () => {
    const a = new TotpAesGcmCipher(TEST_KEY);
    const b = new TotpAesGcmCipher(randomBytes(32).toString("base64"));
    assert.throws(() => b.decrypt(a.encrypt("JBSWY3DPEHPK3PXP")));
  });

  it("rejects malformed keys and ciphertexts", () => {
    assert.throws(() => new TotpAesGcmCipher("too-short"));
    assert.throws(() => new TotpAesGcmCipher(""));
    const cipher = new TotpAesGcmCipher(TEST_KEY);
    assert.throws(() => cipher.decrypt("v2.aa.bb.cc"));
    assert.throws(() => cipher.decrypt("not-a-ciphertext"));
    assert.throws(() => cipher.decrypt(""));
  });

  it("getTotpCipher fails closed without the env key", () => {
    assert.throws(() => getTotpCipher({}), /TOTP_ENCRYPTION_KEY is not set/);
    assert.throws(() => getTotpCipher({ [TOTP_ENCRYPTION_KEY_ENV]: "short" }), /32 bytes/);
    assert.doesNotThrow(() => getTotpCipher({ [TOTP_ENCRYPTION_KEY_ENV]: TEST_KEY }));
  });
});
