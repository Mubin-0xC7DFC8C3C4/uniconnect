/**
 * Signup email-OTP flow tests (G1) — `signup-otp.server.ts` + the
 * auto-verify email gate in `verify-id.server.ts`.
 *
 * Fake-DB / fake-email harness follows `../auth/password-reset.test.ts`
 * (same patterns, same assertions where the contract is shared).
 * All fixtures are synthetic (`user-1`, `student@example.com`,
 * `203.0.113.x`). No real email is sent, no live provider is called,
 * and no real student data is used.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  __resetRateLimitsForTests,
  issueSignupOtp,
  loadUserForSignupOtp,
  resendSignupOtp,
  resolveUserByStatusToken,
  verifySignupOtp,
  SignupOtpError,
  type DbPort,
} from "./signup-otp.server.ts";
import { hashOtpCode } from "../otp.server.ts";
import type { OtpRow } from "../auth/password-reset.server.ts";
import {
  decideAndRecordVerification,
  type VerificationDb,
} from "../verification/verify-id.server.ts";
import type { GeminiAnalysis } from "../verification/gemini.server.ts";
import {
  generateStatusToken,
  hashStatusToken,
} from "./verification-status.server.ts";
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

/** Fake tx runner that records every query text + params. */
function recordingTx(): {
  run: (fn: (db: DbPort) => Promise<void>) => Promise<void>;
  queries: { text: string; params: unknown[] }[];
} {
  const queries: { text: string; params: unknown[] }[] = [];
  const run = async (fn: (db: DbPort) => Promise<void>) =>
    fn({
      query: async (text, params = []) => {
        queries.push({ text, params });
        return [];
      },
    });
  return { run, queries };
}

