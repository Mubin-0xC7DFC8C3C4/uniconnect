import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  __resetRateLimitsForTests,
  evaluateOtpAttempt,
  generateOtpCode,
  hashOtpCode,
  isOtpLive,
  requestReset,
  verifyAndReset,
  verifyOtpCode,
  PasswordResetError,
  type DbPort,
  type OtpRow,
} from "./password-reset.server.ts";

import type { EmailMessage } from "../email.server.ts";

function fakeEmail(sent: unknown[]): {
  send: (m: EmailMessage) => Promise<{ messageId: string }>;
} {
  return {
    send: async (m: EmailMessage) => {
      sent.push(m);
      return { messageId: "test-1" };
    },
  };
}

function otpRow(overrides: Partial<OtpRow> = {}): OtpRow {
  return {
    id: "otp-1",
    code_hash: "",
    code_salt: null,
    expires_at: new Date(Date.now() + 10 * 60 * 1000),
    attempts: 0,
    max_attempts: 5,
    consumed_at: null,
    ...overrides,
  };
}

describe("OTP scrypt hash/verify", () => {
  it("round-trips: correct code verifies, wrong code does not", async () => {
    const hashed = await hashOtpCode("123456");
    assert.match(hashed.codeHash, /^[0-9a-f]{128}$/);
    assert.match(hashed.codeSalt, /^[0-9a-f]{32}$/);
    assert.equal(await verifyOtpCode("123456", hashed.codeHash, hashed.codeSalt), true);
    assert.equal(await verifyOtpCode("654321", hashed.codeHash, hashed.codeSalt), false);
  });

  it("rejects malformed stored values", async () => {
    assert.equal(await verifyOtpCode("123456", "not-a-hash", ""), false);
    assert.equal(await verifyOtpCode("123456", "", ""), false);
    assert.equal(await verifyOtpCode("123456", "zz", "zz"), false);
  });

  it("two hashes of the same code differ (random salt)", async () => {
    const a = await hashOtpCode("123456");
    const b = await hashOtpCode("123456");
    assert.notEqual(a.codeHash, b.codeHash);
    assert.notEqual(a.codeSalt, b.codeSalt);
  });

  it("generateOtpCode is always 6 digits", () => {
    for (let i = 0; i < 20; i++) {
      assert.match(generateOtpCode(), /^\d{6}$/);
    }
  });

  it("generateOtpCode stays inside 100000–999999 inclusive", () => {
    // The old bound was randomInt(100000, 999999), whose exclusive upper
    // bound meant 999999 could never occur. Reachability of one value in
    // 900k cannot be proven by sampling, so this asserts the contract
    // that sampling CAN check: every code is a 6-digit number inside the
    // inclusive range. The 999999 endpoint itself holds by construction
    // (randomInt's upper bound is exclusive, now 1000000).
    for (let i = 0; i < 1000; i++) {
      const n = Number(generateOtpCode());
      assert.ok(n >= 100000 && n <= 999999, `code out of range: ${n}`);
    }
  });
});

describe("OTP expiry / attempt logic", () => {
  it("isOtpLive: live / expired / consumed", () => {
    const now = new Date();
    assert.equal(isOtpLive(otpRow(), now), true);
    assert.equal(
      isOtpLive(otpRow({ expires_at: new Date(now.getTime() - 1000) }), now),
      false,
    );
    assert.equal(isOtpLive(otpRow({ consumed_at: new Date() }), now), false);
  });

  it("evaluateOtpAttempt: null row -> invalid_or_expired", async () => {
    assert.equal(await evaluateOtpAttempt(null, "123456"), "invalid_or_expired");
  });

  it("evaluateOtpAttempt: expired -> invalid_or_expired (same as wrong)", async () => {
    const hashed = await hashOtpCode("123456");
    const row = otpRow({
      code_hash: hashed.codeHash,
      code_salt: hashed.codeSalt,
      expires_at: new Date(Date.now() - 1000),
    });
    assert.equal(await evaluateOtpAttempt(row, "123456"), "invalid_or_expired");
    assert.equal(await evaluateOtpAttempt(row, "000000"), "invalid_or_expired");
  });

  it("evaluateOtpAttempt: attempts exhausted -> exhausted", async () => {
    const hashed = await hashOtpCode("123456");
    const row = otpRow({ code_hash: hashed.codeHash, code_salt: hashed.codeSalt, attempts: 5 });
    assert.equal(await evaluateOtpAttempt(row, "123456"), "exhausted");
  });

  it("evaluateOtpAttempt: wrong code -> mismatch, right code -> match", async () => {
    const hashed = await hashOtpCode("123456");
    const row = otpRow({ code_hash: hashed.codeHash, code_salt: hashed.codeSalt });
    assert.equal(await evaluateOtpAttempt(row, "000000"), "mismatch");
    assert.equal(await evaluateOtpAttempt(row, "123456"), "match");
  });
});

