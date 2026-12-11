/**
 * Registration core (server-only).
 *
 * `registerStudent()` validates the two frontend steps, creates the Better
 * Auth credential user + `student_profiles` + `verification_requests` rows in
 * ONE transaction, and writes an `audit_logs` row. `uploadIdDocuments()`
 * validates and stores the two ID images and inserts `id_documents` rows.
 *
 * NEVER trust a client-supplied userId: the user id always comes from the
 * user just created here (registration) or from the verified session (see
 * `requireUserId` in `@/lib/auth/verify.server`) for uploads.
 *
 * PASSWORD HASHING: credential passwords are hashed with Better Auth's own
 * `hashPassword` (`better-auth/crypto`, scrypt) and stored on the `account`
 * row (`providerId = 'credential'`), so Better Auth sign-in verifies them.
 * Do NOT substitute another hasher here without also changing Better Auth's
 * password verification — see the owner-ruling note in the report
 * (Argon2 vs scrypt).
 *
 * SCHEMA ASSUMPTIONS — verified against `migrations/0002_registration.sql`
 * (DB stream, present in this working copy):
 * - "user"(id, name, email, "emailVerified", "createdAt", "updatedAt")
 * - "account"(id, "accountId", "providerId", "userId", password,
 *   "createdAt", "updatedAt") — Better Auth tables, camelCase quoted.
 * - student_profiles(user_id, full_name, phone, personal_email, university,
 *   department, batch, student_id, address, status, created_at, updated_at);
 *   status CHECK is ('pending_review','active','rejected','suspended') —
 *   a verified student is 'active'. `student_id` is stored NORMALISED
 *   (see `normalizeStudentId`); the DB also enforces a case-insensitive
 *   unique index on upper(btrim(student_id)).
 * - verification_requests(id, user_id, status, decision_reason, ocr_json,
 *   confidence, submitted_at, decided_at, decided_by); status CHECK is
 *   ('pending_review','manual_review','auto_verified','verification_failed',
 *   'rejected','approved','pending_email_verification','active').
 *   `ocr_json` / `confidence` / `gemini_consent*` are legacy Gemini
 *   columns, no longer written (Gemini removed 2026-11-29). NO created_at
 *   / updated_at columns.
 * - id_documents(id, user_id, verification_request_id, side, storage_key,
 *   content_type, byte_size, sha256_hex, uploaded_at); side 'front'|'back'.
 * - audit_logs(id, actor_user_id, action, target_user_id, target_type,
 *   target_id, metadata jsonb, ip_address, user_agent, created_at).
 * - Re-registration (0020, owner brief 2026-11-30 §3, D1 superseded in
 *   part; OTP-GATED by 0021, owner decision H1, 2026-12-02) also touches:
 *   "session" ("userId" — revoked on re-registration), activation_tokens /
 *   activation_sessions (consumed_at — old live tokens are consumed,
 *   never deleted), otp_codes (purpose 'activation' rows for the user/email
 *   are consumed, never deleted), and reregistration_tokens (the
 *   single-use token the OTP step issues — consumed atomically in the
 *   same transaction as the re-registration, never deleted). No schema
 *   change was needed for any of that beyond 0021's new table: the
 *   one-open-request partial unique index already admits a new
 *   pending_review request once the previous one is 'rejected'.
 *
 * NOTE — department/batch/section: the briefed Step 1/2 field list (fullName,
 * studentId / phone, personalEmail, password) does not include department or
 * batch. They are accepted as OPTIONAL inputs and stored when the frontend
 * sends them; when absent, verification treats them as unconfirmed (never as
 * a conflict). Part 2 (owner directive 2026-12-11): the frontend now
 * collects Department + Batch + Section at sign-up — as id-selections when
 * the university has configured academic rows, as validated free text
 * (a PENDING selection on the application record) when it has not.
 * The pending values enrol nobody until they resolve against the
 * configured rows (`readOrResolveAcademicSelection`); enrollment stays
 * authoritative and the Registrar confirms/corrects at review.
 */
import { createHash, randomUUID } from "node:crypto";
import { hashPassword } from "better-auth/crypto";
import { z } from "zod";
import { validatePostgresConnectionString } from "../db.ts";
import { normalizeStudentId } from "./normalize-student-id.ts";
import { MAX_PASSWORD_LENGTH } from "./registration-inputs.ts";
import {
  assignReRegistrationAttempt,
  RE_REGISTRATION_LIMIT_REACHED,
  ReRegistrationError,
  type ApplicantKind,
} from "./reregistration-ledger.server.ts";
import {
  getSelfDeletionUsage,
  isFreshRegistrationBlockedBySelfDeletion,
  SELF_DELETION_LIMIT_MESSAGE,
  SELF_DELETION_LIMIT_REACHED,
} from "./self-deletion-ledger.server.ts";

/** Max ID image size: 5 MB each. */
export const MAX_ID_IMAGE_BYTES = 5 * 1024 * 1024;

export const STUDENT_ID_TAKEN = "STUDENT_ID_TAKEN";
export const ID_CARD_SAME_IMAGE = "ID_CARD_SAME_IMAGE";

/**
 * SEC-29 — the ONLY duplicate code first registration returns. The old
 * distinct 409s (`EMAIL_TAKEN` vs `STUDENT_ID_TAKEN`) let anyone probe
 * whether an email / MU student ID is registered; both cases now return
 * this one code, one status and one message, so the response cannot tell
 * the caller which field collided. `STUDENT_ID_TAKEN` is retained as an
 * export for callers that check a student ID the applicant already owns
 * (a different flow, not a registration probe).
 */
export const DUPLICATE_REGISTRATION = "DUPLICATE_REGISTRATION";
export const DUPLICATE_REGISTRATION_MESSAGE =
  "An account with this email or student ID is already registered";

/** Error carrying a stable machine-readable code + HTTP status. */
export class RegistrationError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "RegistrationError";
    this.code = code;
    this.status = status;
  }
}

