/**
 * Faculty re-registration OTP gate (Phase 2F: A13) + submit (P-10 / 0029).
 *
 * The OTP gate mirrors the student flow (0021, H1): a rejected
 * faculty member requests a code for their email (always the same
 * generic message, SEC-29), verifies it (6-digit code, 10-min TTL,
 * 5 attempts, single-use) and receives a single-use 30-minute token.
 *
 * SUBMIT (P-10 / 0029, 2026-12-11): migration 0029 dropped the
 * UNIQUE on `fac_faculty_profiles.user_id` and replaced it with the
 * partial unique index for live applications only, so the submit now
 * creates a NEW PENDING row on the same user row (old REJECTED row
 * preserved) and records the ledger attempt in the same transaction.
 * The old "SCHEMA BLOCKER" test that pinned the UNIQUE refusal was
 * removed when 0029 landed — a named, owner-authorized behaviour
 * change (P-10 plan), not a weakening: the refusal it pinned no
 * longer exists by design.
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
  FACULTY_DUPLICATE_REGISTRATION,
  FACULTY_DUPLICATE_REGISTRATION_MESSAGE,
  FACULTY_REREGISTRATION_GENERIC_MESSAGE,
  FacultyReregistrationError,
  isFacultyReRegistrationEligible,
  requestFacultyReregistrationOtp,
  submitFacultyReregistration,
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

/** Run the OTP step for the rejected faculty member and return the single-use token. */
async function obtainReregistrationToken(email: string): Promise<string> {
  const sent: EmailMessage[] = [];
  const code = await requestCode(email, sent, "10.9.9.7");
  const verified = await verifyFacultyReregistrationOtp(email, code, {
    db: plainDb(),
    tx,
  });
  assert.equal(verified.ok, true);
  assert.match(verified.token, /^[A-Za-z0-9_-]{43}$/);
  return verified.token;
}

function submitInput(overrides: Record<string, unknown> = {}): import("./faculty-reregistration.server.ts").SubmitFacultyReregistrationInput {
  return {
    email: REJECTED_EMAIL,
    token: "",
    fullName: "Rejected Faculty",
    designation: "Lecturer",
    department: "CSE",
    phone: "01700000001",
    password: "NewFacultyPass1",
    ...overrides,
  } as import("./faculty-reregistration.server.ts").SubmitFacultyReregistrationInput;
}

