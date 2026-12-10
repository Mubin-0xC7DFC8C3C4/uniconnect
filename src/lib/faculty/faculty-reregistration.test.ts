/**
 * Faculty re-registration OTP gate (Phase 2F: A13).
 *
 * The OTP gate mirrors the student flow (0021, H1): a rejected
 * faculty member requests a code for their email (always the same
 * generic message, SEC-29), verifies it (6-digit code, 10-min TTL,
 * 5 attempts, single-use) and receives a single-use 30-minute token.
 *
 * STOP — SCHEMA BLOCKER FOR THE SUBMIT (2026-12-08): the submit
 * half is NOT implemented in this stage. `fac_faculty_profiles.
 * user_id` is UNIQUE (migration 0015, `fac_faculty_profiles_
 * user_id_key`), verified empirically below — a NEW PENDING row on
 * the same user row is impossible without a migration, and no
 * migration was improvised. The last test in this file pins that
 * blocker so a future migration flips it loudly. The OTP gate in
 * this file needs no schema change (it reuses `otp_codes` purpose
 * `'reregistration'` + the generic `reregistration_tokens` table).
 *
 * Real PGLite (all migrations applied) via an injected transaction
 * runner. Synthetic data only; the real application c25b3803 is
 * never referenced. OTP codes are asserted on, never logged; tokens
 * are asserted on only via their hash at rest.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { hashPassword } from "better-auth/crypto";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import { hashReregistrationToken } from "../registration/register.server.ts";
import {
  __resetRateLimitsForTests,
  FACULTY_REREGISTRATION_GENERIC_MESSAGE,
  FacultyReregistrationError,
  isFacultyReRegistrationEligible,
  requestFacultyReregistrationOtp,
  verifyFacultyReregistrationOtp,
  type DbPort,
} from "./faculty-reregistration.server.ts";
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

const REJECTED_USER = "u-fac-rejected";
const REJECTED_EMAIL = "rejected-faculty@e2e-test.example";
const REJECTED_PROFILE = "fp-rejected";
const PENDING_USER = "u-fac-pending";
const APPROVED_USER = "u-fac-approved";
const SUSPENDED_USER = "u-fac-suspended";
const STUDENT_USER = "u-student";
const ADMIN_USER = "u-admin";

async function seed() {
  t = await createTestPglite();
  const sql = t.sql;
  await sql.query(
    `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values
       ($1, 'Rejected Faculty', $2, false, now(), now()),
       ($3, 'Pending Faculty', 'pending-faculty@e2e-test.example', false, now(), now()),
       ($4, 'Approved Faculty', 'approved-faculty@e2e-test.example', true, now(), now()),
       ($5, 'Suspended Faculty', 'suspended-faculty@e2e-test.example', true, now(), now()),
       ($6, 'Active Student', 'student@e2e-test.example', true, now(), now()),
       ($7, 'Platform Admin', 'admin@e2e-test.example', true, now(), now())`,
    [
      REJECTED_USER,
      REJECTED_EMAIL,
      PENDING_USER,
      APPROVED_USER,
      SUSPENDED_USER,
      STUDENT_USER,
      ADMIN_USER,
    ],
  );
  const oldHash = await hashPassword("OldFacultyPass1");
  await sql.query(
    `insert into "account" (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
       values ('acc-fac-rejected', $1, 'credential', $1, $2, now(), now())`,
    [REJECTED_USER, oldHash],
  );
  await sql.query(
    `insert into "session" (id, "expiresAt", token, "createdAt", "updatedAt", "userId")
       values ('ses-fac-rejected', now() + interval '1 day', 'tok-fac-rejected', now(), now(), $1)`,
    [REJECTED_USER],
  );
  await sql.query(
    `insert into fac_faculty_profiles (id, user_id, designation, department, phone, approval_status, review_reason, created_at, updated_at)
       values
       ($1, $2, 'Faculty', 'CSE', '01700000001', 'REJECTED', 'ID photo unreadable', now() - interval '1 day', now() - interval '1 day'),
       ('fp-pending', $3, 'Faculty', 'CSE', '01700000002', 'PENDING', null, now(), now()),
       ('fp-approved', $4, 'Faculty', 'CSE', '01700000003', 'APPROVED', null, now(), now()),
       ('fp-suspended', $5, 'Faculty', 'CSE', '01700000004', 'SUSPENDED', 'misconduct', now(), now())`,
    [REJECTED_PROFILE, REJECTED_USER, PENDING_USER, APPROVED_USER, SUSPENDED_USER],
  );
  await sql.query(
    `insert into fac_approval_history (id, faculty_profile_id, from_status, to_status, actor_user_id, reason, created_at)
       values
       ('fh-rejected-1', $1, null, 'PENDING', $2, 'Registered', now() - interval '2 days'),
       ('fh-rejected-2', $1, 'PENDING', 'REJECTED', $3, 'ID photo unreadable', now() - interval '1 day')`,
    [REJECTED_PROFILE, REJECTED_USER, ADMIN_USER],
  );
  await sql.query(
    `insert into student_profiles (user_id, full_name, phone, personal_email, student_id, status)
       values ($1, 'Active Student', '01700000009', 'student@e2e-test.example', '232115399', 'active')`,
    [STUDENT_USER],
  );
  await sql.query(
    `insert into admin_roles (user_id, role, university, granted_by)
       values ($1, 'platform_admin', null, null)`,
    [ADMIN_USER],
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
  const result = await requestFacultyReregistrationOtp(email, {
    email: fakeEmail(sent),
    db: plainDb(),
    tx,
    ip,
  });
  assert.equal(result.message, FACULTY_REREGISTRATION_GENERIC_MESSAGE);
  assert.equal(sent.length, 1, "a code must be sent to a rejected faculty email");
  const code = sent[0].text.match(/(\d{6})/)?.[1];
  assert.ok(code, "the captured email must carry a 6-digit code");
  return code as string;
}

/** Request a code for `email` that must NOT send anything (generic message only). */
async function requestCodeExpectSilent(email: string, ip = "10.9.9.2"): Promise<void> {
  const sent: EmailMessage[] = [];
  const result = await requestFacultyReregistrationOtp(email, {
    email: fakeEmail(sent),
    db: plainDb(),
    tx,
    ip,
  });
  assert.equal(result.message, FACULTY_REREGISTRATION_GENERIC_MESSAGE);
  assert.equal(sent.length, 0, `no email may be sent for ${email}`);
  assert.equal(
    await count(
      `select count(*)::int as n from otp_codes where identifier = $1 and purpose = 'reregistration' and consumed_at is null`,
      [email],
    ),
    0,
    `no OTP row may be created for ${email}`,
  );
}