// ── Validation (Zod) ────────────────────────────────────────────────────────

/** Bangladesh mobile: 01XXXXXXXXX or +8801XXXXXXXXX. */
export const phoneSchema = z
  .string()
  .trim()
  .regex(/^(\+8801|01)[3-9]\d{8}$/, "Enter a valid Bangladeshi mobile number");

export const step1Schema = z.object({
  fullName: z.string().trim().min(2, "Enter your full name").max(120),
  studentId: z.string().trim().min(3, "Enter your student ID").max(32),
  /** Optional: stored when the frontend collects it (see header note). */
  department: z.string().trim().max(120).optional(),
  batch: z.string().trim().max(32).optional(),
  /**
   * Part 2: the applicant's section as free text, collected only when
   * the university has NOT configured academic rows (no dropdowns to
   * pick from). Stored, with `department` + `batch`, as a PENDING
   * academic selection on the application record — see
   * `parsePendingAcademicSelectionInput` in
   * `./academic-options.server.ts`. Max 32 chars; the shape
   * (A, B+I B, D+E+F+G F, A/B) is enforced there, not here.
   */
  section: z.string().trim().max(32).optional(),
  /**
   * Phase 2a (A5): the applicant's Department + Batch + Section,
   * picked from the admin-configured academic rows (dependent
   * dropdowns). All three together or none — a partial selection is
   * refused server-side (see `academic-options.server.ts`). Stored on
   * the APPLICATION record (`verification_requests.academic_selection`,
   * migration 0027), never as profile cache columns.
   */
  departmentId: z.string().trim().min(1).max(128).optional(),
  batchId: z.string().trim().min(1).max(128).optional(),
  sectionId: z.string().trim().min(1).max(128).optional(),
});

export const step2Schema = z
  .object({
    phone: phoneSchema,
    personalEmail: z.string().trim().toLowerCase().email("Enter a valid email address"),
    // Max length mirrors MAX_PASSWORD_LENGTH enforced in
    // `parseRegistrationFormData` (registration-inputs.ts) — the schema
    // is a second layer, not the only one (S-12, coordinator 2026-11-28).
    password: z
      .string()
      .min(8, "Password must be at least 8 characters")
      .max(MAX_PASSWORD_LENGTH, "Password must be at most 128 characters"),
    confirmPassword: z.string(),
  })
  .refine((v) => v.password === v.confirmPassword, {
    message: "Passwords do not match",
    path: ["confirmPassword"],
  });

export const registrationSchema = step1Schema.and(step2Schema).and(
  z.object({
    /**
     * OTP-gated re-registration token (0021, H1): the single-use token
     * issued by `verifyReregistrationOtp` after the applicant proves
     * inbox ownership. OPTIONAL — a fresh registration never carries
     * one. Since the owner decision 2026-12-11 ~15:42 it is ALSO
     * optional for a re-registration: the plain form re-opens a
     * rejected application WITHOUT a token (see `registerStudent`),
     * and a token presented with the submit is still consumed
     * atomically when valid, so the `?reregister=1` link flow keeps
     * its single-use semantics. At most 128 chars (the token is a
     * 43-char base64url string; the cap only rejects garbage).
     */
    reregistrationToken: z.string().trim().min(1).max(128).optional(),
  }),
);
export type RegistrationInput = z.infer<typeof registrationSchema>;

/** Normalised registration data (email lowercased/trimmed, ID normalised). */
export function normalizeRegistrationInput(input: RegistrationInput): RegistrationInput {
  return {
    ...input,
    fullName: input.fullName.trim(),
    studentId: normalizeStudentId(input.studentId),
    personalEmail: input.personalEmail.trim().toLowerCase(),
    phone: input.phone.trim(),
    department: input.department?.trim() || undefined,
    batch: input.batch?.trim() || undefined,
    section: input.section?.trim() || undefined,
    departmentId: input.departmentId?.trim() || undefined,
    batchId: input.batchId?.trim() || undefined,
    sectionId: input.sectionId?.trim() || undefined,
    reregistrationToken: input.reregistrationToken?.trim() || undefined,
  };
}

// ── Re-registration tokens (0021, H1) ───────────────────────────────────────

/**
 * SHA-256 hex of a re-registration token — the only form ever stored or
 * queried (same contract as `hashActivationToken`). The plaintext token
 * is returned once by `verifyReregistrationOtp` and never stored/logged.
 */
export function hashReregistrationToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Atomically consume a re-registration token for a user, inside the
 * caller's transaction (0021, H1).
 *
 * The UPDATE matches ONLY a live token for THIS user (hash match,
 * unconsumed, unexpired) and returns whether a row was consumed, so a
 * concurrent re-registration with the same token loses here: exactly
 * one call ever consumes a token. Returns false for a missing / empty /
 * malformed token, a token for a different user, an expired token, or
 * an already-consumed token — the caller maps all of those to the same
 * generic 409 (SEC-29), never distinguishing them.
 *
 * Consuming inside the re-registration transaction (not before it) is
 * what makes the token survive a FAILED re-registration: if the
 * transaction rolls back (e.g. the student ID was taken meanwhile),
 * the consume rolls back with it and the token stays usable.
 */
export async function consumeReregistrationToken(
  db: DbPort,
  token: unknown,
  userId: string,
): Promise<boolean> {
  if (typeof token !== "string" || token.length === 0) return false;
  const rows = await db.query(
    `update reregistration_tokens set consumed_at = now()
      where token_hash = $1 and user_id = $2
        and consumed_at is null and expires_at > now()
      returning token_hash`,
    [hashReregistrationToken(token), userId],
  );
  return rows.length > 0;
}

// ── Transaction helper ──────────────────────────────────────────────────────

/** Minimal query port: one method, satisfied by both backends below. */
export type DbPort = {
  query: (text: string, params?: unknown[]) => Promise<Record<string, unknown>[]>;
};

