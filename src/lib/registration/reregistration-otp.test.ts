/**
 * OTP-gated re-registration (0021, owner decision H1, 2026-12-02).
 *
 * Flow: a rejected applicant requests a code for their email
 * (`requestReregistrationOtp` — always the same generic message,
 * SEC-29), verifies it (`verifyReregistrationOtp` — 6-digit code,
 * 10-min TTL, 5 attempts, single-use) and receives a single-use
 * 30-minute token. The token flow is KEPT: a token presented with the
 * full re-registration submit is consumed atomically in the
 * re-registration transaction. BUT since the owner decision 2026-12-11
 * ~15:42 the token is no longer REQUIRED for the submit — the plain
 * registration form re-opens a rejected application without one, so
 * a missing/invalid/expired token no longer 409s for a rejected email
 * (it is ignored and the submit proceeds as a plain re-registration).
 * A token presented for a NON-rejected email still 409s with the
 * generic `DUPLICATE_REGISTRATION`.
 *
 * Real PGLite (all migrations applied, including 0021) via an injected
 * transaction runner. Synthetic data only; the real application
 * c25b3803 is never referenced. OTP codes are asserted on, never
 * logged; tokens are asserted on only via their hash at rest.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import {
  DUPLICATE_REGISTRATION,
  DUPLICATE_REGISTRATION_MESSAGE,
  consumeReregistrationToken,
  hashReregistrationToken,
  registerStudent,
  type DbPort,
  type RegisterStudentResult,
} from "./register.server.ts";
import {
  __resetRateLimitsForTests,
  REREGISTRATION_GENERIC_MESSAGE,
  ReregistrationOtpError,
  requestReregistrationOtp,
  verifyReregistrationOtp,
} from "./reregistration-otp.server.ts";
import type { EmailMessage } from "../email.server.ts";

let t: TestPglite;

/** Run `fn` inside one PGLite transaction (mirrors withTransaction). */
function tx<T>(fn: (db: DbPort) => Promise<T>): Promise<T> {
  return t.pg.transaction(async (txc) => {
    const db: DbPort = {
      query: async (text, params = []) =>
        (await txc.query(text, params)).rows as Record<string, unknown>[],
    };
    return fn(db);
  });
}

/** Plain (non-transactional) DbPort for the OTP request/verify steps. */
function plainDb(): DbPort {
  return {
    query: async (text, params = []) =>
      (await t.sql.query(text, params)) as Record<string, unknown>[],
  };
}

function runRegister(
  input: Record<string, unknown>,
): Promise<RegisterStudentResult> {
  return registerStudent(input, { db: tx });
}

/** Fake email adapter capturing sent messages (the OTP code is read back). */
function fakeEmail(sent: EmailMessage[]): {
  send: (m: EmailMessage) => Promise<{ messageId: string }>;
} {
  return {
    send: async (m: EmailMessage) => {
      sent.push(m);
      return { messageId: "test-1" };
    },
  };
}

const REJECTED_USER = "u-rejected";
const REJECTED_EMAIL = "rejected@e2e-test.example";
const REJECTED_REQUEST = "req-old-rejected";
const OLD_PASSWORD = "OldPassword123";

const PENDING_USER = "u-pending";
const APPROVED_USER = "u-approved";
const ACTIVE_USER = "u-active";
const SUSPENDED_USER = "u-suspended";
const MISMATCH_USER = "u-mismatch";

function baseInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    fullName: "Tahmid Anwar Mobin",
    studentId: "232-115-310",
    department: "CSE",
    batch: "60",
    phone: "01712345678",
    personalEmail: REJECTED_EMAIL,
    password: "NewPassword123",
    confirmPassword: "NewPassword123",
    ...overrides,
  };
}

