/**
 * Student self-deletion (Part 2, owner directive 2026-12-12 ~01:11
 * +06; migration 0047).
 *
 * A student with an ACTIVE profile may delete their own account from
 * Settings. The deletion is IMMEDIATE self-service anonymization
 * (password + typed confirmation), not the faculty request → admin
 * review model — the owner's directive mentions admin approval only
 * for the 6th sign-up attempt, so gating every deletion on admin
 * review would make the 5-times rule meaningless.
 *
 * ANONYMIZE, never hard-delete (same pattern as
 * `src/lib/admin/deletion-requests.server.ts` for faculty): the
 * `"user"` row is KEPT (every FK that references it stays valid):
 * name → 'Deleted User', email → `deleted+<uuid>@invalid.local`
 * (non-routable, uniqueness preserved), image cleared,
 * `emailVerified` false. The student profile is anonymized in place:
 * full_name → 'Deleted User', personal_email → the placeholder,
 * phone → NULL, student_id → a `deleted+<uuid>` tombstone (releases
 * the student ID — the UNIQUE / normalized indexes would otherwise
 * 409 every re-registration with the same student ID),
 * status → 'deleted', rejection_reason + activated_at cleared.
 *
 * CREDENTIALS ARE INVALIDATED in the same transaction (owner
 * decision 23, confirmed; method per D-13 — NULL, the `account`
 * `.password` column is nullable): the credential `account` row's
 * password is set to NULL, `"verification"` rows for the old email
 * are deleted, and queued `email_outbox` rows to the old email are
 * cancelled. (This is the step the faculty flow still lacks — the
 * M-19 gap — and it is NOT copied here.) ID-image BYTES are deleted
 * BEFORE the transaction (purge precedent: bytes first, rows second)
 * and the `id_documents` rows inside it. Sessions, OTP codes,
 * re-registration tokens and `verification_status_tokens` are
 * revoked/consumed; live activation tokens/sessions are consumed
 * (never deleted).
 *
 * PRESERVED VERBATIM: enrollments, result_records, cgpa_records,
 * verification_requests, notifications, audit_logs, admin_reviews.
 * Nothing academic is ever deleted by this flow. The audit row
 * `student.self_deletion.completed` carries ids + the cycle number
 * only (Q-005: no name/email in audit metadata — decision 24, which
 * wants the pre-anonymization name/email in the approval audit row,
 * is still OPEN and is NOT implemented here).
 *
 * Only an `active` student profile may self-delete.
 * pending_review/rejected applicants have no active account to delete
 * (their path is re-registration); suspended students are refused
 * with "contact the admin" (no request queue exists for students).
 * The ledger row (cycle consumed at deletion) is written in the same
 * transaction — a 6th deletion is refused with 409
 * `SELF_DELETION_LIMIT_REACHED` before anything is anonymized.
 *
 * TESTABILITY: injectable `{ db, transact, storage, verifyPassword }`
 * ports, same pattern as `deletion-requests.server.ts`.
 */
import { verifyPassword } from "better-auth/crypto";
import {
  DELETION_CONFIRMATION_TEXT,
  MAX_DELETION_REASON_LENGTH,
} from "../faculty/deletion-constants.ts";
import { withTransaction, type DbPort } from "./register.server.ts";
import { normalizeStudentId } from "./normalize-student-id.ts";
import {
  getSelfDeletionUsage,
  recordSelfDeletionCycle,
  SELF_DELETION_LIMIT_MESSAGE,
  SELF_DELETION_MAX_CYCLES,
  SelfDeletionError,
} from "./self-deletion-ledger.server.ts";

/** Minimal storage port: only the delete this flow needs. */
export interface SelfDeletionStoragePort {
  delete(key: string): Promise<void>;
}

export type SelfDeletionDeps = {
  db?: DbPort;
  /** Transaction runner (tests inject one over their DB). Defaults to `withTransaction`. */
  transact?: <T>(fn: (db: DbPort) => Promise<T>) => Promise<T>;
  /** Storage (tests inject a fake). Defaults to the configured `getStorage()` driver. */
  storage?: SelfDeletionStoragePort;
  /** Password check (tests inject a stub). Defaults to scrypt against the credential `account` row. */
  verifyPassword?: (userId: string, password: string) => Promise<boolean>;
};

export interface RequestStudentSelfDeletionResult {
  cycleNo: number;
  cyclesRemaining: number;
  cyclesUsed: number;
  maxCycles: number;
}

export interface MySelfDeletionUsage {
  cyclesUsed: number;
  extraGranted: number;
  cyclesRemaining: number;
  maxCycles: number;
  /** The profile status gate: only 'active' may self-delete. */
  profileStatus: string | null;
  canDelete: boolean;
}

async function resolveDb(deps: SelfDeletionDeps): Promise<DbPort> {
  if (deps.db) return deps.db;
  const { getSql } = await import("../db.ts");
  const sql = await getSql();
  return {
    query: async (text, params = []) => sql.query(text, params),
  };
}