/**
 * G6 — validate the `DATABASE_URL` for the registration transaction pool.
 * Returns the trimmed URL, or `undefined` when unset/blank (PGLite path).
 *
 * This is the SAME fail-closed validation as the Postgres path
 * (`validatePostgresConnectionString` in `../db.ts`): a malformed URL
 * is refused before any pool is created or memoised. Both Supabase
 * endpoints are accepted by validation — Session Pooler and direct —
 * because Render runs long-lived Node with a bounded pool (max 2
 * connections), not per-request Workers isolates; the Supabase
 * pooler bounds the total across instances. The DEPLOY value is the
 * Session Pooler (port 5432) — Direct is forbidden for this service
 * (IPv6-only on Free vs IPv4-only Render; see render.yaml).
 * Exported so tests can prove the validation without opening a real
 * connection.
 */
export function resolveTransactionDatabaseUrl(
  rawUrl: string | undefined,
): string | undefined {
  const url = rawUrl?.trim();
  if (!url) return undefined;
  validatePostgresConnectionString(url);
  return url;
}

/**
 * Run `fn` inside ONE database transaction and return its result.
 *
 * - Real Postgres (`DATABASE_URL` set): a dedicated `pg` client with
 *   BEGIN / COMMIT / ROLLBACK (a pool is memoised on `globalThis` so repeated
 *   calls do not leak pools). The URL is validated by
 *   `resolveTransactionDatabaseUrl` FIRST — a non-pooled endpoint fails
 *   closed before any pool is created or memoised, even if an earlier call
 *   already memoised a pool for a different URL.
 * - Otherwise (preview / no `DATABASE_URL`): the embedded PGLite instance's
 *   `transaction()` — same DB Better Auth persists to in preview.
 *
 * The duplicate checks in `registerStudent` and the duplicate-verified-ID
 * guard in `verify-id.server.ts` rely on this: check + write in one
 * transaction is what makes them atomic.
 */
export async function withTransaction<T>(fn: (db: DbPort) => Promise<T>): Promise<T> {
  const databaseUrl = resolveTransactionDatabaseUrl(process.env.DATABASE_URL);
  if (databaseUrl) {
    const g = globalThis as typeof globalThis & { __uniconnectTxPool__?: unknown };
    if (!g.__uniconnectTxPool__) {
      const { Pool } = await import("pg");
      const { pgConnectionOptions } = await import("../db.ts");
      // Bounded per instance (2026-11-28 final verification, kept
      // 2026-11-29): previously node-postgres defaults (max 10, no
      // timeouts). At most 2 connections per instance, 5 s to wait for a
      // free connection, idle clients closed after 10 s, 5 s statement
      // timeout. A transaction holds one client; concurrent requests
      // queue behind the limit instead of opening unbounded connections.
      g.__uniconnectTxPool__ = new Pool({
        ...pgConnectionOptions(databaseUrl),
        max: 2,
        connectionTimeoutMillis: 5_000,
        idleTimeoutMillis: 10_000,
        statement_timeout: 5000,
      });
    }
    const pool = g.__uniconnectTxPool__ as import("pg").Pool;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn({
        query: async (text, params = []) => (await client.query(text, params)).rows,
      });
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }
  const { getPglite } = await import("../db.ts");
  const pg = await getPglite();
  return pg.transaction(async (tx) => {
    const db: DbPort = {
      query: async (text, params = []) =>
        (await tx.query(text, params)).rows as Record<string, unknown>[],
    };
    return fn(db);
  });
}

// ── Registration ────────────────────────────────────────────────────────────

export type RegisterStudentResult = {
  userId: string;
  verificationRequestId: string;
  status: "pending_review";
  /**
   * True when this call re-opened an application for a previously
   * REJECTED applicant on the same "user" row (0020 re-registration),
   * false/undefined for a fresh registration. Callers use it to decide
   * compensation: a re-registration must never be compensated by
   * deleting the user (its history is preserved by design) — see
   * `processRegistrationSubmission` in `./submit-registration.server.ts`.
   */
  reRegistered?: boolean;
  /**
   * NOTE (SEC-29, 2026-12-11): the ledger attempt number is NOT
   * returned here. The outward submit result must be indistinguishable
   * in shape from a fresh registration — the attempt number lives in
   * the `registration.reregistered` audit metadata and the ledger
   * (admin-visible), never in the submitter-facing response.
   */
};