async function seed() {
  t = await createTestPglite();
  const sql = t.sql;
  await sql.query(
    `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values
       ($1, 'Rejected Applicant', $2, false, now(), now()),
       ($3, 'Pending Applicant', 'pending@e2e-test.example', false, now(), now()),
       ($4, 'Approved Applicant', 'approved@e2e-test.example', false, now(), now()),
       ($5, 'Active Student', 'active@e2e-test.example', true, now(), now()),
       ($6, 'Suspended Student', 'suspended@e2e-test.example', true, now(), now()),
       ($7, 'Mismatch Applicant', 'mismatch@e2e-test.example', false, now(), now())`,
    [
      REJECTED_USER,
      REJECTED_EMAIL,
      PENDING_USER,
      APPROVED_USER,
      ACTIVE_USER,
      SUSPENDED_USER,
      MISMATCH_USER,
    ],
  );
  // Real scrypt hash for the rejected applicant's OLD password, so the
  // gate tests can prove it is unchanged by a refused re-registration
  // and replaced by a successful one.
  const oldHash = await hashPassword(OLD_PASSWORD);
  await sql.query(
    `insert into "account" (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
       values ('acc-rejected', $1, 'credential', $1, $2, now(), now())`,
    [REJECTED_USER, oldHash],
  );
  await sql.query(
    `insert into "session" (id, "expiresAt", token, "createdAt", "updatedAt", "userId")
       values ('ses-rejected', now() + interval '1 day', 'tok-rejected', now(), now(), $1)`,
    [REJECTED_USER],
  );
  await sql.query(
    `insert into student_profiles (user_id, full_name, phone, personal_email, student_id, status, rejection_reason)
       values
       ($1, 'Rejected Applicant', '01700000001', $2, '232115310', 'rejected', 'a network errror'),
       ($3, 'Pending Applicant', '01700000002', 'pending@e2e-test.example', '232115311', 'pending_review', null),
       ($4, 'Approved Applicant', '01700000003', 'approved@e2e-test.example', '232115312', 'pending_review', null),
       ($5, 'Active Student', '01700000004', 'active@e2e-test.example', '232115313', 'active', null),
       ($6, 'Suspended Student', '01700000005', 'suspended@e2e-test.example', '232115314', 'suspended', null),
       ($7, 'Mismatch Applicant', '01700000006', 'mismatch@e2e-test.example', '232115315', 'rejected', null)`,
    [
      REJECTED_USER,
      REJECTED_EMAIL,
      PENDING_USER,
      APPROVED_USER,
      ACTIVE_USER,
      SUSPENDED_USER,
      MISMATCH_USER,
    ],
  );
  await sql.query(
    `insert into verification_requests (id, user_id, status, decision_reason, submitted_at, decided_at)
       values
       ($1, $2, 'rejected', 'a network errror', now() - interval '2 days', now() - interval '1 day'),
       ('req-pending', $3, 'pending_review', null, now(), null),
       ('req-approved', $4, 'pending_email_verification', null, now(), null),
       ('req-active', $5, 'approved', null, now(), null),
       ('req-suspended', $6, 'approved', null, now(), null),
       ('req-mismatch', $7, 'approved', null, now(), null)`,
    [REJECTED_REQUEST, REJECTED_USER, PENDING_USER, APPROVED_USER, ACTIVE_USER, SUSPENDED_USER, MISMATCH_USER],
  );
}

async function row(
  text: string,
  params: unknown[] = [],
): Promise<Record<string, unknown> | undefined> {
  return (await t.sql.query(text, params))[0];
}

async function count(text: string, params: unknown[] = []): Promise<number> {
  return Number((await row(text, params))?.n ?? 0);
}

/** Request a code for `email` and return the captured 6-digit code. */
async function requestCode(
  email: string,
  sent: EmailMessage[],
  ip = "10.9.9.1",
): Promise<string> {
  const result = await requestReregistrationOtp(email, {
    email: fakeEmail(sent),
    db: plainDb(),
    tx,
    ip,
  });
  assert.equal(result.message, REREGISTRATION_GENERIC_MESSAGE);
  assert.equal(sent.length, 1, "a code must be sent to a rejected email");
  const code = sent[0].text.match(/(\d{6})/)?.[1];
  assert.ok(code, "the captured email must carry a 6-digit code");
  return code as string;
}