describe("issueSignupOtp", () => {
  beforeEach(() => __resetRateLimitsForTests());

  it("honest 503 EMAIL_NOT_CONFIGURED when no email provider exists", async () => {
    await assert.rejects(
      () =>
        issueSignupOtp(
          { userId: "user-1", email: "student@example.com" },
          { email: null, ip: "10.0.0.1" },
        ),
      (err: unknown) =>
        err instanceof SignupOtpError &&
        err.status === 503 &&
        err.code === "EMAIL_NOT_CONFIGURED",
    );
  });

  it("creates a signup_email row and sends a 6-digit code", async () => {
    const sent: { to: string; text: string }[] = [];
    const { run, queries } = recordingTx();
    const fakeDb: DbPort = {
      query: async (text) => {
        if (text.includes("count(*)")) return [{ n: 0 }];
        return [];
      },
    };
    const result = await issueSignupOtp(
      { userId: "user-1", email: "Student@Example.com" },
      { email: fakeEmail(sent), db: fakeDb, tx: run, ip: "10.0.0.2" },
    );
    assert.deepEqual(result, { ok: true });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "student@example.com");
    assert.match(sent[0].text, /\d{6}/);
    assert.match(sent[0].text, /expires in 10 minutes/);
    assert.match(sent[0].text, /did not register/i);
    const insert = queries.find((q) => q.text.includes("insert into otp_codes"));
    assert.ok(insert, "otp row must have been inserted");
    assert.ok(insert.text.includes("'signup_email'"), "purpose must be signup_email");
    assert.equal(insert.params[1], "user-1");
    assert.equal(insert.params[2], "student@example.com");
    // Siblings are invalidated before the insert.
    const invalidate = queries.find(
      (q) =>
        q.text.includes("update otp_codes set consumed_at = now()") &&
        q.text.includes("purpose = 'signup_email'"),
    );
    assert.ok(invalidate, "live sibling signup OTPs must be invalidated first");
    assert.ok(
      queries.findIndex((q) => q === invalidate) <
        queries.findIndex((q) => q === insert),
      "invalidation must run before the insert",
    );
  });

  it("60s cooldown per email -> 429 on the second request", async () => {
    const sent: unknown[] = [];
    const { run } = recordingTx();
    const fakeDb: DbPort = {
      query: async (text) => {
        if (text.includes("count(*)")) return [{ n: 0 }];
        return [];
      },
    };
    const email = fakeEmail(sent);
    await issueSignupOtp(
      { userId: "user-1", email: "student@example.com" },
      { email, db: fakeDb, tx: run, ip: "10.0.0.3" },
    );
    await assert.rejects(
      () =>
        issueSignupOtp(
          { userId: "user-1", email: "student@example.com" },
          { email, db: fakeDb, tx: run, ip: "10.0.0.3" },
        ),
      (err: unknown) =>
        err instanceof SignupOtpError &&
        err.status === 429 &&
        err.code === "OTP_COOLDOWN",
    );
  });

  it("5/email/hr DB-backed cap -> 429 OTP_RATE_LIMITED", async () => {
    const sent: unknown[] = [];
    const { run } = recordingTx();
    const fakeDb: DbPort = {
      query: async (text) => {
        if (text.includes("count(*)")) return [{ n: 5 }];
        return [];
      },
    };
    await assert.rejects(
      () =>
        issueSignupOtp(
          { userId: "user-1", email: "student@example.com" },
          { email: fakeEmail(sent), db: fakeDb, tx: run, ip: "10.0.0.4" },
        ),
      (err: unknown) =>
        err instanceof SignupOtpError &&
        err.status === 429 &&
        err.code === "OTP_RATE_LIMITED",
    );
    assert.equal(sent.length, 0, "no code may be sent past the hourly cap");
  });

  it("20/IP/hr cap -> the 21st issue from the same IP is 429 OTP_RATE_LIMITED (distinct emails dodge the per-email cooldown)", async () => {
    const sent: unknown[] = [];
    const { run } = recordingTx();
    const fakeDb: DbPort = {
      query: async (text) => {
        if (text.includes("count(*)")) return [{ n: 0 }];
        return [];
      },
    };
    const email = fakeEmail(sent);
    for (let i = 1; i <= 20; i++) {
      await issueSignupOtp(
        { userId: `user-${i}`, email: `student-${i}@example.com` },
        { email, db: fakeDb, tx: run, ip: "203.0.113.99" },
      );
    }
    assert.equal(sent.length, 20);
    await assert.rejects(
      () =>
        issueSignupOtp(
          { userId: "user-21", email: "student-21@example.com" },
          { email, db: fakeDb, tx: run, ip: "203.0.113.99" },
        ),
      (err: unknown) =>
        err instanceof SignupOtpError &&
        err.status === 429 &&
        err.code === "OTP_RATE_LIMITED",
    );
    assert.equal(sent.length, 20, "no code may be sent past the per-IP cap");
  });

  it("per-IP cap is per IP: a different IP is unaffected after the first IP is capped", async () => {
    const sent: unknown[] = [];
    const { run } = recordingTx();
    const fakeDb: DbPort = {
      query: async (text) => {
        if (text.includes("count(*)")) return [{ n: 0 }];
        return [];
      },
    };
    const email = fakeEmail(sent);
    for (let i = 1; i <= 20; i++) {
      await issueSignupOtp(
        { userId: `user-${i}`, email: `student-${i}@example.com` },
        { email, db: fakeDb, tx: run, ip: "203.0.113.99" },
      );
    }
    // Same count from another IP still issues (the bucket is keyed by IP).
    const result = await issueSignupOtp(
      { userId: "user-other", email: "other@example.com" },
      { email, db: fakeDb, tx: run, ip: "203.0.113.100" },
    );
    assert.equal(result.ok, true);
    assert.equal(sent.length, 21);
  });

  it("failed send invalidates the just-created OTP row, logs the underlying cause, and throws 503 EMAIL_SEND_FAILED", async () => {
    const dbQueries: { text: string; params: unknown[] }[] = [];
    const { run, queries: txQueries } = recordingTx();
    const fakeDb: DbPort = {
      query: async (text, params = []) => {
        dbQueries.push({ text, params });
        if (text.includes("count(*)")) return [{ n: 0 }];
        return [];
      },
    };
    const failingEmail = {
      send: async () => {
        throw new Error("Brevo email send failed (HTTP 401): unauthorized: Key not found");
      },
    };
    const errorLines: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      errorLines.push(args.map(String).join(" "));
    };
    try {
      await assert.rejects(
        () =>
          issueSignupOtp(
            { userId: "user-1", email: "student@example.com" },
            { email: failingEmail, db: fakeDb, tx: run, ip: "10.0.0.5" },
          ),
        (err: unknown) =>
          err instanceof SignupOtpError &&
          err.status === 503 &&
          err.code === "EMAIL_SEND_FAILED",
      );
    } finally {
      console.error = originalError;
    }
    // The underlying provider cause must reach the server logs, so a
    // live Brevo rejection is diagnosable — previously it was swallowed.
    assert.equal(errorLines.length, 1);
    assert.match(errorLines[0], /signup OTP send failed for user user-1/);
    assert.match(errorLines[0], /HTTP 401/);
    assert.match(errorLines[0], /unauthorized/);
    assert.doesNotMatch(errorLines[0], /\b\d{6}\b/, "the OTP code must never be logged");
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

  it("no email provider does NOT burn the 60s cooldown", async () => {
    await assert.rejects(
      () =>
        issueSignupOtp(
          { userId: "user-1", email: "student@example.com" },
          { email: null, ip: "10.0.0.6" },
        ),
      (err: unknown) =>
        err instanceof SignupOtpError && err.code === "EMAIL_NOT_CONFIGURED",
    );
    const sent: unknown[] = [];
    const { run } = recordingTx();
    const fakeDb: DbPort = {
      query: async (text) => {
        if (text.includes("count(*)")) return [{ n: 0 }];
        return [];
      },
    };
    const result = await issueSignupOtp(
      { userId: "user-1", email: "student@example.com" },
      { email: fakeEmail(sent), db: fakeDb, tx: run, ip: "10.0.0.6" },
    );
    assert.deepEqual(result, { ok: true });
    assert.equal(sent.length, 1);
  });
});