describe("requestReset", () => {
  beforeEach(() => __resetRateLimitsForTests());

  it("honest 503 EMAIL_NOT_CONFIGURED when no email provider exists", async () => {
    await assert.rejects(
      () => requestReset("student@example.com", { email: null, ip: "10.0.0.1" }),
      (err: unknown) =>
        err instanceof PasswordResetError &&
        err.status === 503 &&
        err.code === "EMAIL_NOT_CONFIGURED",
    );
  });

  it("60s cooldown per email -> 429 on the second request", async () => {
    const sent: unknown[] = [];
    const fakeDb: DbPort = {
      query: async (text) => {
        if (text.includes("count(*)")) return [{ n: 0 }];
        if (text.includes('from "user"')) return [];
        return [];
      },
    };
    const email = fakeEmail(sent);
    const first = await requestReset("student@example.com", {
      email,
      db: fakeDb,
      ip: "10.0.0.2",
    });
    assert.match(first.message, /If an account exists/);
    await assert.rejects(
      () => requestReset("student@example.com", { email, db: fakeDb, ip: "10.0.0.2" }),
      (err: unknown) => err instanceof PasswordResetError && err.status === 429,
    );
  });

  it("generic 200 message for an unknown email (no code, no send)", async () => {
    const sent: unknown[] = [];
    const fakeDb: DbPort = {
      query: async (text) => {
        if (text.includes("count(*)")) return [{ n: 0 }];
        if (text.includes('from "user"')) return [];
        return [];
      },
    };
    const result = await requestReset("nobody@example.com", {
      email: fakeEmail(sent),
      db: fakeDb,
      ip: "10.0.0.3",
    });
    assert.match(result.message, /If an account exists/);
    assert.equal(sent.length, 0);
  });

  it("creates + sends a code for a user with a local password", async () => {
    const sent: { to: string; text: string }[] = [];
    const inserts: string[] = [];
    const fakeDb: DbPort = {
      query: async (text) => {
        if (text.includes("count(*)")) return [{ n: 0 }];
        if (text.includes('from "user"')) return [{ id: "user-1" }];
        return [];
      },
    };
    const fakeTx = async (fn: (db: DbPort) => Promise<void>) =>
      fn({
        query: async (text) => {
          inserts.push(text);
          return [];
        },
      });
    const result = await requestReset("student@example.com", {
      email: fakeEmail(sent),
      db: fakeDb,
      tx: fakeTx,
      ip: "10.0.0.4",
    });
    assert.match(result.message, /If an account exists/);
    assert.equal(sent.length, 1);
    assert.equal((sent[0] as EmailMessage).to, "student@example.com");
    assert.match((sent[0] as EmailMessage).text, /\d{6}/);
    assert.ok(inserts.some((q) => q.includes("insert into otp_codes")));
  });

  it("failed send invalidates the just-created OTP row and throws 503 EMAIL_SEND_FAILED", async () => {
    const dbQueries: { text: string; params: unknown[] }[] = [];
    const txQueries: { text: string; params: unknown[] }[] = [];
    const fakeDb: DbPort = {
      query: async (text, params = []) => {
        dbQueries.push({ text, params });
        if (text.includes("count(*)")) return [{ n: 0 }];
        if (text.includes('from "user"')) return [{ id: "user-1" }];
        return [];
      },
    };
    const fakeTx = async (fn: (db: DbPort) => Promise<void>) =>
      fn({
        query: async (text, params = []) => {
          txQueries.push({ text, params });
          return [];
        },
      });
    const failingEmail = {
      send: async () => {
        throw new Error("SMTP connection refused");
      },
    };
    await assert.rejects(
      () =>
        requestReset("student@example.com", {
          email: failingEmail,
          db: fakeDb,
          tx: fakeTx,
          ip: "10.0.0.5",
        }),
      (err: unknown) =>
        err instanceof PasswordResetError &&
        err.status === 503 &&
        err.code === "EMAIL_SEND_FAILED",
    );
    // The row was created (insert ran in the tx) and then invalidated by
    // id: the invalidation update targets the created otp id.
    const insert = txQueries.find((q) => q.text.includes("insert into otp_codes"));
    assert.ok(insert, "otp row must have been created before the send");
    const createdId = insert?.params[0];
    const invalidated = dbQueries.find(
      (q) =>
        q.text.includes("update otp_codes set consumed_at = now()") &&
        q.text.includes("where id = $1") &&
        q.params[0] === createdId,
    );
    assert.ok(invalidated, "the just-created OTP row must be invalidated by id");
  });

  it("no email provider does NOT burn the 60s cooldown (provider checked first)", async () => {
    // First call: no provider -> honest 503, cooldown NOT recorded.
    await assert.rejects(
      () => requestReset("student@example.com", { email: null, ip: "10.0.0.6" }),
      (err: unknown) =>
        err instanceof PasswordResetError && err.code === "EMAIL_NOT_CONFIGURED",
    );
    // Second call, immediately, with a provider: must NOT 429 on the
    // cooldown the failed call would previously have recorded.
    const sent: unknown[] = [];
    const fakeDb: DbPort = {
      query: async (text) => {
        if (text.includes("count(*)")) return [{ n: 0 }];
        if (text.includes('from "user"')) return [{ id: "user-1" }];
        return [];
      },
    };
    const fakeTx = async (fn: (db: DbPort) => Promise<void>) =>
      fn({ query: async () => [] });
    const result = await requestReset("student@example.com", {
      email: fakeEmail(sent),
      db: fakeDb,
      tx: fakeTx,
      ip: "10.0.0.6",
    });
    assert.match(result.message, /If an account exists/);
    assert.equal(sent.length, 1);
  });
});

