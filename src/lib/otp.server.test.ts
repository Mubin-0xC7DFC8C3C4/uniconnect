import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { hashOtpCode, incrementOtpAttemptAtomic, verifyOtpCode } from "./otp.server.ts";

describe("OTP hashing (node:crypto scrypt)", () => {
  it("verifies the code it hashed and rejects a wrong code", async () => {
    const { codeHash, codeSalt } = await hashOtpCode("123456");
    assert.equal(await verifyOtpCode("123456", codeHash, codeSalt), true);
    assert.equal(await verifyOtpCode("654321", codeHash, codeSalt), false);
    assert.equal(await verifyOtpCode("", codeHash, codeSalt), false);
  });

  it("uses a fresh random salt per code (same code, different hash)", async () => {
    const first = await hashOtpCode("123456");
    const second = await hashOtpCode("123456");
    assert.notEqual(first.codeSalt, second.codeSalt);
    assert.notEqual(first.codeHash, second.codeHash);
    assert.equal(await verifyOtpCode("123456", first.codeHash, first.codeSalt), true);
    assert.equal(await verifyOtpCode("123456", second.codeHash, second.codeSalt), true);
  });

  it("returns false (never throws) for malformed stored values", async () => {
    assert.equal(await verifyOtpCode("123456", "not-hex", "zz"), false);
    assert.equal(await verifyOtpCode("123456", "00".repeat(64), ""), false);
    assert.equal(await verifyOtpCode("123456", "abcd", "abcd"), false);
  });
});

describe("atomic attempt increment (Stream D, S-16)", () => {
  function fakeDb(returnRows: Record<string, unknown>[]) {
    const seen: { text: string; params?: unknown[] }[] = [];
    return {
      seen,
      db: {
        query: async (text: string, params?: unknown[]) => {
          seen.push({ text, params });
          return returnRows;
        },
      },
    };
  }

  it("issues one UPDATE … WHERE attempts < max_attempts RETURNING attempts", async () => {
    const { db, seen } = fakeDb([{ attempts: 2 }]);
    const result = await incrementOtpAttemptAtomic(db, "otp-1");
    assert.deepEqual(result, { attempts: 2 });
    assert.equal(seen.length, 1);
    assert.match(seen[0].text, /update otp_codes set attempts = attempts \+ 1/);
    assert.match(seen[0].text, /where id = \$1 and attempts < max_attempts/);
    assert.match(seen[0].text, /returning attempts/);
    assert.deepEqual(seen[0].params, ["otp-1"]);
  });

  it("returns null when the UPDATE matches 0 rows (code exhausted concurrently)", async () => {
    const { db } = fakeDb([]);
    assert.equal(await incrementOtpAttemptAtomic(db, "otp-1"), null);
  });
});
