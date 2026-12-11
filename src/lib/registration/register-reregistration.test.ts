/**
 * Re-registration after rejection (0020, owner brief 2026-11-30 §3;
 * OTP-GATED by 0021, owner decision H1, 2026-12-02 — the token gate
 * for the SUBMIT step SUPERSEDED 2026-12-11 ~15:42 by owner decision:
 * the plain registration form re-opens a rejected application WITHOUT
 * a token. The `?reregister=1` link flow is kept: a token presented
 * with the submit is still consumed atomically when valid).
 *
 * A rejected applicant may re-register with the same email and student
 * ID — from the plain form or, with a valid token, from the link flow.
 * The application re-opens on the SAME "user" row (profile updated in
 * place, new verification_requests row, credential password replaced,
 * sessions revoked, old activation tokens/sessions + live activation
 * OTPs consumed, audit row `registration.reregistered`). The rejected
 * request, its reviews, its audit rows and its ID documents are all
 * preserved — history is never deleted.
 *
 * A rejected email is the ONLY email that re-opens: every other taken
 * email still 409s with the exact generic `DUPLICATE_REGISTRATION`
 * (SEC-29): pending, approved-awaiting-activation, active, suspended,
 * and a profile-rejected row whose latest request is NOT rejected.
 * The 3-attempt ledger cap still applies; a plain-form submit that
 * hits it gets the generic duplicate (SEC-29), while a token-backed
 * submit gets the specific `RE_REGISTRATION_LIMIT_REACHED`.
 *
 * Real PGLite (all migrations applied, including 0020 + 0021) via an
 * injected transaction runner — the same transaction semantics
 * production uses. Synthetic data only; the real application c25b3803
 * is never referenced. The owner case it models is student ID
 * 232-115-310, reused by the same applicant.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { verifyPassword } from "better-auth/crypto";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import {
  DUPLICATE_REGISTRATION,
  DUPLICATE_REGISTRATION_MESSAGE,
  hashReregistrationToken,
  registerStudent,
  type DbPort,
  type RegisterStudentResult,
} from "./register.server.ts";
import {
  __resetRateLimitsForTests as resetReregistrationOtpLimits,
  requestReregistrationOtp,
  verifyReregistrationOtp,
} from "./reregistration-otp.server.ts";
import {
  ACTIVATION_LINK_INVALID,
  hashActivationToken,
  openActivationLink,
} from "./activation.server.ts";
import { RE_REGISTRATION_LIMIT_REACHED } from "./reregistration-ledger.server.ts";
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

function runRegister(
  input: Record<string, unknown>,
): Promise<RegisterStudentResult> {
  return registerStudent(input, { db: tx });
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

/**
 * Run the OTP step for the rejected applicant and return the single-use
 * re-registration token: request the code, read it back from the
 * captured email, verify it. The code is asserted on, never logged.
 */