/**
 * Validate + create the account. Runs entirely in one transaction:
 * duplicate email / duplicate student-ID checks, Better Auth `user` +
 * credential `account` rows, `student_profiles`, `verification_requests`,
 * and the audit row either all commit or all roll back.
 *
 * RE-REGISTRATION (0020, owner brief 2026-11-30 §3 — D1 superseded in
 * part): rejection is terminal for the OLD request only; a rejected
 * applicant may re-register with the same email. On an email hit the
 * existing user's profile + latest request status are loaded in the
 * same transaction (the user row is locked `FOR UPDATE`, so the
 * check+write stays atomic against a concurrent re-registration):
 * - pending_review / manual_review / approved / pending_email_verification
 *   / active / suspended (or no rejected request) -> the EXACT 409
 *   `DUPLICATE_REGISTRATION` as before (SEC-29: an anonymous caller
 *   cannot tell a rejected email from any other taken one).
 * - rejected (profile 'rejected' AND latest request 'rejected') -> the
 *   application is re-opened on the SAME "user" row. PLAIN-FORM
 *   RE-REGISTRATION (owner decision 2026-12-11 ~15:42, supersedes the
 *   0021/H1 OTP gate for the SUBMIT step): the plain registration
 *   form re-opens the application WITHOUT a token — before this fix
 *   the submit 409'd with DUPLICATE_REGISTRATION for a rejected
 *   email, so a rejected student could never re-apply without the
 *   emailed re-registration link. When a valid token IS presented
 *   (the `?reregister=1` link flow, `verifyReregistrationOtp`), it
 *   is still consumed atomically in this same transaction BEFORE any
 *   password replacement or new request row; an absent, invalid,
 *   expired, already-used, or wrong-user token no longer blocks the
 *   submit — it is simply ignored and the submit proceeds as a plain
 *   re-registration. Security trade-off, accepted by the owner: the
 *   OTP gate proved inbox ownership BEFORE the password replacement.
 *   Without it, anyone can submit a new application for a rejected
 *   email and replace the password — but the account still cannot
 *   become ACTIVE without the post-approval activation link + OTP
 *   sent to the registered email (`"emailVerified"` stays false;
 *   Better Auth `requireEmailVerification` denies sign-in), and the
 *   Admin must approve the new application after reviewing the ID
 *   documents — the same trust model as a fresh registration, which
 *   never verified the email before account creation either. The
 *   3-attempt ledger cap still applies (see `reRegisterRejectedStudent`
 *   + the catch below: the cap message is only ever returned when a
 *   valid token was consumed — a plain-form submit that hits the cap
 *   gets the generic 409 instead, SEC-29).
 *   Once accepted: the profile is updated in place (new
 *   name/phone/student ID/department/batch, status back to
 *   'pending_review', rejection_reason cleared), a NEW
 *   verification_requests row is inserted (admissible under the
 *   one-open-request index — 'rejected' is not in its predicate), the
 *   credential password is replaced with the newly submitted one, the
 *   user's name is refreshed and "emailVerified" stays false, all
 *   sessions are revoked, live activation tokens/sessions and live
 *   activation OTPs for the user/email are consumed (never deleted),
 *   and an audit row `registration.reregistered` records the
 *   previous request id. The new application then goes through the
 *   SAME workflow as a fresh one (admin review -> approval ->
 *   activation link + OTP -> active). The rejected request, its
 *   reviews, its audit rows and its ID documents are preserved.
 *   NOTE: `address` is not collected by the registration form (the
 *   fresh insert never sets it either), so re-registration leaves the
 *   stored address untouched rather than inventing one.
 * The student-ID check excludes the re-registering user's own row, so
 * reusing their own ID (e.g. 232-115-310) passes while another user's
 * ID still 409s.
 *
 * @throws {RegistrationError} 409 `DUPLICATE_REGISTRATION` (same code,
 *   status and message whether the email or the student ID collided —
 *   SEC-29), or a `z.ZodError` for invalid input (callers map it to 400).
 */