describe("faculty re-registration submit (P-10 / 0029)", () => {
  beforeEach(() => {
    __resetRateLimitsForTests();
    return seed();
  });

  it("submit creates a NEW PENDING row, preserves the REJECTED row, records attempt 1", async () => {
    const token = await obtainReregistrationToken(REJECTED_EMAIL);
    const result = await submitFacultyReregistration(
      submitInput({ token }),
      { db: plainDb(), tx },
    );
    assert.equal(result.approvalStatus, "PENDING");
    assert.equal(result.attemptNo, 1);
    assert.equal(result.attemptsRemaining, 2);
    assert.equal(result.userId, REJECTED_USER);
    // Two rows for the same user now exist: the live PENDING one and
    // the REJECTED history row. The old UNIQUE is gone by design.
    assert.equal(
      await count(`select count(*)::int as n from fac_faculty_profiles where user_id = $1`, [
        REJECTED_USER,
      ]),
      2,
    );
    const live = await row(
      `select approval_status from fac_faculty_profiles where user_id = $1
        order by (approval_status in ('PENDING','APPROVED','SUSPENDED')) desc, created_at desc limit 1`,
      [REJECTED_USER],
    );
    assert.equal(live?.approval_status, "PENDING");
    const history = await row(
      `select count(*)::int as n from fac_approval_history where faculty_profile_id = $1 and to_status = 'PENDING'`,
      [result.profileId],
    );
    assert.equal(history?.n, 1);
    // Ledger: exactly one attempt row, attempt 1, faculty kind.
    assert.equal(
      await count(
        `select count(*)::int as n from re_registration_attempts where user_id = $1 and applicant_kind = 'faculty' and attempt_no = 1`,
        [REJECTED_USER],
      ),
      1,
    );
    // Credential password replaced, sessions revoked, email unverified.
    const account = await row(
      `select password from "account" where "userId" = $1 and "providerId" = 'credential'`,
      [REJECTED_USER],
    );
    assert.notEqual(account?.password, undefined);
    assert.equal(
      await count(`select count(*)::int as n from "session" where "userId" = $1`, [REJECTED_USER]),
      0,
      "sessions must be revoked on re-registration",
    );
    const user = await row(`select "emailVerified" from "user" where id = $1`, [REJECTED_USER]);
    assert.equal(user?.emailVerified, false);
    const audit = await row(
      `select metadata from audit_logs where action = 'FACULTY_REREGISTERED' and target_user_id = $1`,
      [REJECTED_USER],
    );
    assert.ok(audit, "FACULTY_REREGISTERED audit row must exist");
    assert.equal(
      (audit?.metadata as { previousProfileId: string }).previousProfileId,
      REJECTED_PROFILE,
    );
  });

  it("submit stores an applicant-supplied routine short form (upper-cased) on the new row (Part 2)", async () => {
    const token = await obtainReregistrationToken(REJECTED_EMAIL);
    const result = await submitFacultyReregistration(
      submitInput({ token, shortForm: "sas" }),
      { db: plainDb(), tx },
    );
    const prof = await row(
      `select short_form from fac_faculty_profiles where id = $1`,
      [result.profileId],
    );
    assert.equal(prof?.short_form, "SAS");
  });

  it("submit refuses a malformed routine short form with 400 (Part 2)", async () => {
    const token = await obtainReregistrationToken(REJECTED_EMAIL);
    let caught: unknown = null;
    try {
      await submitFacultyReregistration(submitInput({ token, shortForm: "S" }), {
        db: plainDb(),
        tx,
      });
    } catch (err) {
      caught = err;
    }
    assertFacultyError(caught, "INVALID_INPUT", 400);
    assert.equal(
      await count(`select count(*)::int as n from fac_faculty_profiles where user_id = $1`, [
        REJECTED_USER,
      ]),
      1,
      "no new profile row on a refused submit",
    );
  });

  it("a second live row is refused while the first is PENDING (live-row index)", async () => {
    const token = await obtainReregistrationToken(REJECTED_EMAIL);
    await submitFacultyReregistration(submitInput({ token }), { db: plainDb(), tx });
    // A direct second live insert for the same user is refused by the
    // partial unique index — the backstop for the live-row rule.
    let caught: unknown = null;
    try {
      await t.sql.query(
        `insert into fac_faculty_profiles (id, user_id, designation, department, phone, approval_status, created_at, updated_at)
         values ('fp-third', $1, 'Faculty', 'CSE', null, 'APPROVED', now(), now())`,
        [REJECTED_USER],
      );
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof Error);
    assert.match((caught as Error).message, /uq_fac_faculty_profiles_live_user/);
  });

  it("bad token: generic 409 DUPLICATE_REGISTRATION, no new profile, nothing changed", async () => {
    let caught: unknown = null;
    try {
      await submitFacultyReregistration(submitInput({ token: "bogus-token" }), {
        db: plainDb(),
        tx,
      });
    } catch (err) {
      caught = err;
    }
    assertFacultyError(caught, FACULTY_DUPLICATE_REGISTRATION, 409);
    assert.equal((caught as FacultyReregistrationError).message, FACULTY_DUPLICATE_REGISTRATION_MESSAGE);
    assert.equal(
      await count(`select count(*)::int as n from fac_faculty_profiles where user_id = $1`, [
        REJECTED_USER,
      ]),
      1,
    );
  });

  it("cap reached (3 ledger attempts): 409 RE_REGISTRATION_LIMIT_REACHED, token NOT consumed", async () => {
    // Seed the ledger with attempts 1–3 (three prior re-registrations,
    // all rejected again) — the cap is enforced at submit time.
    await t.sql.query(
      `insert into re_registration_attempts (id, user_id, applicant_kind, attempt_no, created_at)
       values ('att-1', $1, 'faculty', 1, now()), ('att-2', $1, 'faculty', 2, now()), ('att-3', $1, 'faculty', 3, now())`,
      [REJECTED_USER],
    );
    const token = await obtainReregistrationToken(REJECTED_EMAIL);
    let caught: unknown = null;
    try {
      await submitFacultyReregistration(submitInput({ token }), { db: plainDb(), tx });
    } catch (err) {
      caught = err;
    }
    assertFacultyError(caught, "RE_REGISTRATION_LIMIT_REACHED", 409);
    assert.equal(
      await count(`select count(*)::int as n from fac_faculty_profiles where user_id = $1`, [
        REJECTED_USER,
      ]),
      1,
      "no new profile row on a cap-refused submit",
    );
    // The failed submit rolled the token consume back: the token is
    // still live, so an admin grant + retry can use it.
    assert.equal(
      await count(
        `select count(*)::int as n from reregistration_tokens where user_id = $1 and consumed_at is null`,
        [REJECTED_USER],
      ),
      1,
    );
  });

  it("admin grant of one extra attempt lets the 4th submit through (attempt 4)", async () => {
    const { grantExtraReRegistrationAttempt } = await import(
      "../registration/reregistration-ledger.server.ts"
    );
    await t.sql.query(
      `insert into re_registration_attempts (id, user_id, applicant_kind, attempt_no, created_at)
       values ('att-1', $1, 'faculty', 1, now()), ('att-2', $1, 'faculty', 2, now()), ('att-3', $1, 'faculty', 3, now())`,
      [REJECTED_USER],
    );
    const granted = await grantExtraReRegistrationAttempt(
      ADMIN_USER,
      { userId: REJECTED_USER, applicantKind: "faculty", reason: "ID was misread at first review" },
      { db: plainDb(), tx },
    );
    assert.equal(granted.attemptsRemaining, 1);
    const audit = await row(
      `select metadata from audit_logs where action = 're_registration.grant_extra_attempt' and target_user_id = $1`,
      [REJECTED_USER],
    );
    assert.ok(audit, "grant must be audited");
    const token = await obtainReregistrationToken(REJECTED_EMAIL);
    const result = await submitFacultyReregistration(submitInput({ token }), {
      db: plainDb(),
      tx,
    });
    assert.equal(result.attemptNo, 4);
    assert.equal(result.attemptsRemaining, 0);
  });

  it("non-admin cannot grant an extra attempt (403)", async () => {
    const { grantExtraReRegistrationAttempt } = await import(
      "../registration/reregistration-ledger.server.ts"
    );
    let caught: unknown = null;
    try {
      await grantExtraReRegistrationAttempt(
        REJECTED_USER,
        { userId: REJECTED_USER, applicantKind: "faculty", reason: "please" },
        { db: plainDb() },
      );
    } catch (err) {
      caught = err;
    }
    assert.ok(caught instanceof Error);
    assert.equal((caught as { status?: number }).status, 403);
  });
});