async function obtainReregistrationToken(email: string): Promise<string> {
  const sent: EmailMessage[] = [];
  const requested = await requestReregistrationOtp(email, {
    email: fakeEmail(sent),
    db: plainDb(),
    tx,
    ip: "10.9.9.1",
  });
  assert.equal(
    requested.message,
    "If this email has a rejected application, a code was sent.",
  );
  assert.equal(sent.length, 1, "a code must be sent to a rejected email");
  const code = sent[0].text.match(/(\d{6})/)?.[1];
  assert.ok(code, "the captured email must carry a 6-digit code");
  const verified = await verifyReregistrationOtp(email, code as string, {
    db: plainDb(),
    tx,
  });
  assert.equal(verified.ok, true);
  assert.match(verified.token, /^[A-Za-z0-9_-]{43}$/);
  return verified.token;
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
const OTHER_USER = "u-other";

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
       ($7, 'Mismatch Applicant', 'mismatch@e2e-test.example', false, now(), now()),
       ($8, 'Other Student', 'other@e2e-test.example', false, now(), now())`,
    [
      REJECTED_USER,
      REJECTED_EMAIL,
      PENDING_USER,
      APPROVED_USER,
      ACTIVE_USER,
      SUSPENDED_USER,
      MISMATCH_USER,
      OTHER_USER,
    ],
  );
  // The rejected applicant's credential (placeholder hash — replaced on
  // re-registration) + a live session + live activation artefacts left
  // over from the old application.
  await sql.query(
    `insert into "account" (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
       values ('acc-rejected', $1, 'credential', $1, 'old-placeholder-hash', now(), now())`,
    [REJECTED_USER],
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
       ($7, 'Mismatch Applicant', '01700000006', 'mismatch@e2e-test.example', '232115315', 'rejected', null),
       ($8, 'Other Student', '01700000007', 'other@e2e-test.example', '232115316', 'pending_review', null)`,
    [
      REJECTED_USER,
      REJECTED_EMAIL,
      PENDING_USER,
      APPROVED_USER,
      ACTIVE_USER,
      SUSPENDED_USER,
      MISMATCH_USER,
      OTHER_USER,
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
  // Live activation artefacts for the rejected user: a token, a session
  // and an activation OTP, all unconsumed. Re-registration must consume
  // them (never delete them).
  await sql.query(
    `insert into activation_tokens (token_hash, verification_request_id, user_id, expires_at)
       values ('tok-old', $1, $2, now() + interval '7 days')`,
    [REJECTED_REQUEST, REJECTED_USER],
  );
  await sql.query(
    `insert into activation_sessions (session_token_hash, verification_request_id, user_id, activation_token_hash, expires_at)
       values ('ses-old', $1, $2, 'tok-old', now() + interval '60 minutes')`,
    [REJECTED_REQUEST, REJECTED_USER],
  );
  await sql.query(
    `insert into otp_codes (id, user_id, identifier, channel, purpose, code_hash, code_salt, expires_at)
       values ('otp-old', $1, $2, 'email', 'activation', 'aa', 'bb', now() + interval '10 minutes')`,
    [REJECTED_USER, REJECTED_EMAIL],
  );
  // Academic core (Phase 2F): re-registration must re-collect
  // Batch/Section onto the NEW request row, validated server-side.
  // exec (not query): multiple statements in one call.
  await t.pg.exec(
    `insert into departments(id, name, code) values ('d1','CSE','CSE');
     insert into programs(id, department_id, name, code) values ('p1','d1','BSc CSE','BSC-CSE');
     insert into batches(id, program_id, batch_no, name) values ('b60','p1',60,'60th');
     insert into sections(id, batch_id, name) values ('s60a','b60','A')`,
  );
}

async function row(
  text: string,
  params: unknown[] = [],
): Promise<Record<string, unknown> | undefined> {
  return (await t.sql.query(text, params))[0];
}

describe("re-registration after rejection (0020 + OTP gate 0021)", () => {
  beforeEach(() => {
    resetReregistrationOtpLimits();
    return seed();
  });

  it("re-registers the same email + own student ID on the same user row (with a valid token)", async () => {
    const reregToken = await obtainReregistrationToken(REJECTED_EMAIL);
    const result = await runRegister(baseInput({ reregistrationToken: reregToken }));
    assert.equal(result.status, "pending_review");
    assert.equal(result.userId, REJECTED_USER);
    assert.equal(result.reRegistered, true);
    assert.notEqual(result.verificationRequestId, REJECTED_REQUEST);

    // Profile updated in place, back to pending_review, reason cleared.
    const profile = await row(
      `select full_name, phone, personal_email, student_id, status, rejection_reason, activated_at
         from student_profiles where user_id = $1`,
      [REJECTED_USER],
    );
    assert.equal(profile?.full_name, "Tahmid Anwar Mobin");
    assert.equal(profile?.phone, "01712345678");
    assert.equal(profile?.personal_email, REJECTED_EMAIL);
    assert.equal(profile?.student_id, "232115310");
    assert.equal(profile?.status, "pending_review");
    assert.equal(profile?.rejection_reason, null);
    assert.equal(profile?.activated_at, null);

    // Old request stays rejected; exactly one NEW pending request exists.
    const requests = await t.sql.query(
      `select id, status from verification_requests where user_id = $1 order by submitted_at asc`,
      [REJECTED_USER],
    );
    assert.equal(requests.length, 2);
    assert.equal(requests[0].id, REJECTED_REQUEST);
    assert.equal(requests[0].status, "rejected");
    assert.equal(requests[1].id, result.verificationRequestId);
    assert.equal(requests[1].status, "pending_review");

    // Email still unverified; name refreshed on the user row.
    const user = await row(
      `select name, "emailVerified" from "user" where id = $1`,
      [REJECTED_USER],
    );
    assert.equal(user?.name, "Tahmid Anwar Mobin");
    assert.equal(user?.emailVerified, false);

    // Credential password replaced: the NEW password verifies, the old
    // placeholder is gone.
    const account = await row(
      `select password from "account" where "userId" = $1 and "providerId" = 'credential'`,
      [REJECTED_USER],
    );
    assert.notEqual(account?.password, "old-placeholder-hash");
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

    // Sessions revoked; live activation artefacts consumed, not deleted.
    assert.equal(
      (await t.sql.query(`select count(*)::int as n from "session" where "userId" = $1`, [REJECTED_USER]))[0].n,
      0,
    );
    const token = await row(`select consumed_at from activation_tokens where token_hash = 'tok-old'`);
    assert.notEqual(token?.consumed_at, null);
    const session = await row(
      `select consumed_at from activation_sessions where session_token_hash = 'ses-old'`,
    );
    assert.notEqual(session?.consumed_at, null);
    const otp = await row(`select consumed_at from otp_codes where id = 'otp-old'`);
    assert.notEqual(otp?.consumed_at, null);

    // The token was consumed by the re-registration (never deleted).
    const tokenRow = await row(
      `select consumed_at from reregistration_tokens where user_id = $1`,
      [REJECTED_USER],
    );
    assert.notEqual(tokenRow?.consumed_at, null);

    // Audit row records the re-registration + previous request id.
    const audit = await row(
      `select action, metadata from audit_logs where target_user_id = $1 and action = 'registration.reregistered'`,
      [REJECTED_USER],
    );
    assert.ok(audit, "registration.reregistered audit row must exist");
    const meta = audit?.metadata as Record<string, unknown>;
    assert.equal(meta.previousRequestId, REJECTED_REQUEST);
    assert.equal(meta.verificationRequestId, result.verificationRequestId);
    assert.equal(meta.studentId, "232115310");

    await t.pg.close();
  });

  it("re-registration re-collects Batch/Section onto the NEW request row (Phase 2F)", async () => {
    const reregToken = await obtainReregistrationToken(REJECTED_EMAIL);
    const result = await runRegister(
      baseInput({
        reregistrationToken: reregToken,
        departmentId: "d1",
        batchId: "b60",
        sectionId: "s60a",
      }),
    );
    assert.equal(result.reRegistered, true);
    const req = await row(
      `select academic_selection from verification_requests where id = $1`,
      [result.verificationRequestId],
    );
    const sel = req?.academic_selection as Record<string, unknown>;
    assert.equal(sel?.departmentId, "d1");
    assert.equal(sel?.batchId, "b60");
    assert.equal(sel?.sectionId, "s60a");
    assert.equal(sel?.departmentName, "CSE");
    assert.equal(sel?.batchNo, 60);
    assert.equal(sel?.batchName, "60th");
    assert.equal(sel?.sectionName, "A");
    // The OLD rejected request keeps its (empty) selection — history
    // is never rewritten by a re-registration.
    const old = await row(
      `select academic_selection from verification_requests where id = $1`,
      [REJECTED_REQUEST],
    );
    assert.deepEqual(old?.academic_selection, {});
    await t.pg.close();
  });

  it("plain-form re-registration WITHOUT a token re-opens the rejected application (owner decision 2026-12-11)", async () => {
    // This is the live bug: the plain form 409'd for a rejected email
    // because the OTP-gated token was mandatory. The submit now
    // succeeds with no token at all — same user row, new pending
    // request, password replaced, sessions revoked, old activation
    // artefacts consumed, audit row written.
    const result = await runRegister(baseInput());
    assert.equal(result.status, "pending_review");
    assert.equal(result.userId, REJECTED_USER);
    assert.equal(result.reRegistered, true);
    assert.notEqual(result.verificationRequestId, REJECTED_REQUEST);

    const profile = await row(
      `select status, rejection_reason from student_profiles where user_id = $1`,
      [REJECTED_USER],
    );
    assert.equal(profile?.status, "pending_review");
    assert.equal(profile?.rejection_reason, null);
    const requests = await t.sql.query(
      `select id, status from verification_requests where user_id = $1 order by submitted_at asc`,
      [REJECTED_USER],
    );
    assert.equal(requests.length, 2);
    assert.equal(requests[0].id, REJECTED_REQUEST);
    assert.equal(requests[0].status, "rejected");
    assert.equal(requests[1].id, result.verificationRequestId);
    assert.equal(requests[1].status, "pending_review");
    const user = await row(
      `select "emailVerified" from "user" where id = $1`,
      [REJECTED_USER],
    );
    assert.equal(user?.emailVerified, false, "re-registration never verifies the email by itself");
    const account = await row(
      `select password from "account" where "userId" = $1 and "providerId" = 'credential'`,
      [REJECTED_USER],
    );
    assert.equal(
      await verifyPassword({ password: "NewPassword123", hash: String(account?.password) }),
      true,
    );
    assert.equal(
      (await t.sql.query(`select count(*)::int as n from "session" where "userId" = $1`, [REJECTED_USER]))[0].n,
      0,
    );
    const token = await row(`select consumed_at from activation_tokens where token_hash = 'tok-old'`);
    assert.notEqual(token?.consumed_at, null);
    const otp = await row(`select consumed_at from otp_codes where id = 'otp-old'`);
    assert.notEqual(otp?.consumed_at, null);
    const audit = await row(
      `select action, metadata from audit_logs where target_user_id = $1 and action = 'registration.reregistered'`,
      [REJECTED_USER],
    );
    assert.ok(audit, "registration.reregistered audit row must exist");
    assert.equal((audit?.metadata as Record<string, unknown>).previousRequestId, REJECTED_REQUEST);
    // No re-registration token was presented, so none was consumed.
    assert.equal(
      (await t.sql.query(`select count(*)::int as n from reregistration_tokens where user_id = $1`, [REJECTED_USER]))[0].n,
      0,
    );
    await t.pg.close();
  });

  it("a garbage / expired token no longer blocks the plain-form re-registration", async () => {
    // Expired token, seeded directly (expired 1 minute ago).
    await t.sql.query(
      `insert into reregistration_tokens (token_hash, user_id, identifier, expires_at)
       values ($1, $2, $3, now() - interval '1 minute')`,
      [hashReregistrationToken("expired-token-plaintext"), REJECTED_USER, REJECTED_EMAIL],
    );
    for (const badToken of [
      "not-a-real-token",
      "expired-token-plaintext",
      "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    ]) {
      // Each attempt re-registers... only the FIRST can succeed (the
      // second finds a pending application and 409s), so seed a fresh
      // rejected state per attempt by resetting the profile/request.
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
    await t.pg.close();
  });

  it("an old activation link cannot open after re-registration (scenario 9)", async () => {
    // A live activation link minted for the OLD application: the seed
    // already holds one live token row for the old request ('tok-old'
    // — a placeholder hash); re-hash it to a token whose plaintext
    // this test knows, so the link can actually be opened. The
    // one-live-token-per-request index forbids inserting a second
    // live row for the same request, and the seeded session row
    // references the token hash by FK — so the seeded session row is
    // removed first (synthetic seed data, this test's DB only).
    const oldLinkToken = "old-link-plaintext-token-0123456789abcdef";
    await t.sql.query(`delete from activation_sessions where session_token_hash = 'ses-old'`);
    await t.sql.query(
      `update activation_tokens set token_hash = $1 where token_hash = 'tok-old'`,
      [hashActivationToken(oldLinkToken)],
    );
    const result = await runRegister(baseInput());
    assert.equal(result.reRegistered, true);
    const tokenRow = await row(
      `select consumed_at from activation_tokens where token_hash = $1`,
      [hashActivationToken(oldLinkToken)],
    );
    assert.notEqual(tokenRow?.consumed_at, null, "the old link must be consumed by re-registration");
    await assert.rejects(
      () => openActivationLink(oldLinkToken, { db: plainDb(), tx }),
      (err: unknown) => {
        assert.equal((err as { code: string }).code, ACTIVATION_LINK_INVALID);
        return true;
      },
    );
    await t.pg.close();
  });

  it("cap reached: plain-form submit gets the generic duplicate; token-backed submit gets RE_REGISTRATION_LIMIT_REACHED", async () => {
    // Three ledger attempts already consumed (the owner cap: 3 new
    // attempts after the original registration).
    await t.sql.query(
      `insert into re_registration_attempts (user_id, applicant_kind, attempt_no, verification_request_id)
       values ($1, 'student', 1, $2), ($1, 'student', 2, $2), ($1, 'student', 3, $2)`,
      [REJECTED_USER, REJECTED_REQUEST],
    );
    // Plain form: the cap refusal must NOT name re-registration
    // (SEC-29 — an anonymous caller must not learn the email is a
    // rejected applicant who exhausted their attempts).
    await assert.rejects(() => runRegister(baseInput()), (err: unknown) => {
      assert.equal((err as { code: string }).code, DUPLICATE_REGISTRATION);
      assert.equal((err as { status: number }).status, 409);
      assert.equal((err as Error).message, DUPLICATE_REGISTRATION_MESSAGE);
      return true;
    });
    // Token-backed (inbox proven): the specific cap error is returned.
    const token = await obtainReregistrationToken(REJECTED_EMAIL);
    await assert.rejects(
      () => runRegister(baseInput({ reregistrationToken: token })),
      (err: unknown) => {
        assert.equal((err as { code: string }).code, RE_REGISTRATION_LIMIT_REACHED);
        assert.equal((err as { status: number }).status, 409);
        return true;
      },
    );
    // Nothing changed: still one rejected request, profile rejected.
    assert.equal(
      (await t.sql.query(`select count(*)::int as n from verification_requests where user_id = $1`, [REJECTED_USER]))[0].n,
      1,
    );
    const profile = await row(
      `select status from student_profiles where user_id = $1`,
      [REJECTED_USER],
    );
    assert.equal(profile?.status, "rejected");
    await t.pg.close();
  });

  it("a second re-registration while the new application is pending 409s", async () => {
    const token = await obtainReregistrationToken(REJECTED_EMAIL);
    await runRegister(baseInput({ reregistrationToken: token }));
    await assert.rejects(() => runRegister(baseInput()), (err: unknown) => {
      assert.equal((err as { code: string }).code, DUPLICATE_REGISTRATION);
      assert.equal((err as { status: number }).status, 409);
      assert.equal((err as Error).message, DUPLICATE_REGISTRATION_MESSAGE);
      return true;
    });
    await t.pg.close();
  });

  it("re-registering with ANOTHER user's student ID 409s and changes nothing (token NOT burned)", async () => {
    const token = await obtainReregistrationToken(REJECTED_EMAIL);
    await assert.rejects(
      () =>
        runRegister(
          baseInput({
            studentId: "232-115-316",
            phone: "01799999999",
            reregistrationToken: token,
          }),
        ),
      (err: unknown) => {
        assert.equal((err as { code: string }).code, DUPLICATE_REGISTRATION);
        assert.equal((err as { status: number }).status, 409);
        return true;
      },
    );
    // Atomic: the rejected profile/request are untouched, no new request.
    const profile = await row(
      `select status, rejection_reason from student_profiles where user_id = $1`,
      [REJECTED_USER],
    );
    assert.equal(profile?.status, "rejected");
    assert.equal(profile?.rejection_reason, "a network errror");
    assert.equal(
      (await t.sql.query(`select count(*)::int as n from verification_requests where user_id = $1`, [REJECTED_USER]))[0].n,
      1,
    );
    // The failed re-registration rolled the token consume back: the
    // SAME token is still live and can be used for a retry.
    const liveToken = await row(
      `select token_hash from reregistration_tokens where user_id = $1 and consumed_at is null and expires_at > now()`,
      [REJECTED_USER],
    );
    assert.ok(liveToken, "the token must survive a failed re-registration");
    const retry = await runRegister(baseInput({ reregistrationToken: token }));
    assert.equal(retry.status, "pending_review");
    assert.equal(retry.reRegistered, true);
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

  it("profile rejected but latest request NOT rejected 409s (both must be rejected)", async () => {
    await assert.rejects(
      () =>
        runRegister(
          baseInput({
            personalEmail: "mismatch@e2e-test.example",
            studentId: "232-115-315",
          }),
        ),
      (err: unknown) => {
        assert.equal((err as { code: string }).code, DUPLICATE_REGISTRATION);
        return true;
      },
    );
    await t.pg.close();
  });

  it("re-registration is indistinguishable in shape from a fresh registration (SEC-29)", async () => {
    const token = await obtainReregistrationToken(REJECTED_EMAIL);
    const result = await runRegister(baseInput({ reregistrationToken: token }));
    assert.deepEqual(Object.keys(result).sort(), [
      "reRegistered",
      "status",
      "userId",
      "verificationRequestId",
    ]);
    // The outward submission result never carries the flag — see
    // registration-ordering.test.ts — so an anonymous caller cannot
    // tell a re-registration from a fresh one by shape either.
    await t.pg.close();
  });
});