export async function registerStudent(
  rawInput: unknown,
  deps: { db?: (fn: (db: DbPort) => Promise<RegisterStudentResult>) => Promise<RegisterStudentResult> } = {},
): Promise<RegisterStudentResult> {
  const parsed = registrationSchema.parse(rawInput);
  const input = normalizeRegistrationInput(parsed);
  // Hash OUTSIDE the transaction: scrypt is CPU-heavy (~tens of ms) and
  // must not hold a pooled client while it runs (Wave 1 fix 4). Hashing
  // before the duplicate checks wastes one hash on a duplicate attempt;
  // that is the cheaper side of the trade.
  const passwordHash = await hashPassword(input.password);
  const run = deps.db ?? withTransaction;
  return run(async (db) => {
    // Phase 2a (A5): when the applicant submitted a Department +
    // Batch + Section, validate it against the configured academic
    // rows NOW, inside this transaction, before any account exists —
    // a forged id, a section from another batch, or a batch from
    // another department is a 400 and creates no account. No
    // selection was submitted -> null (the admin completes it at
    // review); a partial selection throws here too.
    // (Dynamic import: `./academic-options.server.ts` imports
    // `RegistrationError` from this file, so a static import here
    // would be a cycle.)
    const academic = await import("./academic-options.server.ts");
    const selection = academic.parseAcademicSelection(input);
    const resolvedSelection = selection
      ? await academic.validateAcademicSelection(db, selection)
      : null;
    // Part 2 (owner directive 2026-12-11): when the university has
    // NOT configured academic rows there are no ids to pick — the
    // applicant's validated free-text trio (department + batch +
    // section) is stored as a PENDING selection on the application
    // record instead. It enrols nobody until the Registrar has
    // configured the rows and it resolves (see
    // `readOrResolveAcademicSelection`); a partial or malformed trio
    // is a 400, exactly like a partial id-selection. When neither ids
    // nor free text were submitted, registration proceeds without a
    // selection, as before (the admin completes it at review).
    const pendingSelection = resolvedSelection
      ? null
      : academic.parsePendingAcademicSelectionInput(input);
    const academicSelectionJson = resolvedSelection
      ? JSON.stringify(academic.academicSelectionJson(resolvedSelection))
      : pendingSelection
        ? JSON.stringify(academic.pendingAcademicSelectionJson(pendingSelection))
        : JSON.stringify({});
    // Display text for the profile's existing free-text columns
    // (display-only, retained per A5): the resolved department name
    // and batch number when a selection was validated, else whatever
    // free text the frontend sent (or null).
    const profileDepartment = resolvedSelection?.departmentName ?? input.department ?? null;
    const profileBatch = resolvedSelection ? String(resolvedSelection.batchNo) : (input.batch ?? null);
    const emailTaken = await db.query(
      `select id from "user" where lower(email) = $1 limit 1 for update`,
      [input.personalEmail],
    );
    if (emailTaken.length > 0) {
      // Status-aware duplicate handling (0020): a rejected applicant
      // may re-register on the same row; every other taken email 409s
      // exactly as before. The profile + latest request are read in
      // this same transaction, under the FOR UPDATE lock above.
      const existingUserId = String(emailTaken[0].id);
      const profileRows = await db.query(
        `select status from student_profiles where user_id = $1 limit 1`,
        [existingUserId],
      );
      const requestRows = await db.query(
        `select id, status from verification_requests
          where user_id = $1 order by submitted_at desc limit 1`,
        [existingUserId],
      );
      const profileStatus = profileRows[0] ? String(profileRows[0].status) : null;
      const latestRequest = requestRows[0] ?? null;
      const latestStatus = latestRequest ? String(latestRequest.status) : null;
      const latestRequestId = latestRequest ? String(latestRequest.id) : null;
      if (profileStatus !== "rejected" || latestStatus !== "rejected" || !latestRequestId) {
        // SEC-29: same generic response as a taken student ID below.
        throw new RegistrationError(
          DUPLICATE_REGISTRATION,
          409,
          DUPLICATE_REGISTRATION_MESSAGE,
        );
      }
      // Plain-form re-registration (owner decision 2026-12-11 ~15:42):
      // a rejected applicant may re-register from the plain form
      // WITHOUT the OTP-gated token. When a valid token IS presented
      // (the `?reregister=1` link flow), consume it atomically in
      // THIS transaction (see consumeReregistrationToken): the
      // single-use semantics and audit trail of that flow are
      // preserved, and a failed re-registration below rolls the
      // consume back, so the token stays usable for a retry. An
      // absent/invalid/expired/used/wrong-user token no longer
      // blocks the submit — it is ignored and the submit proceeds
      // as a plain re-registration.
      const tokenConsumed = input.reregistrationToken
        ? await consumeReregistrationToken(
            db,
            input.reregistrationToken,
            existingUserId,
          )
        : false;
      // Reusing the applicant's OWN student ID must pass; anyone
      // else's ID still 409s (SEC-29 generic response).
      const ownIdTaken = await db.query(
        `select user_id from student_profiles
          where student_id = $1 and user_id <> $2 limit 1`,
        [input.studentId, existingUserId],
      );
      if (ownIdTaken.length > 0) {
        throw new RegistrationError(
          DUPLICATE_REGISTRATION,
          409,
          DUPLICATE_REGISTRATION_MESSAGE,
        );
      }
      try {
        return await reRegisterRejectedStudent(db, {
          userId: existingUserId,
          previousRequestId: latestRequestId,
          input,
          passwordHash,
          profileDepartment,
          profileBatch,
          academicSelectionJson,
        });
      } catch (err) {
        // SEC-29: the cap message names re-registration attempts,
        // which would confirm to an anonymous caller that this
        // email belongs to a rejected applicant who exhausted
        // their attempts. That message is only safe when the
        // caller proved inbox ownership with a valid token (the
        // pre-2026-12-11 behaviour); a plain-form submit that
        // hits the cap gets the generic duplicate instead.
        if (
          !tokenConsumed &&
          err instanceof ReRegistrationError &&
          err.code === RE_REGISTRATION_LIMIT_REACHED
        ) {
          throw new RegistrationError(
            DUPLICATE_REGISTRATION,
            409,
            DUPLICATE_REGISTRATION_MESSAGE,
          );
        }
        throw err;
      }
    }
    const idTaken = await db.query(
      `select user_id from student_profiles where student_id = $1 limit 1`,
      [input.studentId],
    );
    if (idTaken.length > 0) {
      throw new RegistrationError(
        DUPLICATE_REGISTRATION,
        409,
        DUPLICATE_REGISTRATION_MESSAGE,
      );
    }
    // Part 2 (owner directive 2026-12-12 ~01:11 +06): the self-deletion
    // gate, on the fresh path only. A pair that completed more than 5
    // delete → re-register cycles may not sign up again until the
    // platform admin grants an extra cycle. The cycle is consumed AT
    // DELETION, so the 5th re-registration arrives when `cyclesUsed`
    // is already 5 and must still be allowed — refuse only when MORE
    // than 5 + granted cycles are recorded (see
    // `isFreshRegistrationBlockedBySelfDeletion`). The specific
    // message is returned (not the generic duplicate): after
    // anonymization neither the email nor the student ID is taken,
    // so the generic message would be factually false and leave the
    // legitimate student with no path forward. This gate never fires
    // on the re-registration path above — that path is governed by
    // the separate 3-attempt rejection ledger (P-10 / 0029), keyed by
    // `user_id`, and the two counters are independent.
    const selfDeletionUsage = await getSelfDeletionUsage(
      db,
      input.personalEmail,
      input.studentId,
    );
    if (isFreshRegistrationBlockedBySelfDeletion(selfDeletionUsage)) {
      throw new RegistrationError(
        SELF_DELETION_LIMIT_REACHED,
        409,
        SELF_DELETION_LIMIT_MESSAGE,
      );
    }
    const userId = randomUUID();
    const verificationRequestId = randomUUID();
    const now = new Date().toISOString();
    try {
      await db.query(
        `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
         values ($1, $2, $3, false, $4, $4)`,
        [userId, input.fullName, input.personalEmail, now],
      );
      await db.query(
        `insert into "account" (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
         values ($1, $2, 'credential', $3, $4, $5, $5)`,
        [randomUUID(), userId, userId, passwordHash, now],
      );
      // Inside the same try as the user/account inserts: a concurrent
      // registration with the same student ID can pass the check above
      // and collide here. The unique index on student_profiles is the
      // backstop, and a 23505 on it maps to DUPLICATE_REGISTRATION (409),
      // not a raw 500 (Wave 1 fix 1; SEC-29 generic response).
      await db.query(
        `insert into student_profiles
           (user_id, full_name, phone, personal_email, university, department, batch,
            student_id, status, created_at, updated_at)
         values ($1, $2, $3, $4, 'Metropolitan University', $5, $6, $7, 'pending_review', $8, $8)`,
        [
          userId,
          input.fullName,
          input.phone,
          input.personalEmail,
          profileDepartment,
          profileBatch,
          input.studentId,
          now,
        ],
      );
    } catch (err) {
      // Race: a concurrent registration with the same email or student ID
      // passed the checks above. The unique indexes are the backstop.
      // SEC-29: whichever index collided, the response is the same
      // generic duplicate — the violated constraint name is never
      // surfaced, so the race path cannot leak which field collided
      // either (the old code mapped the two indexes to distinct codes).
      if (err instanceof Error && /duplicate key|unique/i.test(err.message)) {
        throw new RegistrationError(
          DUPLICATE_REGISTRATION,
          409,
          DUPLICATE_REGISTRATION_MESSAGE,
        );
      }
      throw err;
    }
    // The verification request is created undecided (pending_review).
    // Content verification is manual university review — Gemini was
    // removed from the product (2026-11-29), so no automated check runs
    // and no consent is recorded. The legacy `gemini_consent*` /
    // `ocr_json` / `confidence` columns are no longer written.
    await db.query(
      `insert into verification_requests (id, user_id, status, submitted_at, academic_selection)
       values ($1, $2, 'pending_review', $3, $4::jsonb)`,
      [verificationRequestId, userId, now, academicSelectionJson],
    );
    await db.query(
      `insert into audit_logs (actor_user_id, action, target_user_id, target_type, metadata, created_at)
       values ($1, 'registration.submitted', $1, 'verification_request', $2::jsonb, $3)`,
      [
        userId,
        JSON.stringify({
          verificationRequestId,
          studentId: input.studentId,
          ...(resolvedSelection
            ? { batchId: resolvedSelection.batchId, sectionId: resolvedSelection.sectionId }
            : {}),
        }),
        now,
      ],
    );
    return {
      userId,
      verificationRequestId,
      status: "pending_review" as const,
      reRegistered: false,
    };
  });
}

