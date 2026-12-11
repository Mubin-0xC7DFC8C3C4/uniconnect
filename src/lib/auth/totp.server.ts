/**
 * Admin TOTP — enrollment, verification, recovery codes, disable (Q-006).
 *
 * Implements proposal D1–D8 (proposal-totp-secure-design-q006-2026-12-10.md):
 *
 * - D1 (library): the Better Auth `two-factor` plugin was EVALUATED
 *   first and NOT adopted — it encrypts the TOTP secret with the
 *   Better Auth secret itself (`secretConfig`), which violates D3
 *   (dedicated env-held key, never the Better Auth secret), and its
 *   flow is generic (all users, trust-device cookies), not
 *   admin-only. Verification here is custom RFC 6238 (`./totp.ts`)
 *   over custom storage (migration 0035).
 * - D2: separate `admin_totp_secrets` table (user_id,
 *   encrypted_secret, state, ...). Never a column on `admin_roles`
 *   or `"user"`, never in a session.
 * - D3: AES-256-GCM at rest (`./totp-crypto.ts`), key from the
 *   dedicated env secret `TOTP_ENCRYPTION_KEY`.
 * - D5: enrollment state machine — `unenrolled` → `pending_enrollment`
 *   (secret issued, not yet verified, 24 h expiry) → `enrolled` →
 *   `disabled` (admin action, audited). State is a first-class
 *   column, never inferred from "a secret row exists". Sign-in
 *   refuses TOTP when state is not `enrolled`; a `pending` secret
 *   can never authenticate.
 * - D6: ±1-step window; replay protection (`last_used_step` — a code
 *   whose step is <= the last accepted step is refused); 5 failed
 *   attempts then a 15-minute lockout (mirrors the OTP 5-attempt
 *   pattern); failures audited; a wrong code is never distinguished
 *   from a wrong password at the sign-in boundary (the admin
 *   sign-in plugin returns the generic invalid-credentials error).
 *   No code or secret is ever logged.
 * - D7: 10 single-use scrypt-hashed recovery codes, generated
 *   exactly once at enrollment, shown once, revocable. Loss of both
 *   authenticator and recovery codes = Q-008 offline procedure,
 *   never a self-service reset.
 * - D8: session unchanged for v1 (7-day sliding session). TOTP is
 *   required on every NEW admin login once enrolled, not during a
 *   valid session. Enrollment is optional until the owner sets a
 *   cutover date — until then an unenrolled admin signs in
 *   password-only, unchanged.
 *
 * Q-008 precondition: TOTP must not be usable until the offline
 * lockout-recovery procedure exists. It does: `docs/ADMIN_LOCKOUT_RECOVERY.md`
 * + `scripts/admin-recovery.mjs` (owner-executed, audited, no public
 * endpoint). Enrollment is refused while `TOTP_ENCRYPTION_KEY` is
 * unset (fail closed).
 *
 * Rate limiting beyond the 5-attempt lockout: the admin sign-in
 * endpoint itself is the only caller, and the lockout is per-admin
 * (DB-backed, survives restarts), unlike the in-process OTP maps.
 */
import { randomBytes, randomUUID } from "node:crypto";
import * as QRCode from "qrcode";
import { hashOtpCode, verifyOtpCode } from "../otp.server.ts";
import {
  buildOtpAuthUri,
  generateTotpSecret,
  verifyTotpCode,
  TOTP_STEP_SECONDS,
} from "./totp.ts";
import { getTotpCipher, type TotpAesGcmCipher } from "./totp-crypto.ts";

export const TOTP_PENDING_EXPIRY_MS = 24 * 60 * 60 * 1000;
export const TOTP_MAX_FAILED_ATTEMPTS = 5;
export const TOTP_LOCKOUT_MS = 15 * 60 * 1000;
export const TOTP_RECOVERY_CODE_COUNT = 10;

export type TotpState = "unenrolled" | "pending_enrollment" | "enrolled" | "disabled";

export class TotpError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "TotpError";
    this.code = code;
    this.status = status;
  }
}

export type TotpDbPort = {
  query: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
};

export type TotpDeps = {
  db?: TotpDbPort;
  /** Injectable transaction runner (tests). Defaults to running on `db` directly. */
  tx?: <T>(fn: (db: TotpDbPort) => Promise<T>) => Promise<T>;
  cipher?: TotpAesGcmCipher;
  nowMs?: () => number;
  qrPng?: (uri: string) => Promise<Buffer>;
  audit?: (action: string, userId: string, metadata: Record<string, unknown>) => Promise<void>;
  isAdmin?: (userId: string) => Promise<boolean>;
};