function assertReregistrationError(
  err: unknown,
  code: string,
  status: number,
): boolean {
  assert.equal((err as { code: string }).code, code);
  assert.equal((err as { status: number }).status, status);
  return true;
}

describe("re-registration OTP request step (0021)", () => {
  beforeEach(() => {
    __resetRateLimitsForTests();
    return seed();
  });

  it("rejected email: generic message, one OTP row, one email sent", async () => {
    const sent: EmailMessage[] = [];
    const code = await requestCode(REJECTED_EMAIL, sent);
    assert.match(code, /^\d{6}$/);
    assert.equal(sent[0].to, REJECTED_EMAIL);
    assert.equal(
      await count(
        `select count(*)::int as n from otp_codes where identifier = $1 and purpose = 'reregistration' and consumed_at is null`,
        [REJECTED_EMAIL],
      ),
      1,
    );
    await t.pg.close();
  });

  it("unknown email: same generic message, no OTP row, no email (SEC-29)", async () => {
    const sent: EmailMessage[] = [];
    const result = await requestReregistrationOtp("nobody@e2e-test.example", {
      email: fakeEmail(sent),
      db: plainDb(),
      tx,
      ip: "10.9.9.2",
    });
    assert.equal(result.message, REREGISTRATION_GENERIC_MESSAGE);
    assert.equal(sent.length, 0);
    assert.equal(
      await count(
        `select count(*)::int as n from otp_codes where identifier = $1 and purpose = 'reregistration'`,
        ["nobody@e2e-test.example"],
      ),
      0,
    );
    await t.pg.close();
  });

  it("pending / approved / active / suspended emails: same generic message, no code", async () => {
    for (const email of [
      "pending@e2e-test.example",
      "approved@e2e-test.example",
      "active@e2e-test.example",
      "suspended@e2e-test.example",
    ]) {
      const sent: EmailMessage[] = [];
      const result = await requestReregistrationOtp(email, {
        email: fakeEmail(sent),
        db: plainDb(),
        tx,
        ip: "10.9.9.3",
      });
      assert.equal(result.message, REREGISTRATION_GENERIC_MESSAGE);
      assert.equal(sent.length, 0, `no code may be sent to ${email}`);
    }
    // No re-registration OTP row exists for any of them.
    assert.equal(
      await count(
        `select count(*)::int as n from otp_codes where purpose = 'reregistration'`,
      ),
      0,
    );
    await t.pg.close();
  });

  it("profile rejected but latest request NOT rejected: generic message, no code", async () => {
    const sent: EmailMessage[] = [];
    const result = await requestReregistrationOtp("mismatch@e2e-test.example", {
      email: fakeEmail(sent),
      db: plainDb(),
      tx,
      ip: "10.9.9.4",
    });
    assert.equal(result.message, REREGISTRATION_GENERIC_MESSAGE);
    assert.equal(sent.length, 0);
    await t.pg.close();
  });

  it("no email provider: honest 503 EMAIL_NOT_CONFIGURED, never fake 'sent'", async () => {
    await assert.rejects(
      () =>
        requestReregistrationOtp(REJECTED_EMAIL, {
          email: null,
          db: plainDb(),
          tx,
          ip: "10.9.9.5",
        }),
      (err: unknown) =>
        assertReregistrationError(err, "EMAIL_NOT_CONFIGURED", 503),
    );
    await t.pg.close();
  });

  it("60 s cooldown: an immediate second request is 429 OTP_COOLDOWN", async () => {
    const sent: EmailMessage[] = [];
    await requestCode(REJECTED_EMAIL, sent);
    await assert.rejects(
      () =>
        requestReregistrationOtp(REJECTED_EMAIL, {
          email: fakeEmail(sent),
          db: plainDb(),
          tx,
          ip: "10.9.9.1",
        }),
      (err: unknown) => assertReregistrationError(err, "OTP_COOLDOWN", 429),
    );
    await t.pg.close();
  });

  it("hourly cap: 5 codes in the last hour -> 429 OTP_RATE_LIMITED", async () => {
    for (let i = 0; i < 5; i += 1) {
      await t.sql.query(
        `insert into otp_codes (id, user_id, identifier, channel, purpose, code_hash, code_salt, expires_at)
         values ($1, $2, $3, 'email', 'reregistration', 'aa', 'bb', now() + interval '10 minutes')`,
        [`otp-cap-${i}`, REJECTED_USER, REJECTED_EMAIL],
      );
    }
    const sent: EmailMessage[] = [];
    await assert.rejects(
      () =>
        requestReregistrationOtp(REJECTED_EMAIL, {
          email: fakeEmail(sent),
          db: plainDb(),
          tx,
          ip: "10.9.9.6",
        }),
      (err: unknown) => assertReregistrationError(err, "OTP_RATE_LIMITED", 429),
    );
    assert.equal(sent.length, 0);
    await t.pg.close();
  });

  it("send failure: 503 EMAIL_SEND_FAILED and the row is invalidated", async () => {
    const failingEmail = {
      send: async (): Promise<{ messageId: string }> => {
        throw new Error("provider down");
      },
    };
    await assert.rejects(
      () =>
        requestReregistrationOtp(REJECTED_EMAIL, {
          email: failingEmail,
          db: plainDb(),
          tx,
          ip: "10.9.9.7",
        }),
      (err: unknown) => assertReregistrationError(err, "EMAIL_SEND_FAILED", 503),
    );
    // The never-delivered code must not stay live.
    assert.equal(
      await count(
        `select count(*)::int as n from otp_codes where identifier = $1 and purpose = 'reregistration' and consumed_at is null`,
        [REJECTED_EMAIL],
      ),
      0,
    );
    await t.pg.close();
  });
});