describe("verifySignupOtp (fake transactional db)", () => {
  function fakeRunner(state: {
    otp: (OtpRow & { user_id: string }) | null;
    emailVerified: boolean;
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
          if (text.includes("attempts = attempts + 1") && state.otp) {
            if (state.otp.attempts < state.otp.max_attempts) {
              state.otp = { ...state.otp, attempts: state.otp.attempts + 1 };
              return [{ attempts: state.otp.attempts }];
            }
            return [];
          }
          if (text.includes("consumed_at = now()") && state.otp) {
            state.otp = { ...state.otp, consumed_at: new Date() };
          }
          if (text.includes('update "user" set "emailVerified"')) {
            state.emailVerified = true;
          }
          return [];
        },
      });
    return { run, queries };
  }

  async function liveState(
    overrides: Partial<OtpRow> = {},
  ): Promise<{
    state: { otp: (OtpRow & { user_id: string }) | null; emailVerified: boolean };
  }> {
    const hashed = await hashOtpCode("123456");
    return {
      state: {
        otp: {
          ...otpRow({ code_hash: hashed.codeHash, code_salt: hashed.codeSalt }),
          user_id: "user-1",
          ...overrides,
        },
        emailVerified: false,
      },
    };
  }

  it("wrong code -> same 400 as expired, attempts increments by 1, email stays unverified", async () => {
    const { state } = await liveState();
    const { run } = fakeRunner(state);
    await assert.rejects(
      () => verifySignupOtp({ userId: "user-1", code: "000000" }, { db: run }),
      (err: unknown) =>
        err instanceof SignupOtpError &&
        err.status === 400 &&
        err.code === "OTP_INVALID_OR_EXPIRED",
    );
    assert.equal(state.otp?.attempts, 1);
    assert.equal(state.emailVerified, false);
  });

  it("expired code -> same 400 as a wrong code", async () => {
    const { state } = await liveState({
      expires_at: new Date(Date.now() - 1000),
    });
    const { run } = fakeRunner(state);
    await assert.rejects(
      () => verifySignupOtp({ userId: "user-1", code: "123456" }, { db: run }),
      (err: unknown) =>
        err instanceof SignupOtpError &&
        err.status === 400 &&
        err.code === "OTP_INVALID_OR_EXPIRED",
    );
    assert.equal(state.emailVerified, false);
  });

  it("5th wrong attempt locks the code: next attempt -> 403 OTP_ATTEMPTS_EXCEEDED", async () => {
    const { state } = await liveState({ attempts: 4 });
    const { run } = fakeRunner(state);
    // 5th guess: counted (attempts 4 -> 5) but still the generic 400.
    await assert.rejects(
      () => verifySignupOtp({ userId: "user-1", code: "000000" }, { db: run }),
      (err: unknown) =>
        err instanceof SignupOtpError && err.status === 400,
    );
    assert.equal(state.otp?.attempts, 5);
    // 6th guess: exhausted -> 403, and the code is invalidated.
    await assert.rejects(
      () => verifySignupOtp({ userId: "user-1", code: "123456" }, { db: run }),
      (err: unknown) =>
        err instanceof SignupOtpError &&
        err.status === 403 &&
        err.code === "OTP_ATTEMPTS_EXCEEDED",
    );
    assert.equal(state.emailVerified, false);
  });

  it("concurrent exhaustion: increment matching 0 rows -> 403 OTP_ATTEMPTS_EXCEEDED", async () => {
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
      () => verifySignupOtp({ userId: "user-1", code: "000000" }, { db: run }),
      (err: unknown) =>
        err instanceof SignupOtpError &&
        err.status === 403 &&
        err.code === "OTP_ATTEMPTS_EXCEEDED",
    );
  });

  it("match -> consumes code, invalidates siblings, sets emailVerified, returns ok", async () => {
    const { state } = await liveState();
    const { run, queries } = fakeRunner(state);
    const result = await verifySignupOtp({ userId: "user-1", code: "123456" }, { db: run });
    assert.deepEqual(result, { ok: true });
    assert.equal(state.emailVerified, true);
    assert.ok(queries.some((q) => q.includes('update "user" set "emailVerified" = true')));
    assert.ok(queries.some((q) => q.includes("update otp_codes set consumed_at")));
    // Sibling invalidation targets the same user + purpose.
    assert.ok(
      queries.some(
        (q) =>
          q.includes("update otp_codes set consumed_at = now()") &&
          q.includes("purpose = 'signup_email'"),
      ),
      "sibling signup OTPs must be invalidated",
    );
  });

  it("no code at all -> 400 OTP_INVALID_OR_EXPIRED", async () => {
    const state = { otp: null, emailVerified: false };
    const { run } = fakeRunner(state);
    await assert.rejects(
      () => verifySignupOtp({ userId: "user-1", code: "123456" }, { db: run }),
      (err: unknown) =>
        err instanceof SignupOtpError &&
        err.status === 400 &&
        err.code === "OTP_INVALID_OR_EXPIRED",
    );
  });
});