function assertFacultyError(err: unknown, code: string, status: number): void {
  assert.ok(
    err instanceof FacultyReregistrationError,
    `expected FacultyReregistrationError, got ${err}`,
  );
  assert.equal((err as FacultyReregistrationError).code, code);
  assert.equal((err as FacultyReregistrationError).status, status);
}

describe("faculty re-registration OTP request step (A13)", () => {
  beforeEach(() => {
    __resetRateLimitsForTests();
    return seed();
  });

  it("rejected faculty email: generic message, one OTP row, one email sent", async () => {
    const sent: EmailMessage[] = [];
    const code = await requestCode(REJECTED_EMAIL, sent);
    assert.match(code, /^\d{6}$/);
    assert.equal(sent[0].to, REJECTED_EMAIL);
    assert.equal(sent[0].subject, "Your UniConnect re-registration code");
    assert.equal(
      await count(
        `select count(*)::int as n from otp_codes where identifier = $1 and purpose = 'reregistration' and consumed_at is null`,
        [REJECTED_EMAIL],
      ),
      1,
    );
  });

  it("unknown email: same generic message, no OTP row, no email (no oracle)", async () => {
    await requestCodeExpectSilent("nobody@e2e-test.example");
  });

  it("pending faculty: same generic message, no OTP row, no email", async () => {
    await requestCodeExpectSilent("pending-faculty@e2e-test.example");
  });

  it("approved faculty: same generic message, no OTP row, no email", async () => {
    await requestCodeExpectSilent("approved-faculty@e2e-test.example");
  });

  it("suspended faculty: same generic message, no OTP row, no email", async () => {
    await requestCodeExpectSilent("suspended-faculty@e2e-test.example");
  });

  it("student email: same generic message, no OTP row, no email", async () => {
    await requestCodeExpectSilent("student@e2e-test.example");
  });

  it("admin email: same generic message, no OTP row, no email", async () => {
    await requestCodeExpectSilent("admin@e2e-test.example");
  });

  it("no email provider: honest 503 EMAIL_NOT_CONFIGURED, never fake sent", async () => {
    let caught: unknown = null;
    try {
      await requestFacultyReregistrationOtp(REJECTED_EMAIL, {
        email: null,
        db: plainDb(),
        tx,
        ip: "10.9.9.3",
      });
    } catch (err) {
      caught = err;
    }
    assertFacultyError(caught, "EMAIL_NOT_CONFIGURED", 503);
    assert.equal(
      await count(
        `select count(*)::int as n from otp_codes where identifier = $1 and purpose = 'reregistration'`,
        [REJECTED_EMAIL],
      ),
      0,
    );
  });

  it("send failure: 503 EMAIL_SEND_FAILED and the unsent code is invalidated", async () => {
    let caught: unknown = null;
    try {
      await requestFacultyReregistrationOtp(REJECTED_EMAIL, {
        email: {
          send: async () => {
            throw new Error("SMTP down");
          },
        } as unknown as import("../email.server.ts").EmailAdapter,
        db: plainDb(),
        tx,
        ip: "10.9.9.4",
      });
    } catch (err) {
      caught = err;
    }
    assertFacultyError(caught, "EMAIL_SEND_FAILED", 503);
    assert.equal(
      await count(
        `select count(*)::int as n from otp_codes where identifier = $1 and purpose = 'reregistration' and consumed_at is null`,
        [REJECTED_EMAIL],
      ),
      0,
      "a never-delivered code must not stay live",
    );
  });

  it("second request inside the cooldown: 429 OTP_COOLDOWN", async () => {
    const sent: EmailMessage[] = [];
    await requestCode(REJECTED_EMAIL, sent, "10.9.9.5");
    let caught: unknown = null;
    try {
      await requestFacultyReregistrationOtp(REJECTED_EMAIL, {
        email: fakeEmail(sent),
        db: plainDb(),
        tx,
        ip: "10.9.9.5",
      });
    } catch (err) {
      caught = err;
    }
    assertFacultyError(caught, "OTP_COOLDOWN", 429);
  });
});