describe("re-registration OTP verify step (0021)", () => {
  beforeEach(() => {
    __resetRateLimitsForTests();
    return seed();
  });

  it("wrong code: 400 OTP_INVALID_OR_EXPIRED and attempts increments", async () => {
    const sent: EmailMessage[] = [];
    const code = await requestCode(REJECTED_EMAIL, sent);
    const wrong = code === "000000" ? "000001" : "000000";
    await assert.rejects(
      () => verifyReregistrationOtp(REJECTED_EMAIL, wrong, { db: plainDb(), tx }),
      (err: unknown) => assertReregistrationError(err, "OTP_INVALID_OR_EXPIRED", 400),
    );
    const otp = await row(
      `select attempts from otp_codes where identifier = $1 and purpose = 'reregistration'`,
      [REJECTED_EMAIL],
    );
    assert.equal(Number(otp?.attempts ?? -1), 1);
    await t.pg.close();
  });

  it("expired code: 400 OTP_INVALID_OR_EXPIRED (same as wrong)", async () => {
    const sent: EmailMessage[] = [];
    const code = await requestCode(REJECTED_EMAIL, sent);
    await t.sql.query(
      `update otp_codes set expires_at = now() - interval '1 minute'
        where identifier = $1 and purpose = 'reregistration'`,
      [REJECTED_EMAIL],
    );
    await assert.rejects(
      () => verifyReregistrationOtp(REJECTED_EMAIL, code, { db: plainDb(), tx }),
      (err: unknown) => assertReregistrationError(err, "OTP_INVALID_OR_EXPIRED", 400),
    );
    await t.pg.close();
  });

  it("5 wrong attempts: the 6th is 403 OTP_ATTEMPTS_EXCEEDED and the code is consumed", async () => {
    const sent: EmailMessage[] = [];
    const code = await requestCode(REJECTED_EMAIL, sent);
    const wrong = code === "000000" ? "000001" : "000000";
    for (let i = 0; i < 5; i += 1) {
      await assert.rejects(
        () => verifyReregistrationOtp(REJECTED_EMAIL, wrong, { db: plainDb(), tx }),
        (err: unknown) => assertReregistrationError(err, "OTP_INVALID_OR_EXPIRED", 400),
      );
    }
    await assert.rejects(
      () => verifyReregistrationOtp(REJECTED_EMAIL, wrong, { db: plainDb(), tx }),
      (err: unknown) => assertReregistrationError(err, "OTP_ATTEMPTS_EXCEEDED", 403),
    );
    // Even the CORRECT code is now refused: the code was invalidated on
    // exhaustion, so it reads as invalid-or-expired (same as wrong).
    await assert.rejects(
      () => verifyReregistrationOtp(REJECTED_EMAIL, code, { db: plainDb(), tx }),
      (err: unknown) => assertReregistrationError(err, "OTP_INVALID_OR_EXPIRED", 400),
    );
    await t.pg.close();
  });

  it("happy path: token returned, hash only at rest, OTP consumed", async () => {
    const sent: EmailMessage[] = [];
    const code = await requestCode(REJECTED_EMAIL, sent);
    const result = await verifyReregistrationOtp(REJECTED_EMAIL, code, {
      db: plainDb(),
      tx,
    });
    assert.equal(result.ok, true);
    assert.match(result.token, /^[A-Za-z0-9_-]{43}$/);
    const tokenRow = await row(
      `select token_hash, user_id, identifier, expires_at, consumed_at
         from reregistration_tokens where user_id = $1`,
      [REJECTED_USER],
    );
    assert.ok(tokenRow, "a token row must exist");
    // Only the hash is stored: the plaintext token never appears in the row.
    assert.equal(tokenRow?.token_hash, hashReregistrationToken(result.token));
    assert.notEqual(tokenRow?.token_hash, result.token);
    assert.equal(tokenRow?.identifier, REJECTED_EMAIL);
    assert.equal(tokenRow?.consumed_at, null);
    const expires = new Date(String(tokenRow?.expires_at)).getTime();
    assert.ok(expires > Date.now() && expires <= Date.now() + 31 * 60 * 1000);
    // The OTP is consumed; no live re-registration OTP remains.
    assert.equal(
      await count(
        `select count(*)::int as n from otp_codes where identifier = $1 and purpose = 'reregistration' and consumed_at is null`,
        [REJECTED_EMAIL],
      ),
      0,
    );
    await t.pg.close();
  });

  it("a verified code cannot verify twice (single-use OTP)", async () => {
    const sent: EmailMessage[] = [];
    const code = await requestCode(REJECTED_EMAIL, sent);
    await verifyReregistrationOtp(REJECTED_EMAIL, code, { db: plainDb(), tx });
    await assert.rejects(
      () => verifyReregistrationOtp(REJECTED_EMAIL, code, { db: plainDb(), tx }),
      (err: unknown) => assertReregistrationError(err, "OTP_INVALID_OR_EXPIRED", 400),
    );
    await t.pg.close();
  });

  it("state changed since the code was issued: no token is minted", async () => {
    const sent: EmailMessage[] = [];
    const code = await requestCode(REJECTED_EMAIL, sent);
    // Simulate the account being re-opened by another path: profile and
    // latest request are no longer 'rejected'.
    await t.sql.query(
      `update student_profiles set status = 'pending_review' where user_id = $1`,
      [REJECTED_USER],
    );
    await t.sql.query(
      `update verification_requests set status = 'pending_review' where id = $1`,
      [REJECTED_REQUEST],
    );
    await assert.rejects(
      () => verifyReregistrationOtp(REJECTED_EMAIL, code, { db: plainDb(), tx }),
      (err: unknown) => assertReregistrationError(err, "OTP_INVALID_OR_EXPIRED", 400),
    );
    assert.equal(
      await count(
        `select count(*)::int as n from reregistration_tokens where user_id = $1`,
        [REJECTED_USER],
      ),
      0,
    );
    await t.pg.close();
  });

  it("a second verification consumes the old token: at most one live token per user", async () => {
    const sent1: EmailMessage[] = [];
    const code1 = await requestCode(REJECTED_EMAIL, sent1);
    const first = await verifyReregistrationOtp(REJECTED_EMAIL, code1, {
      db: plainDb(),
      tx,
    });
    __resetRateLimitsForTests();
    const sent2: EmailMessage[] = [];
    const code2 = await requestCode(REJECTED_EMAIL, sent2, "10.9.9.8");
    const second = await verifyReregistrationOtp(REJECTED_EMAIL, code2, {
      db: plainDb(),
      tx,
    });
    assert.notEqual(second.token, first.token);
    const firstRow = await row(
      `select consumed_at from reregistration_tokens where token_hash = $1`,
      [hashReregistrationToken(first.token)],
    );
    assert.notEqual(firstRow?.consumed_at, null, "the old token must be consumed");
    assert.equal(
      await count(
        `select count(*)::int as n from reregistration_tokens where user_id = $1 and consumed_at is null`,
        [REJECTED_USER],
      ),
      1,
    );
    await t.pg.close();
  });

  it("token is single-use at the consume site: first consume true, second false", async () => {
    const sent: EmailMessage[] = [];
    const code = await requestCode(REJECTED_EMAIL, sent);
    const { token } = await verifyReregistrationOtp(REJECTED_EMAIL, code, {
      db: plainDb(),
      tx,
    });
    await tx(async (db) => {
      assert.equal(await consumeReregistrationToken(db, token, REJECTED_USER), true);
      assert.equal(await consumeReregistrationToken(db, token, REJECTED_USER), false);
    });
    await t.pg.close();
  });
});