describe("resendSignupOtp", () => {
  beforeEach(() => __resetRateLimitsForTests());

  function userDb(emailVerified: boolean): DbPort {
    return {
      query: async (text) => {
        if (text.includes("count(*)")) return [{ n: 0 }];
        if (text.includes('from "user"')) {
          return [{ id: "user-1", email: "student@example.com", email_verified: emailVerified }];
        }
        return [];
      },
    };
  }

  it("already verified -> no code sent, alreadyVerified: true", async () => {
    const sent: unknown[] = [];
    const { run } = recordingTx();
    const result = await resendSignupOtp("user-1", {
      email: fakeEmail(sent),
      db: userDb(true),
      tx: run,
      ip: "10.0.0.7",
    });
    assert.deepEqual(result, { ok: true, alreadyVerified: true });
    assert.equal(sent.length, 0);
  });

  it("unverified -> issues a fresh code", async () => {
    const sent: unknown[] = [];
    const { run } = recordingTx();
    const result = await resendSignupOtp("user-1", {
      email: fakeEmail(sent),
      db: userDb(false),
      tx: run,
      ip: "10.0.0.8",
    });
    assert.deepEqual(result, { ok: true, alreadyVerified: false });
    assert.equal(sent.length, 1);
  });

  it("unknown user -> generic 404 VERIFICATION_NOT_FOUND", async () => {
    const fakeDb: DbPort = { query: async () => [] };
    await assert.rejects(
      () => loadUserForSignupOtp("nobody", { db: fakeDb }),
      (err: unknown) =>
        err instanceof SignupOtpError &&
        err.status === 404 &&
        err.code === "VERIFICATION_NOT_FOUND",
    );
  });
});