function toInt(value: unknown): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
}

async function resolveDb(deps: TotpDeps): Promise<TotpDbPort> {
  if (deps.db) return deps.db;
  const { getSql } = await import("../db.ts");
  const sql = await getSql();
  return { query: async (text, params = []) => sql.query(text, params) };
}

async function defaultAudit(
  db: TotpDbPort,
  action: string,
  userId: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  await db.query(
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
     values ($1, $2, $3, 'user', $4, $5::jsonb, now())`,
    [userId, action, userId, userId, JSON.stringify(metadata)],
  );
}

async function defaultIsAdmin(db: TotpDbPort, userId: string): Promise<boolean> {
  const rows = await db.query(
    `select user_id from admin_roles where user_id = $1 and role = 'platform_admin' limit 1`,
    [userId],
  );
  return rows.length > 0;
}

async function requirePlatformAdmin(deps: TotpDeps, db: TotpDbPort, userId: string): Promise<void> {
  const isAdmin = deps.isAdmin ?? ((id: string) => defaultIsAdmin(db, id));
  if (!(await isAdmin(userId))) {
    throw new TotpError("FORBIDDEN", 403, "Only the platform admin can use TOTP.");
  }
}

type TotpRow = {
  id: string;
  encrypted_secret: string;
  state: string;
  expires_at: string | null;
  last_used_step: number | null;
  failed_attempts: number;
  locked_until: string | null;
};

/** The live (pending or enrolled) secret row for an admin, if any. */
async function loadLiveSecret(db: TotpDbPort, userId: string): Promise<TotpRow | null> {
  const rows = await db.query(
    `select id, encrypted_secret, state, expires_at, last_used_step, failed_attempts, locked_until
       from admin_totp_secrets
      where user_id = $1 and state in ('pending_enrollment', 'enrolled')
      order by created_at desc limit 1`,
    [userId],
  );
  const row = rows[0] as unknown as TotpRow | undefined;
  return row ?? null;
}

export async function getAdminTotpState(
  userId: string,
  deps: TotpDeps = {},
): Promise<{ state: TotpState; lockedUntil: string | null }> {
  const db = await resolveDb(deps);
  const row = await loadLiveSecret(db, userId);
  if (!row) {
    const disabled = await db.query(
      `select id from admin_totp_secrets where user_id = $1 and state = 'disabled' order by updated_at desc limit 1`,
      [userId],
    );
    return { state: disabled.length > 0 ? "disabled" : "unenrolled", lockedUntil: null };
  }
  return {
    state: row.state as TotpState,
    lockedUntil:
      row.locked_until === null
        ? null
        : new Date(row.locked_until as unknown as string).toISOString(),
  };
}

async function qrPngForSecret(
  deps: TotpDeps,
  cipher: TotpAesGcmCipher,
  row: TotpRow,
  userId: string,
  db: TotpDbPort,
): Promise<{ qrPngBase64: string; expiresAt: string }> {
  const secret = cipher.decrypt(String(row.encrypted_secret));
  const emailRows = await db.query(`select email from "user" where id = $1 limit 1`, [userId]);
  const account = String((emailRows[0] as Record<string, unknown> | undefined)?.email ?? userId);
  const uri = buildOtpAuthUri({ secretBase32: secret, account });
  const png = deps.qrPng
    ? await deps.qrPng(uri)
    : await QRCode.toBuffer(uri, { type: "png", errorCorrectionLevel: "M", margin: 1 });
  return {
    qrPngBase64: png.toString("base64"),
    // PGLite/pg return timestamptz as a Date; normalise to ISO so the
    // contract is a string everywhere.
    expiresAt: new Date(row.expires_at as unknown as string).toISOString(),
  };
}

/**
 * Begin (or resume) TOTP enrollment. Returns the QR code as a PNG
 * (base64) and the pending expiry — NEVER the raw secret or the
 * `otpauth://` URI as text. Re-beginning while a pending secret is
 * still valid re-issues the SAME secret's QR (the admin may have
 * lost the first one); an expired pending secret is disabled and a
 * fresh secret is issued. An already-enrolled admin gets 409.
 */
export async function beginTotpEnrollment(
  adminUserId: string,
  deps: TotpDeps = {},
): Promise<{ qrPngBase64: string; expiresAt: string }> {
  const db = await resolveDb(deps);
  await requirePlatformAdmin(deps, db, adminUserId);
  const cipher = deps.cipher ?? getTotpCipher();
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const audit = deps.audit ?? ((a, u, m) => defaultAudit(db, a, u, m));
  const existing = await loadLiveSecret(db, adminUserId);
  if (existing && existing.state === "enrolled") {
    throw new TotpError(
      "TOTP_ALREADY_ENROLLED",
      409,
      "TOTP is already enrolled for this admin. Disable it first to re-enroll.",
    );
  }
  if (existing && existing.state === "pending_enrollment") {
    const expiresAt = existing.expires_at ? Date.parse(existing.expires_at) : 0;
    if (expiresAt > nowMs) {
      return qrPngForSecret(deps, cipher, existing, adminUserId, db);
    }
    await db.query(
      `update admin_totp_secrets set state = 'disabled', updated_at = now() where id = $1`,
      [existing.id],
    );
  }
  const secret = generateTotpSecret();
  const encrypted = cipher.encrypt(secret);
  const expiresAt = new Date(nowMs + TOTP_PENDING_EXPIRY_MS).toISOString();
  const rows = await db.query(
    `insert into admin_totp_secrets
       (id, user_id, encrypted_secret, state, expires_at, created_at, updated_at)
     values ($1, $2, $3, 'pending_enrollment', $4, now(), now())
     returning id, encrypted_secret, state, expires_at, last_used_step, failed_attempts, locked_until`,
    [randomUUID(), adminUserId, encrypted, expiresAt],
  );
  await audit("admin.totp_enrollment_started", adminUserId, {});
  return qrPngForSecret(deps, cipher, rows[0] as unknown as TotpRow, adminUserId, db);
}

const RECOVERY_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

function generateRecoveryCode(): string {
  const bytes = randomBytes(12);
  let code = "";
  for (let i = 0; i < 12; i += 1) code += RECOVERY_ALPHABET[bytes[i] % RECOVERY_ALPHABET.length];
  return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}`;
}

function normalizeRecoveryCode(code: string): string {
  return code.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

/**
 * Confirm enrollment with a code from the authenticator app. On
 * success the state becomes `enrolled` and exactly 10 single-use
 * recovery codes are issued — returned ONCE, in this response only.
 * The codes are scrypt-hashed at rest (same pattern as `otp_codes`);
 * the plaintext codes are never stored or logged.
 */
export async function confirmTotpEnrollment(
  adminUserId: string,
  code: string,
  deps: TotpDeps = {},
): Promise<{ recoveryCodes: string[] }> {
  const db = await resolveDb(deps);
  await requirePlatformAdmin(deps, db, adminUserId);
  const cipher = deps.cipher ?? getTotpCipher();
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const audit = deps.audit ?? ((a, u, m) => defaultAudit(db, a, u, m));
  const run = deps.tx ?? (async <T>(fn: (txDb: TotpDbPort) => Promise<T>) => fn(db));
  const pending = await loadLiveSecret(db, adminUserId);
  if (!pending || pending.state !== "pending_enrollment") {
    throw new TotpError(
      "TOTP_NOT_PENDING",
      400,
      "No pending TOTP enrollment exists for this admin.",
    );
  }
  if (pending.expires_at && Date.parse(pending.expires_at) <= nowMs) {
    await db.query(
      `update admin_totp_secrets set state = 'disabled', updated_at = now() where id = $1`,
      [pending.id],
    );
    throw new TotpError(
      "TOTP_ENROLLMENT_EXPIRED",
      400,
      "The pending TOTP enrollment has expired. Start enrollment again.",
    );
  }
  const secret = cipher.decrypt(String(pending.encrypted_secret));
  const matched = verifyTotpCode(secret, code, nowMs);
  if (!matched) {
    await audit("admin.totp_failed", adminUserId, { stage: "enrollment_confirm" });
    throw new TotpError("TOTP_INVALID_CODE", 400, "The verification code is invalid or has expired.");
  }
  const recoveryCodes = Array.from({ length: TOTP_RECOVERY_CODE_COUNT }, () =>
    generateRecoveryCode(),
  );
  const hashed = await Promise.all(recoveryCodes.map((c) => hashOtpCode(normalizeRecoveryCode(c))));
  await run(async (txDb) => {
    const flipped = await txDb.query(
      `update admin_totp_secrets
          set state = 'enrolled', last_used_step = $2, failed_attempts = 0, locked_until = null, updated_at = now()
        where id = $1 and state = 'pending_enrollment' returning id`,
      [pending.id, matched.step],
    );
    if (flipped.length === 0) {
      throw new TotpError(
        "TOTP_NOT_PENDING",
        400,
        "No pending TOTP enrollment exists for this admin.",
      );
    }
    // Any recovery codes from a previous enrollment are revoked.
    await txDb.query(
      `delete from admin_totp_recovery_codes where user_id = $1 and consumed_at is null`,
      [adminUserId],
    );
    for (const h of hashed) {
      await txDb.query(
        `insert into admin_totp_recovery_codes (id, user_id, code_hash, code_salt, created_at)
         values ($1, $2, $3, $4, now())`,
        [randomUUID(), adminUserId, h.codeHash, h.codeSalt],
      );
    }
    await txDb.query(
      // The enrolled audit row is written in-transaction (same
      // pattern as the admin decision flows): the enrollment and
      // its audit evidence commit or roll back together. The
      // failure/lockout events above use the `audit` seam because
      // they happen outside any transaction.
      `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       values ($1, 'admin.totp_enrolled', $2, 'user', $3, $4::jsonb, now())`,
      [adminUserId, adminUserId, adminUserId, JSON.stringify({})],
    );
  });
  return { recoveryCodes };
}

/**
 * Verify a TOTP code for an ENROLLED admin (the sign-in second step).
 * Returns `{ required: false }` when the admin has no enrolled TOTP
 * (password-only sign-in, unchanged); otherwise verifies and returns
 * `{ required: true, ok: true }`, or throws:
 * - `TOTP_REQUIRED` (401) when no code was supplied,
 * - `TOTP_INVALID_CODE` (401, generic — indistinguishable from a
 *   wrong password at the sign-in boundary) on a wrong code,
 * - `TOTP_LOCKED` (403) while the 15-minute lockout is in force,
 * - `TOTP_REPLAY` (401) when the code's step was already used.
 *
 * A successful verification resets the failure counter and stores
 * the accepted step (replay protection). A failed verification
 * increments the counter; the 5th failure locks the TOTP step for
 * 15 minutes and is audited.
 */
export async function verifyAdminTotp(
  adminUserId: string,
  code: string | null | undefined,
  deps: TotpDeps = {},
): Promise<{ required: boolean; ok: boolean }> {
  const db = await resolveDb(deps);
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const audit = deps.audit ?? ((a, u, m) => defaultAudit(db, a, u, m));
  const row = await loadLiveSecret(db, adminUserId);
  if (!row || row.state !== "enrolled") return { required: false, ok: true };
  // The cipher is resolved ONLY when an enrolled secret exists: an
  // unenrolled admin must never fail sign-in because
  // TOTP_ENCRYPTION_KEY is unset (fail closed only where TOTP is
  // actually in use).
  const cipher = deps.cipher ?? getTotpCipher();
  if (!code) {
    throw new TotpError(
      "TOTP_REQUIRED",
      401,
      "Enter the 6-digit code from your authenticator app.",
    );
  }
  if (row.locked_until && Date.parse(row.locked_until) > nowMs) {
    throw new TotpError(
      "TOTP_LOCKED",
      403,
      "Too many incorrect codes — TOTP is locked for 15 minutes. Use a recovery code or wait.",
    );
  }
  const secret = cipher.decrypt(String(row.encrypted_secret));
  const matched = verifyTotpCode(secret, code, nowMs);
  const fail = async (failCode: string, message: string): Promise<never> => {
    const nextFailed = toInt(row.failed_attempts) + 1;
    if (nextFailed >= TOTP_MAX_FAILED_ATTEMPTS) {
      await db.query(
        `update admin_totp_secrets
            set failed_attempts = 0, locked_until = $2, updated_at = now() where id = $1`,
        [row.id, new Date(nowMs + TOTP_LOCKOUT_MS).toISOString()],
      );
      await audit("admin.totp_locked", adminUserId, {});
      throw new TotpError(
        "TOTP_LOCKED",
        403,
        "Too many incorrect codes — TOTP is locked for 15 minutes. Use a recovery code or wait.",
      );
    }
    await db.query(
      `update admin_totp_secrets set failed_attempts = $2, updated_at = now() where id = $1`,
      [row.id, nextFailed],
    );
    await audit("admin.totp_failed", adminUserId, { stage: "sign_in" });
    throw new TotpError(failCode, 401, message);
  };
  if (!matched) {
    return fail("TOTP_INVALID_CODE", "The verification code is invalid or has expired.");
  }
  const lastUsed = row.last_used_step === null ? null : toInt(row.last_used_step);
  if (lastUsed !== null && matched.step <= lastUsed) {
    return fail("TOTP_REPLAY", "This code has already been used.");
  }
  await db.query(
    `update admin_totp_secrets
        set last_used_step = $2, failed_attempts = 0, locked_until = null, updated_at = now()
      where id = $1`,
    [row.id, matched.step],
  );
  return { required: true, ok: true };
}

/**
 * Use a single-use recovery code (the sign-in second step's
 * fallback). Returns true and consumes the code, or false. A
 * consumed code can never be used twice — the consume is a guarded
 * UPDATE that only matches unconsumed rows.
 */
export async function useAdminRecoveryCode(
  adminUserId: string,
  code: string,
  deps: TotpDeps = {},
): Promise<boolean> {
  const db = await resolveDb(deps);
  const audit = deps.audit ?? ((a, u, m) => defaultAudit(db, a, u, m));
  const normalized = normalizeRecoveryCode(code);
  if (normalized.length !== 12) return false;
  const rows = await db.query(
    `select id, code_hash, code_salt from admin_totp_recovery_codes
      where user_id = $1 and consumed_at is null`,
    [adminUserId],
  );
  for (const row of rows) {
    const ok = await verifyOtpCode(
      normalized,
      String(row.code_hash),
      String(row.code_salt),
    );
    if (!ok) continue;
    const consumed = await db.query(
      `update admin_totp_recovery_codes set consumed_at = now()
        where id = $1 and consumed_at is null returning id`,
      [row.id],
    );
    if (consumed.length === 0) return false; // raced: another use consumed it first
    await audit("admin.totp_recovery_used", adminUserId, {});
    return true;
  }
  return false;
}

/**
 * Disable TOTP for the admin (admin action, audited). The secret row
 * is kept as history (`disabled`), and all unconsumed recovery codes
 * are revoked — a disabled authenticator must not remain usable.
 * The admin signs in password-only afterwards, until a fresh
 * enrollment. There is no self-service disable: only a signed-in
 * admin can call this, and a locked-out admin uses Q-008.
 */
export async function disableTotp(
  adminUserId: string,
  deps: TotpDeps = {},
): Promise<void> {
  const db = await resolveDb(deps);
  await requirePlatformAdmin(deps, db, adminUserId);
  const audit = deps.audit ?? ((a, u, m) => defaultAudit(db, a, u, m));
  const row = await loadLiveSecret(db, adminUserId);
  if (!row) {
    throw new TotpError("TOTP_NOT_ENROLLED", 400, "TOTP is not enrolled for this admin.");
  }
  await db.query(
    `update admin_totp_secrets set state = 'disabled', updated_at = now() where id = $1`,
    [row.id],
  );
  await db.query(
    `delete from admin_totp_recovery_codes where user_id = $1 and consumed_at is null`,
    [adminUserId],
  );
  await audit("admin.totp_disabled", adminUserId, {});
}

/**
 * The sign-in second step, as one call (used by the dedicated admin
 * sign-in plugin). Returns `{ required: false }` when the admin has
 * no enrolled TOTP (password-only sign-in, unchanged). When enrolled,
 * accepts EITHER a TOTP code OR a recovery code; throws TotpError:
 * `TOTP_REQUIRED` (no code supplied), `TOTP_LOCKED` (lockout),
 * `TOTP_INVALID_CODE` (wrong TOTP code or wrong recovery code — the
 * caller maps both to the generic invalid-credentials error, never
 * distinguishing password from second-factor failure).
 */
export async function verifyAdminSecondFactor(
  adminUserId: string,
  input: { totpCode?: string | null; recoveryCode?: string | null },
  deps: TotpDeps = {},
): Promise<{ required: boolean }> {
  const state = await getAdminTotpState(adminUserId, deps);
  if (state.state !== "enrolled") return { required: false };
  if (input.recoveryCode) {
    const used = await useAdminRecoveryCode(adminUserId, input.recoveryCode, deps);
    if (used) return { required: true };
    throw new TotpError(
      "TOTP_INVALID_CODE",
      401,
      "The verification code is invalid or has expired.",
    );
  }
  await verifyAdminTotp(adminUserId, input.totpCode ?? null, deps);
  return { required: true };
}

export { TOTP_STEP_SECONDS };
