/**
 * Admin TOTP server flows (Q-006) — enrollment, verification,
 * replay, lockout, recovery codes, role isolation.
 *
 * Real PGLite (all migrations applied, incl. 0035) via an injected
 * DbPort. The test cipher key is generated fresh per run and never
 * leaves this file. Secrets and codes are asserted on, never logged.
 * The QR generator is faked except in one test, which uses the real
 * `qrcode` PNG path and asserts PNG magic bytes.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import { base32Decode, totpCode } from "./totp.ts";
import { TotpAesGcmCipher } from "./totp-crypto.ts";
import {
  beginTotpEnrollment,
  confirmTotpEnrollment,
  disableTotp,
  getAdminTotpState,
  TotpError,
  useAdminRecoveryCode,
  verifyAdminTotp,
  TOTP_PENDING_EXPIRY_MS,
  type TotpDeps,
  type TotpDbPort,
} from "./totp.server.ts";

let t: TestPglite;
const TEST_KEY = randomBytes(32).toString("base64");
const CIPHER = new TotpAesGcmCipher(TEST_KEY);
const ADMIN_USER = "u-totp-admin";
const ADMIN_EMAIL = "totp-admin@e2e-test.example";
const OTHER_USER = "u-totp-other";
const FIXED_NOW = 1_760_000_000_000;

function plainDb(): TotpDbPort {
  return {
    query: async (text, params = []) =>
      (await t.sql.query(text, params)) as Record<string, unknown>[],
  };
}

function tx<T>(fn: (db: TotpDbPort) => Promise<T>): Promise<T> {
  return t.pg.transaction(async (txc) => {
    const db: TotpDbPort = {
      query: async (text, params = []) =>
        (await txc.query(text, params)).rows as Record<string, unknown>[],
    };
    return fn(db);
  });
}

async function seed() {
  t = await createTestPglite();
  await t.sql.query(
    `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt") values
       ($1, 'TOTP Admin', $2, true, now(), now()),
       ($3, 'Other User', 'other@e2e-test.example', true, now(), now())`,
    [ADMIN_USER, ADMIN_EMAIL, OTHER_USER],
  );
  await t.sql.query(
    `insert into admin_roles (user_id, role, university, granted_by) values ($1, 'platform_admin', null, null)`,
    [ADMIN_USER],
  );
}

async function count(text: string, params: unknown[] = []): Promise<number> {
  return Number(((await t.sql.query(text, params))[0] as Record<string, unknown> | undefined)?.n ?? 0);
}

async function row(text: string, params: unknown[] = []): Promise<Record<string, unknown> | undefined> {
  return (await t.sql.query(text, params))[0] as Record<string, unknown> | undefined;
}

/** Deps with a fake QR (deterministic bytes) and a recording audit. */
function deps(over: Partial<TotpDeps> = {}): { d: TotpDeps; audits: { action: string }[] } {
  const audits: { action: string }[] = [];
  const d: TotpDeps = {
    db: plainDb(),
    tx,
    cipher: CIPHER,
    nowMs: () => FIXED_NOW,
    qrPng: async () => Buffer.from("fake-png-bytes"),
    audit: async (action) => {
      audits.push({ action });
    },
    isAdmin: async (userId) => userId === ADMIN_USER,
    ...over,
  };
  return { d, audits };
}

/** The plaintext secret of the admin's live row (decrypted with the test cipher). */
async function liveSecret(): Promise<string> {
  const r = await row(
    `select encrypted_secret from admin_totp_secrets where user_id = $1 and state in ('pending_enrollment','enrolled') limit 1`,
    [ADMIN_USER],
  );
  assert.ok(r, "a live TOTP secret must exist");
  return CIPHER.decrypt(String(r!.encrypted_secret));
}

async function enroll(): Promise<string[]> {
  const { d } = deps();
  await beginTotpEnrollment(ADMIN_USER, d);
  const secret = await liveSecret();
  const { recoveryCodes } = await confirmTotpEnrollment(
    ADMIN_USER,
    totpCode(base32Decode(secret)!, FIXED_NOW),
    d,
  );
  return recoveryCodes;
}

function assertTotpError(err: unknown, code: string, status: number): void {
  assert.ok(err instanceof TotpError, `expected TotpError, got ${err}`);
  assert.equal((err as TotpError).code, code);
  assert.equal((err as TotpError).status, status);
}