describe("resolveUserByStatusToken", () => {
  it("unknown token -> 404 VERIFICATION_NOT_FOUND", async () => {
    const fakeDb: DbPort = { query: async () => [] };
    await assert.rejects(
      () => resolveUserByStatusToken(generateStatusToken(), { db: fakeDb }),
      (err: unknown) =>
        err instanceof SignupOtpError &&
        err.status === 404 &&
        err.code === "VERIFICATION_NOT_FOUND",
    );
  });

  it("expired token -> 404 VERIFICATION_NOT_FOUND", async () => {
    const token = generateStatusToken();
    const fakeDb: DbPort = {
      query: async (text) => {
        if (text.includes("from verification_status_tokens")) {
          return [
            {
              token_hash: hashStatusToken(token),
              verification_request_id: "req-1",
              expires_at: new Date(Date.now() - 1000),
              consumed_at: null,
            },
          ];
        }
        return [];
      },
    };
    await assert.rejects(
      () => resolveUserByStatusToken(token, { db: fakeDb }),
      (err: unknown) =>
        err instanceof SignupOtpError && err.status === 404,
    );
  });

  it("live token -> resolves the user via the verification request", async () => {
    const token = generateStatusToken();
    const fakeDb: DbPort = {
      query: async (text) => {
        if (text.includes("from verification_status_tokens")) {
          return [
            {
              token_hash: hashStatusToken(token),
              verification_request_id: "req-1",
              expires_at: new Date(Date.now() + 60 * 1000),
              consumed_at: null,
            },
          ];
        }
        if (text.includes("from verification_requests")) {
          return [{ user_id: "user-1" }];
        }
        if (text.includes('from "user"')) {
          return [{ id: "user-1", email: "student@example.com", email_verified: false }];
        }
        return [];
      },
    };
    const user = await resolveUserByStatusToken(token, { db: fakeDb });
    assert.deepEqual(user, {
      userId: "user-1",
      email: "student@example.com",
      emailVerified: false,
    });
  });
});

describe("auto-verify email gate (decideAndRecordVerification)", () => {
  const registration = {
    fullName: "Ayesha Rahman",
    studentId: "MU-123 456",
    department: "Computer Science and Engineering",
    batch: "2023",
  };

  function passingAnalysis(): GeminiAnalysis {
    return {
      front: {
        readable: true,
        studentId: "MU123456",
        fullName: "Ayesha Rahman",
        university: "Metropolitan University",
        department: "Computer Science and Engineering",
        batch: "2023",
        address: "Sylhet",
        validity: "2027-06-30",
        fieldConfidence: {
          studentId: 0.95,
          fullName: 0.93,
          university: 0.97,
          department: 0.9,
          batch: 0.85,
        },
      },
      back: {
        readable: true,
        university: "Metropolitan University",
        address: "Sylhet",
        validity: "2027-06-30",
        expired: false,
      },
      checks: {
        sameImageTwice: false,
        looksLikeIdCard: true,
        blankOrUnrelated: false,
        possibleManipulationSignals: [],
        manipulationConfidence: 0.05,
      },
      overallConfidence: 0.92,
      verdict: "AUTO_VERIFY",
      reasons: [],
    };
  }

  function fakeDb(emailVerified: boolean | undefined): {
    db: VerificationDb;
    queries: { text: string; params: unknown[] }[];
  } {
    const queries: { text: string; params: unknown[] }[] = [];
    const db: VerificationDb = {
      query: async (text, params = []) => {
        queries.push({ text, params });
        if (text.includes("from verification_requests")) {
          // Guard SELECT ... FOR UPDATE (+ the G1 emailVerified join).
          return [{ status: "pending_review", email_verified: emailVerified }];
        }
        if (text.includes("from student_profiles")) return [];
        return [];
      },
    };
    return { db, queries };
  }

  const input = () => ({
    verificationRequestId: "req-1",
    userId: "user-1",
    registration,
    gemini: passingAnalysis(),
    frontSha256: "a".repeat(64),
    backSha256: "b".repeat(64),
  });

  it("unverified email blocks auto-verify: manual_review + email_not_verified", async () => {
    const { db, queries } = fakeDb(false);
    const result = await decideAndRecordVerification(db, input());
    assert.equal(result.decision, "PENDING_REVIEW");
    assert.ok(result.reasons.includes("email_not_verified"));
    const requestUpdate = queries.find((q) =>
      q.text.includes("update verification_requests"),
    );
    assert.ok(requestUpdate);
    assert.equal(requestUpdate?.params[0], "manual_review");
    assert.match(String(requestUpdate?.params[1] ?? ""), /email_not_verified/);
    const profileUpdate = queries.find((q) =>
      q.text.includes("update student_profiles"),
    );
    assert.ok(profileUpdate);
    assert.equal(profileUpdate?.params[0], "pending_review");
  });

  it("verified email allows auto-verify: auto_verified + active", async () => {
    const { db, queries } = fakeDb(true);
    const result = await decideAndRecordVerification(db, input());
    assert.equal(result.decision, "AUTO_VERIFY");
    assert.deepEqual(result.reasons, []);
    const requestUpdate = queries.find((q) =>
      q.text.includes("update verification_requests"),
    );
    assert.equal(requestUpdate?.params[0], "auto_verified");
    const profileUpdate = queries.find((q) =>
      q.text.includes("update student_profiles"),
    );
    assert.equal(profileUpdate?.params[0], "active");
  });

  it("a hard mismatch stays rejected even when the email is unverified", async () => {
    const { db } = fakeDb(false);
    const mismatch = passingAnalysis();
    mismatch.front = { ...mismatch.front, studentId: "MU999999" };
    const result = await decideAndRecordVerification(db, {
      ...input(),
      gemini: mismatch,
    });
    assert.equal(result.decision, "HARD_MISMATCH");
    assert.ok(result.reasons.includes("student_id_mismatch"));
    assert.ok(!result.reasons.includes("email_not_verified"));
  });
});