/**
 * Re-open an application for a previously REJECTED applicant, on the
 * SAME "user" row, inside the caller's transaction (0020).
 *
 * The caller has already established, under the `FOR UPDATE` lock on
 * the user row, that the profile is 'rejected' AND the latest request
 * is 'rejected', and that the submitted student ID belongs to no other
 * user — and, when the caller presented a re-registration token
 * (0021, H1 link flow), that it was valid and consumed atomically in
 * this same transaction by `consumeReregistrationToken` before this
 * function runs. A plain-form submit presents no token (owner
 * decision 2026-12-11 ~15:42) and proceeds the same way. Everything
 * below commits or rolls back with the transaction (including the token
 * consume, so a failed re-registration does not burn the token):
 * - "user": name refreshed, "emailVerified" kept false (a new
 *   application is unverified until its own approval + activation).
 * - "account" (providerId 'credential'): password hash replaced with
 *   the newly submitted password — silently reusing the old, possibly
 *   forgotten password would be a UX and security trap. If no
 *   credential row exists (data corruption, never expected), one is
 *   inserted instead of failing the re-registration.
 * - student_profiles: updated in place (new name/phone/email/
 *   department/batch/student ID, status back to 'pending_review',
 *   rejection_reason + activated_at cleared). The rejected request row
 *   itself is NOT touched — it stays 'rejected' forever.
 * - "session": all sessions for the user revoked (a rejected
 *   applicant keeps no live session).
 * - activation_tokens / activation_sessions: live (unconsumed) rows
 *   for the user are consumed (consumed_at = now()) — never deleted,
 *   so the history of any earlier approval attempt survives.
 * - otp_codes: live 'activation' OTPs for the user or the email are
 *   consumed likewise (a stale activation code must never activate
 *   the NEW application).
 * - verification_requests: a NEW 'pending_review' row (admissible
 *   under the one-open-request index — the old row is 'rejected').
 * - re_registration_attempts (P-10 / 0029): the ledger row for this
 *   attempt, assigned in this same transaction (attempt number =
 *   max existing + 1, consumed at submit). A cap-reached submit
 *   throws 409 `RE_REGISTRATION_LIMIT_REACHED` BEFORE any of the
 *   writes below, so the token consume rolls back with it and the
 *   token stays usable after an admin grant.
 * - audit_logs: `registration.reregistered` with the previous
 *   request id, so the re-application is traceable to the rejection.
 *   The audit metadata carries the attempt number (ids + attempt
 *   number only — no name/email copied into metadata, Q-005).
 *
 * A 23505 race (another registration taking the student ID, or a
 * concurrent re-registration opening a request first) maps to the
 * generic 409 `DUPLICATE_REGISTRATION`, exactly like the fresh path's
 * backstop — the violated constraint name is never surfaced.
 */