describe("faculty re-registration OTP verify step (A13)", () => {
  beforeEach(() => {
    __resetRateLimitsForTests();
    return seed();
  });

  it("wrong code: 400 OTP_INVALID_OR_EXPIRED and the attempt is counted", async () => {
    const sent: EmailMessage[] = [];
    await requestCode(REJECTED_EMAIL, sent);
    let caught: unknown = null;
    try {
      await verifyFacultyReregistrationOtp(REJECTED_EMAIL, "000000", {
        db: plainDb(),
        tx,
      });
    } catch (err) {
      caught = err;
    }
    assertFacultyError(caught, "OTP_INVALID_OR_EXPIRED", 400);
    assert.equal(
      Number(
        (
          await row(
            `select attempts from otp_codes where identifier = $1 and purpose = 'reregistration' order by created_at desc limit 1`,
            [REJECTED_EMAIL],
          )
        )?.attempts ?? -1,
      ),
      1,
    );
  });

  it("five wrong attempts: the 6th is 403 OTP_ATTEMPTS_EXCEEDED and the code is consumed", async () => {
    const sent: EmailMessage[] = [];
    await requestCode(REJECTED_EMAIL, sent);
    let last: unknown = null;
    // Five wrong guesses are each 400 (the 5th burns the last
    // attempt); the 6th sees attempts >= max_attempts and is 403 —
    // the same rule as the student flow.
    for (let i = 0; i < 6; i += 1) {
      try {
        await verifyFacultyReregistrationOtp(REJECTED_EMAIL, "000000", {
          db: plainDb(),
          tx,
        });
      } catch (err) {
        last = err;
      }
      if (i < 5) {
        assertFacultyError(last, "OTP_INVALID_OR_EXPIRED", 400);
      }
    }
    assertFacultyError(last, "OTP_ATTEMPTS_EXCEEDED", 403);
    assert.equal(
      await count(
        `select count(*)::int as n from otp_codes where identifier = $1 and purpose = 'reregistration' and consumed_at is null`,
        [REJECTED_EMAIL],
      ),
      0,
    );
  });

  it("correct code: token issued once; only its hash is stored; one live token", async () => {
    const sent: EmailMessage[] = [];
    const code = await requestCode(REJECTED_EMAIL, sent);
    const result = await verifyFacultyReregistrationOtp(REJECTED_EMAIL, code, {
      db: plainDb(),
      tx,
    });
    assert.equal(result.ok, true);
    assert.match(result.token, /^[A-Za-z0-9_-]{43}$/);
    const stored = await row(
      `select token_hash from reregistration_tokens where user_id = $1 and consumed_at is null`,
      [REJECTED_USER],
    );
    assert.ok(stored, "a live token row must exist");
    assert.equal(String(stored?.token_hash), hashReregistrationToken(result.token));
    assert.equal(
      await count(
        `select count(*)::int as n from reregistration_tokens where token_hash = $1`,
        [result.token],
      ),
      0,
      "the plaintext token must never be stored",
    );
    assert.equal(
      await count(
        `select count(*)::int as n from otp_codes where identifier = $1 and purpose = 'reregistration' and consumed_at is null`,
        [REJECTED_EMAIL],
      ),
      0,
      "the code is consumed on verify",
    );
  });

  it("same code twice: the second verify is 400 (single-use)", async () => {
    const sent: EmailMessage[] = [];
    const code = await requestCode(REJECTED_EMAIL, sent);
    await verifyFacultyReregistrationOtp(REJECTED_EMAIL, code, {
      db: plainDb(),
      tx,
    });
    let caught: unknown = null;
    try {
      await verifyFacultyReregistrationOtp(REJECTED_EMAIL, code, {
        db: plainDb(),
        tx,
      });
    } catch (err) {
      caught = err;
    }
    assertFacultyError(caught, "OTP_INVALID_OR_EXPIRED", 400);
  });

  it("verify after the account stops being eligible: 400, no token minted", async () => {
    const sent: EmailMessage[] = [];
    const code = await requestCode(REJECTED_EMAIL, sent);
    // The account is re-registered (simulated here by flipping the
    // profile to PENDING — the state a successful submit would leave
    // behind): the code issued while REJECTED must not mint a token.
    await t.sql.query(
      `update fac_faculty_profiles set approval_status = 'PENDING' where id = $1`,
      [REJECTED_PROFILE],
    );
    let caught: unknown = null;
    try {
      await verifyFacultyReregistrationOtp(REJECTED_EMAIL, code, {
        db: plainDb(),
        tx,
      });
    } catch (err) {
      caught = err;
    }
    assertFacultyError(caught, "OTP_INVALID_OR_EXPIRED", 400);
    assert.equal(
      await count(
        `select count(*)::int as n from reregistration_tokens where user_id = $1 and consumed_at is null`,
        [REJECTED_USER],
      ),
      0,
    );
  });

  it("eligibility helper: only the all-REJECTED faculty user qualifies", async () => {
    const db = plainDb();
    assert.equal(await isFacultyReRegistrationEligible(db, REJECTED_USER), true);
    assert.equal(await isFacultyReRegistrationEligible(db, PENDING_USER), false);
    assert.equal(await isFacultyReRegistrationEligible(db, APPROVED_USER), false);
    assert.equal(await isFacultyReRegistrationEligible(db, SUSPENDED_USER), false);
    assert.equal(await isFacultyReRegistrationEligible(db, STUDENT_USER), false);
    assert.equal(await isFacultyReRegistrationEligible(db, ADMIN_USER), false);
    assert.equal(await isFacultyReRegistrationEligible(db, "u-does-not-exist"), false);
  });
});