describe("signup-otp.functions.ts wiring pins", () => {
  const src = readFileSync(new URL("./signup-otp.functions.ts", import.meta.url), "utf8");

  it("both ByToken and BySession variants exist for verify and resend", () => {
    for (const name of [
      "verifySignupOtpByToken",
      "verifySignupOtpBySession",
      "resendSignupOtpByToken",
      "resendSignupOtpBySession",
    ]) {
      assert.ok(src.includes(`export const ${name}`), `${name} missing`);
    }
  });

  it("verify handlers run the same-site check (token) and the OTP_VERIFY_IP_LIMIT preset", () => {
    assert.match(src, /assertSameSiteRequest/);
    assert.match(src, /OTP_VERIFY_IP_LIMIT/);
    assert.match(src, /signup-otp-verify:ip:/);
  });

  it("resend handlers pass the client IP through to the server layer", () => {
    assert.match(src, /getClientIp/);
    assert.match(src, /resendSignupOtp\(user\.userId|resendSignupOtp\(context\.userId/);
  });

  it("the token path resolves the user via the token's verification request", () => {
    assert.match(src, /resolveUserByStatusToken/);
  });
});

describe("registration.functions.ts — registration-issued OTP passes the client IP", () => {
  it("submitRegistration resolves the IP once and passes it to issueSignupOtp (per-IP bucket applies on the registration path too)", () => {
    // The handler resolves the IP once (rate limit) and hands it to the
    // submission core; the core (submit-registration.server.ts) passes
    // it through to issueSignupOtp. The OTP call moved with the core in
    // the 2026-11-29 registration-flow fix, so the assertion spans both
    // files — the chain (resolve once -> pass to core -> pass to OTP)
    // is what the per-IP bucket depends on.
    const fnSrc = readFileSync(
      new URL("./registration.functions.ts", import.meta.url),
      "utf8",
    );
    const start = fnSrc.indexOf("export const submitRegistration");
    assert.ok(start >= 0, "submitRegistration handler not found");
    const block = fnSrc.slice(start, fnSrc.indexOf("export const getVerificationStatusByToken"));
    // The IP is resolved before the registration limiter and reused for
    // the OTP issue — it must NOT be re-resolved (or dropped) between them.
    assert.match(block, /const ip = \(await rateLimit\.getClientIp\(\)\) \?\? "unknown"/);
    assert.match(block, /checkRateLimit\(\s*`registration:ip:\$\{ip\}`/);
    assert.match(block, /processRegistrationSubmission\(\s*\{[\s\S]*?ip,\s*\}/s);
    const coreSrc = readFileSync(
      new URL("./submit-registration.server.ts", import.meta.url),
      "utf8",
    );
    assert.match(coreSrc, /await issueSignupOtp\(\s*\{[^}]*userId: registered\.userId,[^}]*\},\s*\{ ip: input\.ip \},?\s*\)/s);
  });
});