async function reRegisterRejectedStudent(
  db: DbPort,
  args: {
    userId: string;
    previousRequestId: string;
    input: RegistrationInput;
    passwordHash: string;
    /** Resolved display text (department name / batch number) when a selection was validated, else the free-text input. */
    profileDepartment: string | null;
    profileBatch: string | null;
    /** JSON for `verification_requests.academic_selection` ('{}' when none was collected). */
    academicSelectionJson: string;
  },
): Promise<RegisterStudentResult> {
  const { userId, previousRequestId, input, passwordHash, profileDepartment, profileBatch, academicSelectionJson } = args;
  const verificationRequestId = randomUUID();
  const now = new Date().toISOString();
  let attempt: { attemptNo: number; attemptsRemaining: number } | null = null;
  try {
    // P-10 / 0029: the new `verification_requests` row is inserted
    // FIRST — the ledger row references it (`verification_request_id`
    // FK), so the request must exist before the attempt is recorded.
    // The ledger assign follows immediately in the same transaction:
    // a cap-reached submit throws here (409
    // RE_REGISTRATION_LIMIT_REACHED) and the whole transaction —
    // including this request row and the token consume — rolls back,
    // so the token stays usable after an admin grant. A concurrent
    // submit colliding on the ledger unique index is a 23505 and maps
    // to the generic duplicate below, like every other race in this
    // function.
    await db.query(
      `insert into verification_requests (id, user_id, status, submitted_at, academic_selection)
       values ($1, $2, 'pending_review', $3, $4::jsonb)`,
      [verificationRequestId, userId, now, academicSelectionJson],
    );
    attempt = await assignReRegistrationAttempt(db, {
      userId,
      applicantKind: "student" as ApplicantKind,
      verificationRequestId,
    });
    await db.query(
      `update "user" set name = $2, "emailVerified" = false, "updatedAt" = $3
        where id = $1`,
      [userId, input.fullName, now],
    );
    const accountRows = await db.query(
      `update "account" set password = $2, "updatedAt" = $3
        where "userId" = $1 and "providerId" = 'credential' returning id`,
      [userId, passwordHash, now],
    );
    if (accountRows.length === 0) {
      await db.query(
        `insert into "account" (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
         values ($1, $2, 'credential', $3, $4, $5, $5)`,
        [randomUUID(), userId, userId, passwordHash, now],
      );
    }
    await db.query(
      `update student_profiles
          set full_name = $2, phone = $3, personal_email = $4,
              department = $5, batch = $6, student_id = $7,
              status = 'pending_review', rejection_reason = null,
              activated_at = null, updated_at = $8
        where user_id = $1`,
      [
        userId,
        input.fullName,
        input.phone,
        input.personalEmail,
        profileDepartment,
        profileBatch,
        input.studentId,
        now,
      ],
    );
    await db.query(`delete from "session" where "userId" = $1`, [userId]);
    await db.query(
      `update activation_tokens set consumed_at = now()
        where user_id = $1 and consumed_at is null`,
      [userId],
    );
    await db.query(
      `update activation_sessions set consumed_at = now()
        where user_id = $1 and consumed_at is null`,
      [userId],
    );
    await db.query(
      `update otp_codes set consumed_at = now()
        where purpose = 'activation' and consumed_at is null
          and (user_id = $1 or identifier = $2)`,
      [userId, input.personalEmail],
    );
    await db.query(
      `insert into audit_logs (actor_user_id, action, target_user_id, target_type, metadata, created_at)
       values ($1, 'registration.reregistered', $1, 'verification_request', $2::jsonb, $3)`,
      [
        userId,
        JSON.stringify({
          verificationRequestId,
          previousRequestId,
          studentId: input.studentId,
          reRegistrationAttempt: attempt!.attemptNo,
        }),
        now,
      ],
    );
  } catch (err) {
    // Race backstop (same mapping as the fresh path): a concurrent
    // registration with the same student ID, or a concurrent
    // re-registration opening a request first, collides on a unique
    // index. SEC-29: the generic duplicate, never the constraint name.
    if (err instanceof Error && /duplicate key|unique/i.test(err.message)) {
      throw new RegistrationError(
        DUPLICATE_REGISTRATION,
        409,
        DUPLICATE_REGISTRATION_MESSAGE,
      );
    }
    throw err;
  }
  return {
    userId,
    verificationRequestId,
    status: "pending_review" as const,
    reRegistered: true,
  };
}

/**
 * Delete a just-created user and everything that belongs to them.
 *
 * COMPENSATION (2026-11-29 registration-workflow redesign): when the ID
 * image upload fails after `registerStudent` committed, the applicant
 * must be able to simply re-submit the form. Deleting the user row
 * removes the credential account, student profile, verification request,
 * id_documents rows and OTP rows via `ON DELETE CASCADE` (see
 * migrations 0001/0002); audit rows reference the user with
 * `ON DELETE SET NULL`, so the `registration.submitted` audit entry is
 * preserved with a null actor. A just-registered student is never an
 * admin reviewer, so the non-cascading `admin_reviews.reviewer_id` FK
 * cannot block this delete. Returns true when a row was deleted.
 */
export async function deleteUser(
  userId: string,
  deps: {
    /** Injectable transaction runner (tests). Defaults to `withTransaction`. */
    tx?: (fn: (db: DbPort) => Promise<boolean>) => Promise<boolean>;
  } = {},
): Promise<boolean> {
  const run = deps.tx ?? withTransaction;
  return run(async (db) => {
    const rows = await db.query(
      `delete from "user" where id = $1 returning id`,
      [userId],
    );
    return rows.length > 0;
  });
}

// ── ID image validation + upload ────────────────────────────────────────────

export type IdImageInput = {
  bytes: Buffer;
  mimeType: string;
};