async function resolveStorage(deps: SelfDeletionDeps): Promise<SelfDeletionStoragePort> {
  if (deps.storage) return deps.storage;
  const { getStorage } = await import("../storage.server.ts");
  const storage = getStorage();
  return { delete: (key: string) => storage.delete(key) };
}

async function defaultVerifyPassword(userId: string, password: string): Promise<boolean> {
  const { getSql } = await import("../db.ts");
  const sql = await getSql();
  const rows = await sql.query<{ password: string | null }>(
    `select password from "account"
      where "userId" = $1 and "providerId" = 'credential'
      order by "createdAt" desc limit 1`,
    [userId],
  );
  const hash = rows[0]?.password ?? null;
  if (!hash) return false;
  return verifyPassword({ hash, password });
}

function asStr(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

/**
 * Read the caller's own self-deletion usage: cycles used/remaining
 * and whether the profile may self-delete. Used by the Settings
 * Danger zone to show the count and to hide the form once the cap
 * is reached.
 */
export async function getMySelfDeletionUsageImpl(
  userId: string,
  deps: SelfDeletionDeps = {},
): Promise<MySelfDeletionUsage> {
  const db = await resolveDb(deps);
  const profileRows = await db.query(
    `select full_name, personal_email, student_id, status from student_profiles where user_id = $1 limit 1`,
    [userId],
  );
  const profile = profileRows[0];
  const status = profile ? asStr(profile.status) : null;
  const email = profile ? (asStr(profile.personal_email) ?? "") : "";
  const studentId = profile ? (asStr(profile.student_id) ?? "") : "";
  const usage =
    email && studentId
      ? await getSelfDeletionUsage(
          db,
          email.trim().toLowerCase(),
          normalizeStudentId(studentId),
          // After a deletion the profile carries the placeholder
          // email + tombstoned ID, so the pair lookup alone would
          // miss the cycle just recorded — include this user's own
          // ledger rows via previous_user_id.
          { previousUserId: userId },
        )
      : { cyclesUsed: 0, extraGranted: 0, cyclesRemaining: SELF_DELETION_MAX_CYCLES };
  return {
    cyclesUsed: usage.cyclesUsed,
    extraGranted: usage.extraGranted,
    cyclesRemaining: usage.cyclesRemaining,
    maxCycles: SELF_DELETION_MAX_CYCLES,
    profileStatus: status,
    canDelete: status === "active" && usage.cyclesRemaining > 0,
  };
}

/**
 * Delete the caller's own student account (immediate anonymization).
 *
 * @throws 400 when the password / confirmation / reason is missing or
 *   invalid; 401 when the password does not match; 403 when the
 *   profile is not active (pending/rejected/suspended); 404 when no
 *   student profile exists; 409 `SELF_DELETION_LIMIT_REACHED` when
 *   all 5 cycles are used.
 */
export async function requestStudentSelfDeletionImpl(
  userId: string,
  body: unknown,
  deps: SelfDeletionDeps = {},
): Promise<RequestStudentSelfDeletionResult> {
  const input = (body ?? {}) as {
    password?: unknown;
    confirmation?: unknown;
    reason?: unknown;
  };
  const password = typeof input.password === "string" ? input.password : "";
  const confirmation = typeof input.confirmation === "string" ? input.confirmation : "";
  const reason = typeof input.reason === "string" ? input.reason.trim() : "";
  if (!password) {
    throw new SelfDeletionError("INVALID_INPUT", 400, "Your password is required to delete your account.");
  }
  if (confirmation !== DELETION_CONFIRMATION_TEXT) {
    throw new SelfDeletionError(
      "INVALID_INPUT",
      400,
      `Type ${DELETION_CONFIRMATION_TEXT} to confirm the deletion.`,
    );
  }
  if (reason.length > MAX_DELETION_REASON_LENGTH) {
    throw new SelfDeletionError(
      "INVALID_INPUT",
      400,
      `Reason must be ${MAX_DELETION_REASON_LENGTH} characters or fewer.`,
    );
  }

  const db = await resolveDb(deps);
  const profileRows = await db.query(
    `select full_name, personal_email, student_id, status from student_profiles where user_id = $1 limit 1`,
    [userId],
  );
  const profile = profileRows[0];
  if (!profile) {
    throw new SelfDeletionError("NOT_FOUND", 404, "No student profile found for this account.");
  }
  const status = asStr(profile.status);
  if (status !== "active") {
    if (status === "suspended") {
      throw new SelfDeletionError(
        "FORBIDDEN",
        403,
        "Your account is suspended. Please contact the admin.",
      );
    }
    throw new SelfDeletionError(
      "FORBIDDEN",
      403,
      "You have no active account to delete.",
    );
  }
  const email = asStr(profile.personal_email) ?? "";
  const studentId = asStr(profile.student_id) ?? "";
  const emailNormalized = email.trim().toLowerCase();
  const studentIdNormalized = normalizeStudentId(studentId);

  const checkPassword = deps.verifyPassword ?? defaultVerifyPassword;
  if (!(await checkPassword(userId, password))) {
    throw new SelfDeletionError("INVALID_PASSWORD", 401, "The password you entered is incorrect.");
  }

  // ID-image BYTES before the transaction (purge precedent — bytes
  // first, rows second). Any failure aborts the whole deletion; the
  // profile stays active and the user row untouched.
  const docs = await db.query(`select storage_key from id_documents where user_id = $1`, [userId]);
  const idDocumentKeys = docs.map((d) => String((d as Record<string, unknown>).storage_key));
  if (idDocumentKeys.length > 0) {
    const storage = await resolveStorage(deps);
    for (const key of idDocumentKeys) {
      await storage.delete(key);
    }
  }

  const transact = deps.transact ?? withTransaction;
  return transact(async (tx) => {
    // Guarded re-read inside the transaction: a concurrent deletion
    // (or an admin suspension) between the checks above and here
    // must not anonymize twice.
    const fresh = await tx.query(
      `select status from student_profiles where user_id = $1 limit 1 for update`,
      [userId],
    );
    if (!fresh[0] || asStr(fresh[0].status) !== "active") {
      throw new SelfDeletionError(
        "FORBIDDEN",
        403,
        "You have no active account to delete.",
      );
    }
    // The ledger row is written in this same transaction (cycle
    // consumed at deletion). A 6th deletion is refused here, before
    // anything is anonymized.
    const cycle = await recordSelfDeletionCycle(tx, {
      emailNormalized,
      studentIdNormalized,
      previousUserId: userId,
    });
    const now = new Date().toISOString();

    const anonymized = await tx.query(
      `update "user"
          set name = 'Deleted User',
              email = ('deleted+' || gen_random_uuid()::text || '@invalid.local'),
              "emailVerified" = false, image = null, "updatedAt" = $2
        where id = $1
        returning email`,
      [userId, now],
    );
    const anonymizedEmail = asStr(
      (anonymized[0] as Record<string, unknown> | undefined)?.email,
    ) ?? "";

    // Decision 23 (confirmed) + D-13 method NULL: invalidate the
    // credentials in the same transaction. The column is nullable,
    // so no schema change is needed.
    await tx.query(
      `update "account" set password = null
        where "userId" = $1 and "providerId" = 'credential'`,
      [userId],
    );
    await tx.query(`delete from "verification" where identifier = $1`, [email]);
    await tx.query(
      `update email_outbox set status = 'failed', last_error = 'recipient account deleted', updated_at = $2
        where recipient = $1 and status in ('queued', 'sending')`,
      [email, now],
    );

    // Anonymize the profile in place and release the student ID.
    await tx.query(
      `update student_profiles
          set full_name = 'Deleted User',
              personal_email = $2,
              phone = null,
              student_id = ('deleted+' || gen_random_uuid()::text),
              status = 'deleted',
              rejection_reason = null,
              activated_at = null,
              updated_at = $3
        where user_id = $1`,
      [userId, anonymizedEmail, now],
    );

    const deletedDocs = await tx.query(
      `delete from id_documents where user_id = $1 returning id`,
      [userId],
    );
    const deletedSessions = await tx.query(
      `delete from "session" where "userId" = $1 returning id`,
      [userId],
    );
    // OTP codes are CONSUMED, never deleted — same precedent as the
    // re-registration flow (`register.server.ts`): the code history
    // survives, but no live code can ever activate anything.
    const consumedOtps = await tx.query(
      `update otp_codes set consumed_at = $2
        where user_id = $1 and consumed_at is null
        returning id`,
      [userId, now],
    );
    await tx.query(
      `delete from reregistration_tokens where user_id = $1 returning token_hash`,
      [userId],
    );
    await tx.query(
      `delete from verification_status_tokens
        where verification_request_id in (select id from verification_requests where user_id = $1)`,
      [userId],
    );
    // Live activation tokens/sessions are CONSUMED, never deleted,
    // so the history of any earlier approval attempt survives.
    await tx.query(
      `update activation_tokens set consumed_at = $2 where user_id = $1 and consumed_at is null`,
      [userId, now],
    );
    await tx.query(
      `update activation_sessions set consumed_at = $2 where user_id = $1 and consumed_at is null`,
      [userId, now],
    );

    await tx.query(
      `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
       values ($1, 'student.self_deletion.completed', $1, 'user', $1, $2::jsonb, $3)`,
      [
        userId,
        JSON.stringify({
          // Q-005: ids + cycle number only — no name/email in audit
          // metadata. The anonymized placeholder email is the only
          // email ever allowed here (non-routable, identifies
          // nobody). The pre-anonymization address never appears.
          anonymizedEmail,
          cycleNo: cycle.cycleNo,
          reason: reason || null,
          idImagesDeleted: deletedDocs.length,
          sessionsRevoked: deletedSessions.length,
          otpCodesConsumed: consumedOtps.length,
        }),
        now,
      ],
    );
    return {
      cycleNo: cycle.cycleNo,
      cyclesRemaining: cycle.cyclesRemaining,
      cyclesUsed: cycle.cycleNo,
      maxCycles: SELF_DELETION_MAX_CYCLES,
    };
  });
}