describe("re-registration submit gate (0021)", () => {
  beforeEach(() => {
    __resetRateLimitsForTests();
    return seed();
  });

  async function obtainToken(): Promise<string> {
    const sent: EmailMessage[] = [];
    const code = await requestCode(REJECTED_EMAIL, sent);
    const { token } = await verifyReregistrationOtp(REJECTED_EMAIL, code, {
      db: plainDb(),
      tx,
    });
    return token;
  }

  it("no token: the plain form re-opens the rejected application (owner decision 2026-12-11)", async () => {
    // Before 2026-12-11 this 409'd with DUPLICATE_REGISTRATION — the
    // live bug: a rejected student could never re-apply from the plain
    // form. The submit now succeeds with no token at all.
    const result = await runRegister(baseInput());
    assert.equal(result.status, "pending_review");
    assert.equal(result.userId, REJECTED_USER);
    assert.equal(result.reRegistered, true);
    assert.notEqual(result.verificationRequestId, REJECTED_REQUEST);
    const after = await row(
      `select password from "account" where "userId" = $1 and "providerId" = 'credential'`,
      [REJECTED_USER],
    );
    assert.equal(
      await verifyPassword({
        password: "NewPassword123",
        hash: String(after?.password),
      }),
      true,
    );
    assert.equal(
      await verifyPassword({
        password: OLD_PASSWORD,
        hash: String(after?.password),
      }),
      false,
    );
    assert.equal(
      await count(
        `select count(*)::int as n from verification_requests where user_id = $1`,
        [REJECTED_USER],
      ),
      2,
    );
    // The old request stays rejected; the session is revoked.
    assert.equal(
      (await row(`select status from verification_requests where id = $1`, [REJECTED_REQUEST]))?.status,
      "rejected",
    );
    assert.equal(
      await count(`select count(*)::int as n from "session" where "userId" = $1`, [REJECTED_USER]),
      0,
    );
    await t.pg.close();
  });

  it("garbage / expired / unissued tokens no longer block a rejected email; a token for a PENDING email still 409s", async () => {
    // Expired token, seeded directly (30 minutes ago).
    await t.sql.query(
      `insert into reregistration_tokens (token_hash, user_id, identifier, expires_at)
       values ($1, $2, $3, now() - interval '1 minute')`,
      [hashReregistrationToken("expired-token-plaintext"), REJECTED_USER, REJECTED_EMAIL],
    );
    // Before 2026-12-11 each of these 409'd; now the submit proceeds
    // as a plain re-registration (the bad token is ignored). Only the
    // first succeeds — after it the application is pending, so the
    // state is reset between attempts.
    for (const badToken of [
      "not-a-real-token",
      "expired-token-plaintext",
      // Well-formed but never issued (43-char base64url, no row).
      "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    ]) {
      const result = await runRegister(baseInput({ reregistrationToken: badToken }));
      assert.equal(result.status, "pending_review");
      assert.equal(result.reRegistered, true);
      await t.sql.query(
        `update student_profiles set status = 'rejected', rejection_reason = 'a network errror' where user_id = $1`,
        [REJECTED_USER],
      );
      await t.sql.query(
        `update verification_requests set status = 'rejected' where id = $1`,
        [result.verificationRequestId],
      );
    }
    // The password was replaced by the plain re-registrations above.
    const account = await row(
      `select password from "account" where "userId" = $1 and "providerId" = 'credential'`,
      [REJECTED_USER],
    );
    assert.equal(
      await verifyPassword({
        password: "NewPassword123",
        hash: String(account?.password),
      }),
      true,
    );
    // A token minted for the REJECTED user, presented for a PENDING
    // email, must still 409 (bound to its user — and a pending email
    // never re-opens).
    const token = await obtainToken();
    await assert.rejects(
      () =>
        runRegister(
          baseInput({
            personalEmail: "pending@e2e-test.example",
            studentId: "232-115-311",
            reregistrationToken: token,
          }),
        ),
      (err: unknown) => {
        assert.equal((err as { code: string }).code, DUPLICATE_REGISTRATION);
        return true;
      },
    );
    await t.pg.close();
  });

  it("happy path with a valid token: new password works, old password fails, token consumed", async () => {
    const token = await obtainToken();
    const result = await runRegister(baseInput({ reregistrationToken: token }));
    assert.equal(result.status, "pending_review");
    assert.equal(result.userId, REJECTED_USER);
    assert.equal(result.reRegistered, true);
    const account = await row(
      `select password from "account" where "userId" = $1 and "providerId" = 'credential'`,
      [REJECTED_USER],
    );
    assert.equal(
      await verifyPassword({
        password: "NewPassword123",
        hash: String(account?.password),
      }),
      true,
    );
    assert.equal(
      await verifyPassword({
        password: OLD_PASSWORD,
        hash: String(account?.password),
      }),
      false,
    );
    const tokenRow = await row(
      `select consumed_at from reregistration_tokens where user_id = $1`,
      [REJECTED_USER],
    );
    assert.notEqual(tokenRow?.consumed_at, null, "the token must be consumed");
    // The consumed token cannot re-register again (and the account is
    // pending now, so the state rule would refuse it anyway).
    await assert.rejects(
      () => runRegister(baseInput({ reregistrationToken: token })),
      (err: unknown) => {
        assert.equal((err as { code: string }).code, DUPLICATE_REGISTRATION);
        return true;
      },
    );
    await t.pg.close();
  });

  it("pending / approved-awaiting-activation / active / suspended emails still 409", async () => {
    const cases: { email: string; studentId: string }[] = [
      { email: "pending@e2e-test.example", studentId: "232-115-311" },
      { email: "approved@e2e-test.example", studentId: "232-115-312" },
      { email: "active@e2e-test.example", studentId: "232-115-313" },
      { email: "suspended@e2e-test.example", studentId: "232-115-314" },
    ];
    for (const c of cases) {
      await assert.rejects(
        () =>
          runRegister(
            baseInput({
              personalEmail: c.email,
              studentId: c.studentId,
              fullName: "Someone Else",
            }),
          ),
        (err: unknown) => {
          assert.equal((err as { code: string }).code, DUPLICATE_REGISTRATION);
          assert.equal((err as { status: number }).status, 409);
          assert.equal((err as Error).message, DUPLICATE_REGISTRATION_MESSAGE);
          return true;
        },
      );
    }
    await t.pg.close();
  });
});