/** SHA-256 hex of raw image bytes (stored on the id_documents row). */
export function sha256Bytes(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function detectImageType(bytes: Buffer): "image/jpeg" | "image/png" | "image/webp" | null {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 12 &&
    bytes.toString("ascii", 0, 4) === "RIFF" &&
    bytes.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  return null;
}

/**
 * Server-side image validation: magic-byte type sniffing (the declared
 * `mimeType` is NOT trusted), <= 5 MB each. Returns the detected type +
 * SHA-256. Throws `RegistrationError` 400 on any violation.
 */
export function validateIdImage(image: IdImageInput): {
  mimeType: "image/jpeg" | "image/png" | "image/webp";
  sha256: string;
  sizeBytes: number;
} {
  if (image.bytes.length === 0) {
    throw new RegistrationError("ID_CARD_EMPTY", 400, "The ID card image is empty");
  }
  if (image.bytes.length > MAX_ID_IMAGE_BYTES) {
    throw new RegistrationError(
      "ID_CARD_TOO_LARGE",
      400,
      "Each ID card image must be 5 MB or smaller",
    );
  }
  const detected = detectImageType(image.bytes);
  if (!detected) {
    throw new RegistrationError(
      "ID_CARD_INVALID_TYPE",
      400,
      "ID card images must be JPEG, PNG or WebP",
    );
  }
  return { mimeType: detected, sha256: sha256Bytes(image.bytes), sizeBytes: image.bytes.length };
}

/**
 * Storage port (the storage stream owns the real provider —
 * `src/lib/storage.server.ts`, `getStorage()` + `StorageAdapter.put`).
 * This module's narrow `save()` shape keeps the upload code independent of
 * the adapter's method name; the default wiring below adapts the real one.
 */
export type StoragePort = {
  save: (input: {
    key: string;
    bytes: Buffer;
    mimeType: string;
  }) => Promise<{ key: string }>;
  /**
   * Best-effort delete of a just-uploaded object, used for orphan cleanup
   * when the `id_documents` insert fails after the upload (see
   * `uploadIdDocuments`). Optional so test fakes without it still work;
   * callers must tolerate its absence (the object is then orphaned and
   * converges on the next upload of the same deterministic key).
   */
  delete?: (key: string) => Promise<void>;
};

function adaptStorage(adapter: import("../storage.server.ts").StorageAdapter): StoragePort {
  return {
    save: async (input) => {
      const saved = await adapter.put(input.key, input.bytes, input.mimeType);
      return { key: saved.key };
    },
    delete: async (key) => {
      await adapter.delete(key);
    },
  };
}

/**
 * Load the storage provider (owned by the storage stream). Returns `null`
 * when the provider is unconfigured — `getStorage()` throws in that case —
 * so callers fail closed with 503 instead of pretending the images were
 * stored.
 */
export async function loadStorage(): Promise<StoragePort | null> {
  try {
    const { getStorage: resolveStorage } = await import("../storage.server.ts");
    return adaptStorage(resolveStorage());
  } catch {
    return null;
  }
}

export type UploadIdDocumentsResult = {
  front: { storageKey: string; sha256: string };
  back: { storageKey: string; sha256: string };
};

/**
 * Validate, store and record both ID images.
 *
 * `userId` / `verificationRequestId` MUST come from the just-created
 * registration (or the verified session) — never from client input. Same
 * bytes for front and back -> 400 `ID_CARD_SAME_IMAGE`.
 *
 * ORDER (Wave 1 fix 4): BOTH objects are uploaded to storage BEFORE the
 * database transaction opens, and the transaction then only inserts the
 * two `id_documents` rows. Storage writes inside the transaction could
 * orphan objects when the transaction rolled back; now a transaction
 * failure best-effort deletes the just-uploaded keys (logged, never
 * fatal — a delete failure leaves an orphan under a deterministic key
 * that the next upload of the same key overwrites). The same cleanup
 * runs when the second upload itself fails after the first succeeded.
 * The row write is an UPSERT on `(verification_request_id, side)` (Wave
 * 1 fix 11), so a retry after a partial insert converges instead of
 * 500ing on the unique pair.
 *
 * @throws {RegistrationError} 400 on invalid/duplicate images, 503
 *   `STORAGE_NOT_CONFIGURED` when no storage provider is available.
 */
export async function uploadIdDocuments(
  input: {
    userId: string;
    verificationRequestId: string;
    front: IdImageInput;
    back: IdImageInput;
  },
  deps: {
    storage?: StoragePort | null;
    db?: (fn: (db: DbPort) => Promise<UploadIdDocumentsResult>) => Promise<UploadIdDocumentsResult>;
  } = {},
): Promise<UploadIdDocumentsResult> {
  const front = validateIdImage(input.front);
  const back = validateIdImage(input.back);
  if (front.sha256 === back.sha256) {
    throw new RegistrationError(
      ID_CARD_SAME_IMAGE,
      400,
      "The front and back images must be different photos",
    );
  }
  const storage = deps.storage !== undefined ? deps.storage : await loadStorage();
  if (!storage) {
    throw new RegistrationError(
      "STORAGE_NOT_CONFIGURED",
      503,
      "ID document storage is not configured yet",
    );
  }
  // 1. Upload BOTH objects before any database write.
  const uploaded: {
    side: "front" | "back";
    key: string;
    checked: { mimeType: "image/jpeg" | "image/png" | "image/webp"; sha256: string; sizeBytes: number };
  }[] = [];
  const deleteUploadedBestEffort = async (): Promise<void> => {
    for (const item of uploaded) {
      try {
        await storage.delete?.(item.key);
      } catch {
        // Best-effort only: the orphan stays under its deterministic key
        // and is overwritten by the next upload; never mask the real error.
      }
    }
  };
  try {
    for (const [side, checked, image] of [
      ["front", front, input.front],
      ["back", back, input.back],
    ] as const) {
      const key = `id-documents/${input.userId}/${input.verificationRequestId}/${side}`;
      const saved = await storage.save({
        key,
        bytes: image.bytes,
        mimeType: checked.mimeType,
      });
      uploaded.push({ side, key: saved.key, checked });
    }
  } catch (err) {
    await deleteUploadedBestEffort();
    throw err;
  }
  // 2. Record both rows in ONE transaction (upsert — a retry after a
  // partial insert converges instead of 500ing).
  const run = deps.db ?? withTransaction;
  let stored: UploadIdDocumentsResult;
  try {
    stored = await run(async (db) => {
      const result: UploadIdDocumentsResult = {
        front: { storageKey: "", sha256: "" },
        back: { storageKey: "", sha256: "" },
      };
      for (const item of uploaded) {
        const now = new Date().toISOString();
        await db.query(
          `insert into id_documents
             (id, user_id, verification_request_id, side, storage_key, content_type,
              byte_size, sha256_hex, uploaded_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           on conflict (verification_request_id, side) do update set
             storage_key = excluded.storage_key,
             content_type = excluded.content_type,
             byte_size = excluded.byte_size,
             sha256_hex = excluded.sha256_hex,
             uploaded_at = excluded.uploaded_at`,
          [
            randomUUID(),
            input.userId,
            input.verificationRequestId,
            item.side,
            item.key,
            item.checked.mimeType,
            item.checked.sizeBytes,
            item.checked.sha256,
            now,
          ],
        );
        result[item.side] = { storageKey: item.key, sha256: item.checked.sha256 };
      }
      return result;
    });
  } catch (err) {
    await deleteUploadedBestEffort();
    console.error(
      "[registration] id_documents insert failed for request",
      input.verificationRequestId,
      "— uploaded objects deleted best-effort; registration can be resumed via document recovery",
    );
    throw err;
  }
  return stored;
}
