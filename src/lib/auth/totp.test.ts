/**
 * TOTP pure functions (Q-006) — RFC 6238 vectors, window, base32.
 *
 * The RFC 6238 Appendix B vectors below are 8-digit codes for the
 * ASCII secret "12345678901234567890"; the 6-digit codes asserted
 * here are their last six digits (the truncation is the same).
 * No secret or code is ever logged.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  base32Decode,
  base32Encode,
  buildOtpAuthUri,
  generateTotpSecret,
  hotpCode,
  totpCode,
  verifyTotpCode,
} from "./totp.ts";

// Base32 of ASCII "12345678901234567890" (RFC 6238 test secret).
const RFC_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

describe("TOTP (RFC 6238)", () => {
  it("matches the RFC 6238 SHA-1 vectors (6-digit truncation)", () => {
    const secret = base32Decode(RFC_SECRET)!;
    assert.equal(hotpCode(secret, 1), "287082"); // T=59
    assert.equal(hotpCode(secret, 37037036), "081804"); // T=1111111109
    assert.equal(hotpCode(secret, 37037037), "050471"); // T=1111111111
    assert.equal(hotpCode(secret, 41152263), "005924"); // T=1234567890
    assert.equal(hotpCode(secret, 66666666), "279037"); // T=2000000000
  });

  it("totpCode uses 30 s steps", () => {
    const secret = base32Decode(RFC_SECRET)!;
    assert.equal(totpCode(secret, 59_000), "287082");
    assert.equal(totpCode(secret, 59_999), "287082");
    assert.notEqual(totpCode(secret, 60_000), "287082");
  });

  it("accepts the current step ±1 and rejects ±2", () => {
    const secret = base32Decode(RFC_SECRET)!;
    const now = 1_700_000_000_000;
    const current = totpCode(secret, now);
    const prev = totpCode(secret, now - 30_000);
    const next = totpCode(secret, now + 30_000);
    const farPast = totpCode(secret, now - 60_000);
    const farFuture = totpCode(secret, now + 60_000);
    assert.ok(verifyTotpCode(RFC_SECRET, current, now));
    assert.ok(verifyTotpCode(RFC_SECRET, prev, now));
    assert.ok(verifyTotpCode(RFC_SECRET, next, now));
    assert.equal(verifyTotpCode(RFC_SECRET, farPast, now), null);
    assert.equal(verifyTotpCode(RFC_SECRET, farFuture, now), null);
  });

  it("rejects malformed codes and secrets without throwing", () => {
    assert.equal(verifyTotpCode(RFC_SECRET, "12345", Date.now()), null);
    assert.equal(verifyTotpCode(RFC_SECRET, "abcdef", Date.now()), null);
    assert.equal(verifyTotpCode(RFC_SECRET, "", Date.now()), null);
    assert.equal(verifyTotpCode("!!!not-base32!!!", "123456", Date.now()), null);
    assert.equal(verifyTotpCode("", "123456", Date.now()), null);
  });

  it("base32 round-trips and rejects invalid input", () => {
    const bytes = Buffer.from("hello-totp-secret-12345");
    assert.deepEqual(base32Decode(base32Encode(bytes)), bytes);
    assert.equal(base32Decode("!!!"), null);
    assert.equal(base32Decode(""), null);
    // Lowercase + padding accepted.
    assert.ok(base32Decode("jbswy3dpehpk3pxp====="));
  });

  it("generates 160-bit secrets (32 base32 chars)", () => {
    const a = generateTotpSecret();
    const b = generateTotpSecret();
    assert.match(a, /^[A-Z2-7]{32}$/);
    assert.notEqual(a, b);
  });

  it("builds a well-formed otpauth URI (for the QR generator only)", () => {
    const uri = buildOtpAuthUri({ secretBase32: RFC_SECRET, account: "admin@e2e-test.example" });
    assert.ok(uri.startsWith("otpauth://totp/UniConnect%3Aadmin%40e2e-test.example?"));
    assert.ok(uri.includes(`secret=${RFC_SECRET}`));
    assert.ok(uri.includes("issuer=UniConnect"));
    assert.ok(uri.includes("digits=6"));
    assert.ok(uri.includes("period=30"));
  });
});