describe("TOTP enrollment", () => {
  beforeEach(seed);

  it("begin returns a QR PNG and never the raw secret or otpauth URI", async () => {
    const { d } = deps();
    const result = await beginTotpEnrollment(ADMIN_USER, d);
    assert.deepEqual(Object.keys(result).sort(), ["expiresAt", "qrPngBase64"]);
    assert.equal(result.qrPngBase64, Buffer.from("fake-png-bytes").toString("base64"));
    assert.equal(
      result.expiresAt,
      new Date(FIXED_NOW + TOTP_PENDING_EXPIRY_MS).toISOString(),
    );
    const secret = await liveSecret();
    const json = JSON.stringify(result);
    assert.ok(!json.includes(secret), "the response must not contain the raw secret");
    assert.ok(!json.includes("otpauth://"), "the response must not contain the otpauth URI");
    // The stored value is ciphertext, never the plaintext secret.
    const stored = await row(
      `select encrypted_secret from admin_totp_secrets where user_id = $1`,
      [ADMIN_USER],
    );
    assert.ok(!String(stored!.encrypted_secret).includes(secret));
    assert.equal((await getAdminTotpState(ADMIN_USER, d)).state, "pending_enrollment");
  });

  it("begin uses the real QR PNG path (PNG magic bytes)", async () => {
    const { d } = deps({ qrPng: undefined });
    const result = await beginTotpEnrollment(ADMIN_USER, d);
    const bytes = Buffer.from(result.qrPngBase64, "base64");
    assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  });

  it("re-begin while pending re-issues the SAME secret's QR", async () => {
    const { d } = deps();
    const first = await beginTotpEnrollment(ADMIN_USER, d);
    const second = await beginTotpEnrollment(ADMIN_USER, d);
    assert.equal(second.qrPngBase64, first.qrPngBase64);
    assert.equal(
      await count(`select count(*)::int as n from admin_totp_secrets where user_id = $1`, [ADMIN_USER]),
      1,
    );
  });

  it("confirm with a wrong code fails and stays pending", async () => {
    const { d } = deps();
    await beginTotpEnrollment(ADMIN_USER, d);
    let caught: unknown = null;
    try {
      await confirmTotpEnrollment(ADMIN_USER, "000000", d);
    } catch (err) {
      caught = err;
    }
    assertTotpError(caught, "TOTP_INVALID_CODE", 400);
    assert.equal((await getAdminTotpState(ADMIN_USER, d)).state, "pending_enrollment");
  });

  it("confirm with the right code enrolls and issues 10 single-use recovery codes (shown once)", async () => {
    const { d } = deps();
    await beginTotpEnrollment(ADMIN_USER, d);
    const secret = await liveSecret();
    const { recoveryCodes } = await confirmTotpEnrollment(
      ADMIN_USER,
      totpCode(base32Decode(secret)!, FIXED_NOW),
      d,
    );
    assert.equal(recoveryCodes.length, 10);
    assert.equal(new Set(recoveryCodes).size, 10);
    for (const code of recoveryCodes) assert.match(code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    assert.equal((await getAdminTotpState(ADMIN_USER, d)).state, "enrolled");
    // Hashed at rest: no stored hash equals a plaintext code.
    const stored = await t.sql.query(
      `select code_hash, code_salt from admin_totp_recovery_codes where user_id = $1`,
      [ADMIN_USER],
    );
    assert.equal(stored.length, 10);
    for (const code of recoveryCodes) {
      assert.ok(!stored.some((r) => String((r as Record<string, unknown>).code_hash) === code));
    }
    const audit = await row(
      `select action from audit_logs where action = 'admin.totp_enrolled' and target_user_id = $1`,
      [ADMIN_USER],
    );
    assert.ok(audit, "enrollment must be audited");
  });

  it("confirm again after enrollment fails (no pending enrollment)", async () => {
    const { d } = deps();
    await beginTotpEnrollment(ADMIN_USER, d);
    const secret = await liveSecret();
    await confirmTotpEnrollment(ADMIN_USER, totpCode(base32Decode(secret)!, FIXED_NOW), d);
    let caught: unknown = null;
    try {
      await confirmTotpEnrollment(ADMIN_USER, "123456", d);
    } catch (err) {
      caught = err;
    }
    assertTotpError(caught, "TOTP_NOT_PENDING", 400);
  });

  it("an expired pending enrollment is refused and a fresh one can start", async () => {
    const { d } = deps();
    await beginTotpEnrollment(ADMIN_USER, d);
    const expired = deps({ nowMs: () => FIXED_NOW + TOTP_PENDING_EXPIRY_MS + 1000 });
    let caught: unknown = null;
    try {
      await confirmTotpEnrollment(ADMIN_USER, "123456", expired.d);
    } catch (err) {
      caught = err;
    }
    assertTotpError(caught, "TOTP_ENROLLMENT_EXPIRED", 400);
    const again = await beginTotpEnrollment(ADMIN_USER, deps().d);
    assert.ok(again.qrPngBase64.length > 0);
  });

  it("a pending secret can never authenticate sign-in", async () => {
    const { d } = deps();
    await beginTotpEnrollment(ADMIN_USER, d);
    const result = await verifyAdminTotp(ADMIN_USER, "123456", d);
    assert.deepEqual(result, { required: false, ok: true });
  });

  it("non-admin cannot enroll (403)", async () => {
    const { d } = deps();
    let caught: unknown = null;
    try {
      await beginTotpEnrollment(OTHER_USER, d);
    } catch (err) {
      caught = err;
    }
    assertTotpError(caught, "FORBIDDEN", 403);
  });
});

describe("TOTP verification, replay, lockout, recovery codes", () => {
  beforeEach(seed);

  it("missing code while enrolled is TOTP_REQUIRED; a correct code verifies", async () => {
    const { d } = deps();
    const codes = await enroll();
    assert.equal(codes.length, 10);
    let caught: unknown = null;
    try {
      await verifyAdminTotp(ADMIN_USER, null, d);
    } catch (err) {
      caught = err;
    }
    assertTotpError(caught, "TOTP_REQUIRED", 401);
    // Sign-in happens a step later than the enrollment confirmation,
    // so its code is fresh (the confirmation code is single-use and
    // its step is already recorded as used).
    const later = deps({ nowMs: () => FIXED_NOW + 60_000 });
    const secret = await liveSecret();
    const ok = await verifyAdminTotp(
      ADMIN_USER,
      totpCode(base32Decode(secret)!, FIXED_NOW + 60_000),
      later.d,
    );
    assert.deepEqual(ok, { required: true, ok: true });
  });

  it("replaying the same code is refused", async () => {
    const { d } = deps();
    await enroll();
    const later = deps({ nowMs: () => FIXED_NOW + 60_000 });
    const secret = await liveSecret();
    const code = totpCode(base32Decode(secret)!, FIXED_NOW + 60_000);
    await verifyAdminTotp(ADMIN_USER, code, later.d);
    let caught: unknown = null;
    try {
      await verifyAdminTotp(ADMIN_USER, code, later.d);
    } catch (err) {
      caught = err;
    }
    assertTotpError(caught, "TOTP_REPLAY", 401);
  });

  it("5 wrong codes lock TOTP for 15 minutes; the lockout is audited", async () => {
    const { d, audits } = deps();
    await enroll();
    for (let i = 0; i < 4; i += 1) {
      let caught: unknown = null;
      try {
        await verifyAdminTotp(ADMIN_USER, "000000", d);
      } catch (err) {
        caught = err;
      }
      assertTotpError(caught, "TOTP_INVALID_CODE", 401);
    }
    let caught: unknown = null;
    try {
      await verifyAdminTotp(ADMIN_USER, "000000", d);
    } catch (err) {
      caught = err;
    }
    assertTotpError(caught, "TOTP_LOCKED", 403);
    assert.ok(audits.some((a) => a.action === "admin.totp_locked"));
    // Even the right code is refused while locked.
    const secret = await liveSecret();
    let locked: unknown = null;
    try {
      await verifyAdminTotp(ADMIN_USER, totpCode(base32Decode(secret)!, FIXED_NOW), d);
    } catch (err) {
      locked = err;
    }
    assertTotpError(locked, "TOTP_LOCKED", 403);
    // After the lockout window, the right code works again.
    const later = deps({ nowMs: () => FIXED_NOW + 16 * 60 * 1000 });
    const ok = await verifyAdminTotp(
      ADMIN_USER,
      totpCode(base32Decode(secret)!, FIXED_NOW + 16 * 60 * 1000),
      later.d,
    );
    assert.deepEqual(ok, { required: true, ok: true });
  });

  it("a recovery code works once and only once", async () => {
    const { d } = deps();
    const codes = await enroll();
    assert.equal(await useAdminRecoveryCode(ADMIN_USER, codes[0], d), true);
    assert.equal(await useAdminRecoveryCode(ADMIN_USER, codes[0], d), false);
    assert.equal(await useAdminRecoveryCode(ADMIN_USER, "AAAA-AAAA-AAAA", d), false);
    assert.equal(
      await count(
        `select count(*)::int as n from admin_totp_recovery_codes where user_id = $1 and consumed_at is not null`,
        [ADMIN_USER],
      ),
      1,
    );
  });

  it("disable revokes recovery codes and restores password-only sign-in", async () => {
    const { d, audits } = deps();
    const codes = await enroll();
    assert.equal(codes.length, 10);
    await disableTotp(ADMIN_USER, d);
    assert.equal((await getAdminTotpState(ADMIN_USER, d)).state, "disabled");
    assert.deepEqual(await verifyAdminTotp(ADMIN_USER, null, d), { required: false, ok: true });
    assert.equal(await useAdminRecoveryCode(ADMIN_USER, codes[0], d), false);
    // The disable audit goes through the injected audit seam (the
    // enrollment audit is written in-transaction instead — see
    // totp.server.ts); assert on the seam here.
    assert.ok(audits.some((a) => a.action === "admin.totp_disabled"), "disable must be audited");
  });

  it("an unenrolled admin signs in password-only (no TOTP required)", async () => {
    const { d } = deps();
    assert.deepEqual(await getAdminTotpState(ADMIN_USER, d), { state: "unenrolled", lockedUntil: null });
    assert.deepEqual(await verifyAdminTotp(ADMIN_USER, null, d), { required: false, ok: true });
  });
});