describe("verifyAndReset (fake transactional db)", () => {
  function fakeRunner(state: {
    otp: (OtpRow & { user_id: string }) | null;
    hasCredentialAccount: boolean;
  }): {
    run: (fn: (db: DbPort) => Promise<{ ok: true }>) => Promise<{ ok: true }>;
    queries: string[];
  } {
    const queries: string[] = [];
    const run = async (fn: (db: DbPort) => Promise<{ ok: true }>) =>
      fn({
        query: async (text) => {
          queries.push(text);
          if (text.includes("from otp_codes")) {
            return state.otp ? [state.otp] : [];
          }
          if (text.includes('from "account"')) {
            return state.hasCredentialAccount ? [{ id: "acc-1" }] : [];
          }
          if (text.includes("attempts = attempts + 1") && state.otp) {
            // Atomic increment (Stream D, S-16): the UPDATE only matches
            // while attempts < max_attempts, and RETURNING hands the new
            // count back — zero rows when a concurrent guess exhausted it.
            if (state.otp.attempts < state.otp.max_attempts) {
              state.otp = { ...state.otp, attempts: state.otp.attempts + 1 };
              return [{ attempts: state.otp.attempts }];
            }
            return [];
          }
          if (text.includes("consumed_at = now()") && state.otp) {
            state.otp = { ...state.otp, consumed_at: new Date() };
          }
          return [];
        },
      });
    return { run, queries };
  }

  it("short password -> 400 before any DB work", async () => {
    await assert.rejects(
      () => verifyAndReset("student@example.com", "123456", "short"),
      (err: unknown) =>
        err instanceof PasswordResetError &&
        err.status === 400 &&
        err.code === "PASSWORD_TOO_SHORT",
    );
  });

  it("over-long password (129 chars) -> 400 PASSWORD_TOO_LONG before any DB work", async () => {
    await assert.rejects(
      () => verifyAndReset("student@example.com", "123456", "x".repeat(129)),
      (err: unknown) =>
        err instanceof PasswordResetError &&
        err.status === 400 &&
        err.code === "PASSWORD_TOO_LONG",
    );
  });

  it("wrong code -> same 400 as expired, and attempts increments by 1", async () => {
    const hashed = await hashOtpCode("123456");
    const state = {
      otp: { ...otpRow({ code_hash: hashed.codeHash, code_salt: hashed.codeSalt }), user_id: "user-1" },
      hasCredentialAccount: true,
    };
    const { run, queries } = fakeRunner(state);
    await assert.rejects(
      () => verifyAndReset("student@example.com", "000000", "NewPassword1", { db: run }),
      (err: unknown) =>
        err instanceof PasswordResetError &&
        err.status === 400 &&
        err.code === "OTP_INVALID_OR_EXPIRED",
    );
    assert.equal(state.otp.attempts, 1);
    assert.ok(queries.some((q) => q.includes("attempts = attempts + 1")));
  });

  it("mismatch uses the atomic UPDATE … WHERE attempts < max_attempts RETURNING attempts (S-16)", async () => {
    const hashed = await hashOtpCode("123456");
    const state = {
      otp: { ...otpRow({ code_hash: hashed.codeHash, code_salt: hashed.codeSalt }), user_id: "user-1" },
      hasCredentialAccount: true,
    };
    const { run, queries } = fakeRunner(state);
    await assert.rejects(
      () => verifyAndReset("student@example.com", "000000", "NewPassword1", { db: run }),
      (err: unknown) =>
        err instanceof PasswordResetError && err.status === 400,
    );
    const increment = queries.find((q) => q.includes("attempts = attempts + 1"));
    assert.ok(increment, "expected an atomic increment query");
    assert.match(increment as string, /attempts < max_attempts/);
    assert.match(increment as string, /returning attempts/);
    // No plain unconditional increment may remain anywhere in the path.
    assert.ok(!queries.some((q) => /set attempts = attempts \+ 1 where id = \$1\s*$/.test(q)));
  });

  it("concurrent exhaustion: increment matching 0 rows -> 403 OTP_ATTEMPTS_EXCEEDED (S-16)", async () => {
    // The read saw attempts=4, but a concurrent guess won the race and the
    // atomic UPDATE matched 0 rows — the code is spent, never a 6th guess.
    const hashed = await hashOtpCode("123456");
    const otp = {
      ...otpRow({ code_hash: hashed.codeHash, code_salt: hashed.codeSalt, attempts: 4 }),
      user_id: "user-1",
    };
    const run = async (fn: (db: DbPort) => Promise<{ ok: true }>) =>
      fn({
        query: async (text) => {
          if (text.includes("from otp_codes")) return [otp];
          if (text.includes("attempts = attempts + 1")) return []; // 0 rows: lost the race
          return [];
        },
      });
    await assert.rejects(
      () => verifyAndReset("student@example.com", "000000", "NewPassword1", { db: run }),
      (err: unknown) =>
        err instanceof PasswordResetError &&
        err.status === 403 &&
        err.code === "OTP_ATTEMPTS_EXCEEDED",
    );
  });

  it("exhausted attempts -> 403 OTP_ATTEMPTS_EXCEEDED", async () => {
    const hashed = await hashOtpCode("123456");
    const state = {
      otp: {
        ...otpRow({ code_hash: hashed.codeHash, code_salt: hashed.codeSalt, attempts: 5 }),
        user_id: "user-1",
      },
      hasCredentialAccount: true,
    };
    const { run } = fakeRunner(state);
    await assert.rejects(
      () => verifyAndReset("student@example.com", "123456", "NewPassword1", { db: run }),
      (err: unknown) =>
        err instanceof PasswordResetError &&
        err.status === 403 &&
        err.code === "OTP_ATTEMPTS_EXCEEDED",
    );
  });

  it("match -> consumes code, updates password, revokes sessions, returns 200", async () => {
    const hashed = await hashOtpCode("123456");
    const state = {
      otp: { ...otpRow({ code_hash: hashed.codeHash, code_salt: hashed.codeSalt }), user_id: "user-1" },
      hasCredentialAccount: true,
    };
    const { run, queries } = fakeRunner(state);
    const result = await verifyAndReset("student@example.com", "123456", "NewPassword1", {
      db: run,
    });
    assert.deepEqual(result, { ok: true });
    assert.ok(queries.some((q) => q.includes('update "account" set password')));
    assert.ok(queries.some((q) => q.includes('delete from "session"')));
    assert.ok(queries.some((q) => q.includes("update otp_codes set consumed_at")));
  });
});