describe("faculty re-registration submit — SCHEMA BLOCKER (A13)", () => {
  beforeEach(() => {
    __resetRateLimitsForTests();
    return seed();
  });

  it("BLOCKED: a second fac_faculty_profiles row for the same user is refused by the UNIQUE constraint", async () => {
    // A13 as specified needs a NEW PENDING row on the same user row
    // with the old REJECTED row preserved. Migration 0015 declares
    // `user_id text not null unique` on fac_faculty_profiles, so the
    // insert below must fail — this test PINS the blocker. When the
    // owner authorizes the migration (drop the UNIQUE, add a partial
    // unique index for live applications only), this test MUST start
    // failing, and that failure is the signal to implement + test the
    // submit (`reregisterRejectedFaculty`: same user row, new PENDING
    // row, old REJECTED preserved, no host row/assignments carried,
    // generic 409 for other states).
    let caught: unknown = null;
    try {
      await t.sql.query(
        `insert into fac_faculty_profiles (id, user_id, designation, department, phone, approval_status, created_at, updated_at)
         values ('fp-second', $1, 'Faculty', 'CSE', null, 'PENDING', now(), now())`,
        [REJECTED_USER],
      );
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof Error, "the second row must be refused");
    assert.match(
      (caught as Error).message,
      /duplicate key value violates unique constraint "fac_faculty_profiles_user_id_key"/,
    );
    assert.equal(
      await count(
        `select count(*)::int as n from fac_faculty_profiles where user_id = $1`,
        [REJECTED_USER],
      ),
      1,
      "exactly the original REJECTED row survives",
    );
  });
});
