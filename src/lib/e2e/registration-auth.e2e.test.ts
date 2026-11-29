/**
 * End-to-end harness (handler level) — UniConnect registration/auth.
 *
 * Drives the REAL server modules in production order against a REAL,
 * isolated, in-memory PGLite database with the REAL migration files
 * (`migrations/0001_auth.sql` … `0005_indexes.sql` plus
 * `0012_gemini_consent.sql`) applied — no fake `DbPort`, no
 * remote/production database, no live provider, no secret, no network
 * egress.
 *
 * WHAT IS REAL HERE:
 * - `registerStudent` / `uploadIdDocuments` (scrypt password hashing,
 *   duplicate checks, transactions) against real Postgres (PGLite).
 * - Signup OTP issue/verify (`issueSignupOtp` / `verifySignupOtp`) and
 *   password-reset OTP (`requestReset` / `verifyAndReset`) — real scrypt
 *   OTP hashing, TTL, attempt counting, cooldowns, session revocation.
 * - Gemini verification runner (`runVerificationWithImages` /
 *   `attemptVerification`) + decision recording
 *   (`decideAndRecordVerification`) — real decision gates.
 * - Status tokens (`issueVerificationStatusToken` /
 *   `getVerificationStatusByToken`) — real atomic consume (SEC-30).
 * - Student image view (`getMyIdImageImpl`) — real ownership SQL +
 *   live suspended check (`requireActiveStudent`, SEC-33).
 * - Admin suspend (`suspendStudentImpl`) — real role check + CTE that
 *   flips the profile, writes the audit row and revokes sessions.
 * - Login/logout — a REAL Better Auth instance (same config shape as
 *   `src/lib/auth/server.ts`: `disableSignUp: true`, 7-day sessions,
 *   `cookieCache` disabled, bearer plugin) over the SAME PGLite via
 *   the app's own `pgliteDialect`, verifying the REAL scrypt password
 *   hash written by `registerStudent`. The app singleton itself cannot
 *   be imported under plain `node --test` (extensionless `@/` imports
 *   — see the note below), so the instance is built here from the same
 *   library + dialect + config values.
 * - Route gate (`classifyGate`) — the pure gate the routes act on,
 *   fed with gate state read from the REAL database.
 *
 * WHAT IS SIMULATED (labelled SIMULATED everywhere — never live proof):
 * - `SimulatedMemoryStorage`: an in-memory `StorageAdapter`. No
 *   Supabase/R2/local provider is touched; signed URLs point at the
 *   unroutable `simulated-storage.invalid` host.
 * - `SimulatedCaptureEmail`: an in-memory `EmailAdapter` that records
 *   what the real code would send (the OTP code is extracted from the
 *   recorded message text — the same capture seam the unit tests use).
 *   No email ever leaves this process.
 * - `simulatedMatchGemini` / `simulatedUnavailableGemini`: stand-ins
 *   for `analyzeIdCard`. No Google call, no `GEMINI_API_KEY`. The match
 *   stub additionally proves the runner hands it the exact stored
 *   bytes (SHA-256 of the base64 payloads equals the fixture hashes).
 *
 * WHAT THIS FILE DELIBERATELY DOES NOT PROVE (see the HTTP harness,
 * `scripts/e2e-registration-auth.mjs`, for those):
 * - The admin approve/reject decision (`decideApplicationImpl` in
 *   `src/lib/admin/review.server.ts`): that module imports the `@/`
 *   alias and CANNOT be imported under plain `node --test`
 *   (`Cannot find package '@/lib'` — reproduced 2026-11-28; same for
 *   `src/lib/registration/registration.functions.ts`,
 *   `src/lib/auth/server.ts` and `src/lib/auth/session.server.ts`,
 *   which use extensionless relative imports Node cannot resolve).
 *   Approve/reject are proven over real HTTP + the real UI by the
 *   script harness instead. This file proves the activation path that
 *   does not need the admin module (Gemini auto-verify → `active`)
 *   and the suspend path (importable), plus the downstream effects
 *   a decision produces (login, gate, session revocation).
 * - The `/api/auth/*` HTTP mount itself (the 404 for
 *   `POST /api/auth/sign-up/email`): proven over HTTP by the script.
 *   This file proves the two layers underneath it — Better Auth
 *   `disableSignUp` rejects sign-up without creating a user, and
 *   `isSignUpPath` (the exact predicate the mount uses) matches.
 *
 * SYNTHETIC DATA ONLY: every identity, email, phone, student ID and
 * image is invented for this test (`@e2e-test.example`,
 * `E2E-10000x`). No real student image, credential or personal data
 * is used or read. OTP codes are asserted on, never logged.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { betterAuth } from "better-auth";
import { bearer } from "better-auth/plugins";
import {
  CompiledQuery,
  type DatabaseConnection,
  type DatabaseIntrospector,
  type Dialect,
  type Driver,
  type Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type QueryCompiler,
  type QueryResult,
  type TransactionSettings,
} from "kysely";
import { getPglite } from "../db.ts";
import { classifyGate, type SessionGate } from "../auth/session-gate.ts";
import {
  DUPLICATE_REGISTRATION,
  DUPLICATE_REGISTRATION_MESSAGE,
  ID_CARD_SAME_IMAGE,
  registerStudent,
  sha256Bytes,
  uploadIdDocuments,
  type RegistrationError,
} from "../registration/register.server.ts";
import {
  __resetRateLimitsForTests as resetSignupOtpLimits,
  issueSignupOtp,
  resendSignupOtp,
  verifySignupOtp,
} from "../registration/signup-otp.server.ts";
import {
  attemptVerification,
  runVerificationWithImages,
  type VerificationRunnerArgs,
} from "../registration/verification-runner.server.ts";
import {
  getVerificationStatus,
  getVerificationStatusByToken,
  issueVerificationStatusToken,
  VerificationStatusNotFoundError,
} from "../registration/verification-status.server.ts";
import {
  getMyIdImageImpl,
  StudentImageInvalidInputError,
  StudentImageNotFoundError,
} from "../registration/student-images.server.ts";
import {
  requireActiveStudent,
  StudentSuspendedError,
} from "../registration/student-status.server.ts";
import { suspendStudentImpl } from "../admin/suspend.server.ts";
import {
  __resetRateLimitsForTests as resetPasswordResetLimits,
  requestReset,
  verifyAndReset,
} from "../auth/password-reset.server.ts";
import { isSignUpPath } from "../rate-limit.server.ts";
import {
  GeminiUnavailableError,
  sha256Base64,
  type GeminiAnalysis,
  type GeminiCallResult,
  type GeminiInput,
} from "../verification/gemini.server.ts";
import type { EmailAdapter, EmailMessage } from "../email.server.ts";
import type { StorageAdapter } from "../storage.server.ts";

// ── Synthetic fixtures (invented for this test — never real data) ──────────

// Minimal valid images: magic bytes + a distinct payload. The server only
// trusts magic bytes + size, so these are faithful fixtures for the
// validation path; the Gemini stub receives their base64, never a file.
const FRONT_PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("SIMULATED-FRONT-ID-IMAGE-E2E", "ascii"),
]);
const BACK_JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
  Buffer.from("SIMULATED-BACK-ID-IMAGE-E2E", "ascii"),
]);
const FRONT_SHA256 = sha256Bytes(FRONT_PNG);
const BACK_SHA256 = sha256Bytes(BACK_JPEG);

type SyntheticStudent = {
  key: string;
  fullName: string;
  studentId: string;
  normalizedStudentId: string;
  department: string;
  batch: string;
  phone: string;
  personalEmail: string;
  password: string;
};

const STUDENTS: Record<string, SyntheticStudent> = {
  one: {
    key: "one",
    fullName: "E2E Test One",
    studentId: "E2E-100001",
    normalizedStudentId: "E2E100001",
    department: "CSE",
    batch: "2023",
    phone: "+8801711000001",
    personalEmail: "e2e-one@e2e-test.example",
    password: "E2ePassword1",
  },
  two: {
    key: "two",
    fullName: "E2E Test Two",
    studentId: "E2E-100002",
    normalizedStudentId: "E2E100002",
    department: "CSE",
    batch: "2023",
    phone: "+8801711000002",
    personalEmail: "e2e-two@e2e-test.example",
    password: "E2ePassword2",
  },
  three: {
    key: "three",
    fullName: "E2E Test Three",
    studentId: "E2E-100003",
    normalizedStudentId: "E2E100003",
    department: "CSE",
    batch: "2023",
    phone: "+8801711000003",
    personalEmail: "e2e-three@e2e-test.example",
    password: "E2ePassword3",
  },
};

function registrationInput(s: SyntheticStudent) {
  return {
    fullName: s.fullName,
    studentId: s.studentId,
    department: s.department,
    batch: s.batch,
    phone: s.phone,
    personalEmail: s.personalEmail,
    password: s.password,
    confirmPassword: s.password,
  };
}

// ── SIMULATED providers (in-memory only — never a live service) ────────────

/** SIMULATED storage: an in-memory StorageAdapter. No Supabase/R2/local. */
class SimulatedMemoryStorage implements StorageAdapter {
  readonly objects = new Map<string, { body: Uint8Array; contentType: string }>();

  async put(key: string, body: Uint8Array, contentType: string) {
    const bytes = Buffer.from(body);
    this.objects.set(key, { body: bytes, contentType });
    return { key, byteSize: bytes.length, sha256Hex: sha256Bytes(bytes) };
  }

  async get(key: string) {
    const found = this.objects.get(key);
    if (!found) throw new Error(`SIMULATED storage: no object for key ${key}`);
    return found;
  }

  async getSignedUrl(key: string, expiresInSeconds = 900): Promise<string | null> {
    if (!this.objects.has(key)) return null;
    // Unroutable host on purpose: this URL can never resolve to a real file.
    return `https://simulated-storage.invalid/${encodeURIComponent(key)}?expires=${expiresInSeconds}`;
  }

  async delete(key: string): Promise<void> {
    this.objects.delete(key);
  }

  async exists(key: string): Promise<boolean> {
    return this.objects.has(key);
  }
}

/**
 * SIMULATED email: records what the real code would send. No email ever
 * leaves this process. The OTP code is read back from the recorded
 * message text — the capture seam, not a delivery.
 */
class SimulatedCaptureEmail implements EmailAdapter {
  readonly sent: EmailMessage[] = [];

  async send(msg: EmailMessage): Promise<{ messageId: string }> {
    this.sent.push({ ...msg });
    return { messageId: `simulated-${this.sent.length}` };
  }

  /** Latest 6-digit code sent to `to`, or null when nothing was sent. */
  lastCodeFor(to: string): string | null {
    const match = [...this.sent].reverse().find((m) => m.to === to);
    if (!match) return null;
    const code = match.text.match(/(\d{6})/)?.[1] ?? null;
    return code;
  }
}

/** SIMULATED Gemini: a MATCH verdict for the given registration. */
function simulatedMatchAnalysis(s: SyntheticStudent): GeminiAnalysis {
  const confidence = {
    studentId: 0.95,
    fullName: 0.95,
    university: 0.95,
    department: 0.95,
    batch: 0.95,
  };
  return {
    front: {
      readable: true,
      studentId: s.normalizedStudentId,
      fullName: s.fullName,
      university: "Metropolitan University",
      department: s.department,
      batch: s.batch,
      address: null,
      validity: "2030-12-31",
      fieldConfidence: confidence,
    },
    back: {
      readable: true,
      university: "Metropolitan University",
      address: null,
      validity: "2030-12-31",
      expired: false,
    },
    checks: {
      sameImageTwice: false,
      looksLikeIdCard: true,
      blankOrUnrelated: false,
      possibleManipulationSignals: [],
      manipulationConfidence: 0,
    },
    overallConfidence: 0.95,
    verdict: "AUTO_VERIFY",
    reasons: [],
  };
}

/**
 * SIMULATED Gemini adapter returning a match. No Google call, no key.
 * Proves the runner sends the exact stored bytes: the base64 payloads
 * must hash to the fixture SHA-256s.
 */
function simulatedMatchGemini(s: SyntheticStudent) {
  return async (input: GeminiInput): Promise<GeminiCallResult> => {
    assert.equal(
      sha256Base64(input.frontBase64),
      FRONT_SHA256,
      "SIMULATED Gemini must receive the exact stored front bytes",
    );
    assert.equal(
      sha256Base64(input.backBase64),
      BACK_SHA256,
      "SIMULATED Gemini must receive the exact stored back bytes",
    );
    assert.equal(input.frontMimeType, "image/png");
    assert.equal(input.backMimeType, "image/jpeg");
    return {
      analysis: simulatedMatchAnalysis(s),
      durationMs: 0,
      frontShaPrefix: FRONT_SHA256.slice(0, 12),
      backShaPrefix: BACK_SHA256.slice(0, 12),
    };
  };
}

/** SIMULATED Gemini outage: throws exactly like the real adapter on 429/5xx. */
async function simulatedUnavailableGemini(_input: GeminiInput): Promise<GeminiCallResult> {
  throw new GeminiUnavailableError(
    "SIMULATED Gemini outage — stubbed adapter, no live Google call",
  );
}

// ── Harness state ───────────────────────────────────────────────────────────

const pg = await getPglite();
const storage = new SimulatedMemoryStorage();
const email = new SimulatedCaptureEmail();

/** Plain query helper against the isolated PGLite (DB oracle). */
async function dbq(
  text: string,
  params: unknown[] = [],
): Promise<Record<string, unknown>[]> {
  return (await pg.query(text, params)).rows as Record<string, unknown>[];
}

async function profileStatus(userId: string): Promise<string | null> {
  const rows = await dbq(`select status from student_profiles where user_id = $1`, [
    userId,
  ]);
  return rows.length > 0 ? String(rows[0].status) : null;
}

async function requestStatus(requestId: string): Promise<string | null> {
  const rows = await dbq(`select status from verification_requests where id = $1`, [
    requestId,
  ]);
  return rows.length > 0 ? String(rows[0].status) : null;
}

async function sessionRowsFor(userId: string): Promise<Record<string, unknown>[]> {
  return dbq(`select id, "userId" from "session" where "userId" = $1`, [userId]);
}

async function emailVerified(userId: string): Promise<boolean> {
  const rows = await dbq(`select "emailVerified" from "user" where id = $1`, [userId]);
  return rows[0]?.emailVerified === true;
}

/** A 6-digit code guaranteed different from `real` (wrong-code probes). */
function wrongCode(real: string | null): string {
  return real === "000000" ? "000001" : "000000";
}

function asRegistrationError(err: unknown): RegistrationError {
  assert.ok(err instanceof Error);
  return err as RegistrationError;
}

// Real Better Auth instance over the SAME PGLite, built here because the
// app singleton (`src/lib/auth/server.ts`) cannot be imported under plain
// `node --test` (extensionless imports). Same library, same config values
// as the app singleton: email / password only, `disableSignUp: true`,
// 7-day sessions refreshed at most daily, session-cookie cache disabled
// (revocation must be immediate), bearer plugin (the preview's token
// path). Secret is random per run, test-only, and never logged.
//
// DIALECT NOTE: the Kysely dialect below is a test-local transcription
// of the app's own `src/lib/auth/pglite-dialect.ts` — same lazy client,
// same single-connection queueing, same query path — transcribed only
// because the app file uses TypeScript parameter properties
// (`constructor(private readonly …)`), which `node
// --experimental-strip-types` (the project's test runner) cannot parse
// (`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`). The transcription differs from
// the app file ONLY in that the two constructors assign their fields
// explicitly. The app's own dialect (not this copy) is exercised by the
// HTTP harness (`scripts/e2e-registration-auth.mjs`), which runs the
// real dev server — so the two paths cross-check each other.
import type { PGlite } from "@electric-sql/pglite";

function testPgliteDialect(
  getClient: () => Promise<PGlite> | PGlite,
): Dialect {
  return {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new TestLazyPGliteDriver(getClient),
    createQueryCompiler: (): QueryCompiler => new PostgresQueryCompiler(),
    createIntrospector: (db: Kysely<unknown>): DatabaseIntrospector =>
      new PostgresIntrospector(db),
  };
}

class TestLazyPGliteDriver implements Driver {
  private client: PGlite | undefined;
  private connection: TestPGliteConnection | undefined;
  private queue: Array<(con: TestPGliteConnection) => void> = [];
  private readonly getClient: () => Promise<PGlite> | PGlite;

  constructor(getClient: () => Promise<PGlite> | PGlite) {
    this.getClient = getClient;
  }

  async init(): Promise<void> {
    this.client = await this.getClient();
  }

  async acquireConnection(): Promise<DatabaseConnection> {
    if (this.client === undefined) {
      this.client = await this.getClient();
    }
    if (this.connection !== undefined) {
      return new Promise((resolve) => {
        this.queue.push(resolve);
      });
    }
    this.connection = new TestPGliteConnection(this.client);
    return this.connection;
  }

  async releaseConnection(connection: DatabaseConnection): Promise<void> {
    if (connection !== this.connection) {
      throw new Error("Invalid connection");
    }
    const next = this.queue.shift();
    if (next === undefined) {
      this.connection = undefined;
      return;
    }
    next(this.connection);
  }

  async beginTransaction(
    conn: DatabaseConnection,
    settings: TransactionSettings,
  ): Promise<void> {
    const c = conn as TestPGliteConnection;
    if (settings.isolationLevel) {
      await c.executeQuery(
        CompiledQuery.raw(
          `start transaction isolation level ${settings.isolationLevel}`,
        ),
      );
    } else {
      await c.executeQuery(CompiledQuery.raw("begin"));
    }
  }

  async commitTransaction(conn: DatabaseConnection): Promise<void> {
    await (conn as TestPGliteConnection).executeQuery(CompiledQuery.raw("commit"));
  }

  async rollbackTransaction(conn: DatabaseConnection): Promise<void> {
    await (conn as TestPGliteConnection).executeQuery(
      CompiledQuery.raw("rollback"),
    );
  }

  async destroy(): Promise<void> {
    // Do not close the client: it is the shared getPglite() singleton used by
    // app SQL (getSql). Only drop our local handle so auth teardown cannot
    // poison the rest of the process.
    this.client = undefined;
    this.connection = undefined;
    this.queue = [];
  }
}

class TestPGliteConnection implements DatabaseConnection {
  private readonly client: PGlite;

  constructor(client: PGlite) {
    this.client = client;
  }

  async executeQuery<O>(compiledQuery: CompiledQuery): Promise<QueryResult<O>> {
    const result = await this.client.query(compiledQuery.sql, [
      ...compiledQuery.parameters,
    ]);
    if (result.affectedRows) {
      return {
        numAffectedRows: BigInt(result.affectedRows),
        rows: result.rows as O[],
      };
    }
    return { rows: result.rows as O[] };
  }

  async *streamQuery<O>(
    compiledQuery: CompiledQuery,
    chunkSize: number,
  ): AsyncIterableIterator<QueryResult<O>> {
    if (!Number.isInteger(chunkSize) || chunkSize <= 0) {
      throw new Error("chunkSize must be a positive integer");
    }
    const result = await this.client.query(compiledQuery.sql, [
      ...compiledQuery.parameters,
    ]);
    for (let i = 0; i < result.rows.length; i += chunkSize) {
      yield { rows: result.rows.slice(i, i + chunkSize) as O[] };
    }
  }
}

const testAuth = betterAuth({
  secret: randomBytes(32).toString("hex"),
  database: testPgliteDialect(() => getPglite()),
  emailAndPassword: { enabled: true, disableSignUp: true },
  session: {
    expiresIn: 60 * 60 * 24 * 7,
    updateAge: 60 * 60 * 24,
    cookieCache: { enabled: false },
  },
  plugins: [bearer()],
});

/** Sign in through the real Better Auth API; returns the session token. */
async function signIn(s: SyntheticStudent): Promise<{ userId: string; token: string }> {
  const res = (await testAuth.api.signInEmail({
    body: { email: s.personalEmail, password: s.password },
  })) as unknown as {
    user?: { id?: string };
    session?: { token?: string };
    token?: string;
  };
  const token = res.session?.token ?? res.token;
  const userId = res.user?.id;
  assert.ok(typeof token === "string" && token.length > 0, "sign-in must return a token");
  assert.ok(typeof userId === "string" && userId.length > 0, "sign-in must return a user");
  return { userId, token };
}

/** Resolve a bearer token through the real Better Auth API (null = invalid). */
async function getSessionUserId(
  token: string,
): Promise<{ userId: string } | null> {
  const res = (await testAuth.api.getSession({
    headers: new Headers({ authorization: `Bearer ${token}` }),
  })) as unknown as { user?: { id?: string }; session?: unknown } | null;
  if (!res || !res.user?.id || !res.session) return null;
  return { userId: res.user.id };
}

async function signOut(token: string): Promise<void> {
  await testAuth.api.signOut({
    headers: new Headers({ authorization: `Bearer ${token}` }),
  });
}

/** Verification-runner args for a student, using the stored fixture bytes. */
function runnerArgs(
  s: SyntheticStudent,
  userId: string,
  verificationRequestId: string,
): VerificationRunnerArgs {
  return {
    verificationRequestId,
    userId,
    registration: {
      fullName: s.fullName,
      studentId: s.studentId,
      department: s.department,
      batch: s.batch,
    },
    front: { bytes: FRONT_PNG, mimeType: "image/png" },
    back: { bytes: BACK_JPEG, mimeType: "image/jpeg" },
    frontSha256: FRONT_SHA256,
    backSha256: BACK_SHA256,
  };
}

// Per-student workflow state, filled in as the narrative runs.
const ctx: Record<
  string,
  { userId: string; verificationRequestId: string }
> = {};

describe("E2E registration/auth (real PGLite + real handlers, SIMULATED providers)", () => {
  before(async () => {
    // Apply the REAL migration files to the isolated in-memory PGLite.
    // `getSql()`'s own glob-based apply is a Vite-only path and silently
    // no-ops under plain node, so the harness applies them from disk.
    const root = fileURLToPath(new URL("../../..", import.meta.url));
    for (const name of [
      "0001_auth.sql",
      "0002_registration.sql",
      "0003_email_outbox.sql",
      "0004_verification_status_tokens.sql",
      "0005_indexes.sql",
      // 0006-0011 are reserved for the in-progress faculty migrations
      // (stashed 2026-11-28); 0012 records Gemini consent.
      "0012_gemini_consent.sql",
    ]) {
      await pg.exec(readFileSync(join(root, "migrations", name), "utf8"));
    }
    resetSignupOtpLimits();
    resetPasswordResetLimits();
    // Sanity: the auth tables the Better Auth instance needs must exist.
    const tables = await dbq(
      `select table_name from information_schema.tables where table_schema = 'public' and table_name in ('user', 'account', 'session', 'student_profiles', 'verification_requests', 'otp_codes', 'id_documents', 'verification_status_tokens', 'admin_roles')`,
    );
    assert.equal(tables.length, 9, "all nine workflow tables must exist after migrations");
  });

  after(async () => {
    await pg.close();
  });

  it("E2E-01 registration creates account + profile + request (pending_review)", async () => {
    const s = STUDENTS.one;
    const result = await registerStudent(registrationInput(s));
    assert.equal(result.status, "pending_review");
    ctx.one = { userId: result.userId, verificationRequestId: result.verificationRequestId };
    assert.equal(await emailVerified(result.userId), false);
    assert.equal(await profileStatus(result.userId), "pending_review");
    assert.equal(await requestStatus(result.verificationRequestId), "pending_review");
    const users = await dbq(`select email from "user" where id = $1`, [result.userId]);
    assert.equal(users[0]?.email, s.personalEmail);
    const accounts = await dbq(
      `select "providerId" from "account" where "userId" = $1`,
      [result.userId],
    );
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0]?.providerId, "credential");
  });

  it("E2E-02 duplicate email AND duplicate student ID return the single generic 409 (SEC-29)", async () => {
    const s = STUDENTS.one;
    // Same email, different student ID.
    const dupEmail = await registerStudent({
      ...registrationInput(s),
      studentId: "E2E-199999",
      phone: "+8801711999999",
    }).then(
      () => null,
      (err: unknown) => asRegistrationError(err),
    );
    assert.ok(dupEmail, "duplicate email must fail");
    // Same student ID, different email.
    const dupId = await registerStudent({
      ...registrationInput(s),
      personalEmail: "e2e-other@e2e-test.example",
      phone: "+8801711999998",
    }).then(
      () => null,
      (err: unknown) => asRegistrationError(err),
    );
    assert.ok(dupId, "duplicate student ID must fail");
    // Indistinguishable: same code, same status, same message.
    for (const err of [dupEmail, dupId]) {
      assert.equal(err.code, DUPLICATE_REGISTRATION);
      assert.equal(err.status, 409);
      assert.equal(err.message, DUPLICATE_REGISTRATION_MESSAGE);
    }
    assert.equal(dupEmail.message, dupId.message);
    assert.ok(!dupEmail.message.includes(s.personalEmail), "message must not leak the email");
    assert.ok(!dupEmail.message.includes("E2E100001"), "message must not leak the student ID");
  });

  it("E2E-03 ID upload stores both images (SIMULATED storage); same image rejected", async () => {
    const { userId, verificationRequestId } = ctx.one;
    const uploaded = await uploadIdDocuments(
      {
        userId,
        verificationRequestId,
        front: { bytes: FRONT_PNG, mimeType: "image/png" },
        back: { bytes: BACK_JPEG, mimeType: "image/jpeg" },
      },
      {
        storage: {
          save: async (input) => {
            const saved = await storage.put(input.key, input.bytes, input.mimeType);
            return { key: saved.key };
          },
          delete: async (key) => {
            await storage.delete(key);
          },
        },
      },
    );
    assert.equal(uploaded.front.storageKey, `id-documents/${userId}/${verificationRequestId}/front`);
    assert.equal(uploaded.back.storageKey, `id-documents/${userId}/${verificationRequestId}/back`);
    assert.equal(uploaded.front.sha256, FRONT_SHA256);
    assert.equal(uploaded.back.sha256, BACK_SHA256);
    const docs = await dbq(
      `select side, storage_key, sha256_hex from id_documents where verification_request_id = $1 order by side`,
      [verificationRequestId],
    );
    assert.equal(docs.length, 2);
    assert.ok(storage.objects.has(uploaded.front.storageKey));
    assert.ok(storage.objects.has(uploaded.back.storageKey));
    // Same bytes front + back -> 400, never stored.
    await assert.rejects(
      () =>
        uploadIdDocuments(
          {
            userId,
            verificationRequestId,
            front: { bytes: FRONT_PNG, mimeType: "image/png" },
            back: { bytes: FRONT_PNG, mimeType: "image/png" },
          },
          { storage: { save: async () => ({ key: "unused" }) } },
        ),
      (err: unknown) => {
        const e = asRegistrationError(err);
        assert.equal(e.code, ID_CARD_SAME_IMAGE);
        assert.equal(e.status, 400);
        return true;
      },
    );
  });

  it("E2E-04 signup OTP (SIMULATED email): wrong code 400, resend cooldown 429, correct code verifies", async () => {
    const s = STUDENTS.one;
    const { userId } = ctx.one;
    await issueSignupOtp(
      { userId, email: s.personalEmail },
      { ip: "127.0.0.1", email },
    );
    const code = email.lastCodeFor(s.personalEmail);
    assert.ok(code, "SIMULATED email must have captured a code");
    assert.match(code, /^\d{6}$/);
    assert.equal(email.sent.filter((m) => m.to === s.personalEmail).length, 1);
    // Wrong code -> same 400 as an expired/missing code, email stays unverified.
    await assert.rejects(
      () => verifySignupOtp({ userId, code: wrongCode(code) }),
      (err: unknown) => {
        const e = err as { code?: string; status?: number };
        assert.equal(e.code, "OTP_INVALID_OR_EXPIRED");
        assert.equal(e.status, 400);
        return true;
      },
    );
    assert.equal(await emailVerified(userId), false);
    // Immediate resend -> 429 cooldown (60 s/email).
    await assert.rejects(
      () => resendSignupOtp(userId, { ip: "127.0.0.1", email }),
      (err: unknown) => {
        const e = err as { code?: string; status?: number };
        assert.equal(e.code, "OTP_COOLDOWN");
        assert.equal(e.status, 429);
        return true;
      },
    );
    // Correct code -> verified. Only now may automated activation happen.
    assert.deepEqual(await verifySignupOtp({ userId, code }), { ok: true });
    assert.equal(await emailVerified(userId), true);
    // The code is consumed: replaying it fails with the same 400.
    await assert.rejects(
      () => verifySignupOtp({ userId, code }),
      (err: unknown) => {
        assert.equal((err as { code?: string }).code, "OTP_INVALID_OR_EXPIRED");
        return true;
      },
    );
  });

  it("E2E-05 expired signup OTP fails with the same 400 (no oracle)", async () => {
    const s = STUDENTS.two;
    const result = await registerStudent(registrationInput(s));
    ctx.two = { userId: result.userId, verificationRequestId: result.verificationRequestId };
    await issueSignupOtp(
      { userId: result.userId, email: s.personalEmail },
      { ip: "127.0.0.1", email },
    );
    const code = email.lastCodeFor(s.personalEmail);
    assert.ok(code, "SIMULATED email must have captured a code");
    // Expire the row directly (test manipulation of its own isolated DB).
    await dbq(
      `update otp_codes set expires_at = now() - interval '1 minute'
        where user_id = $1 and purpose = 'signup_email'`,
      [result.userId],
    );
    await assert.rejects(
      () => verifySignupOtp({ userId: result.userId, code }),
      (err: unknown) => {
        const e = err as { code?: string; status?: number };
        assert.equal(e.code, "OTP_INVALID_OR_EXPIRED");
        assert.equal(e.status, 400);
        return true;
      },
    );
    assert.equal(await emailVerified(result.userId), false);
  });

  it("E2E-06a Gemini MATCH stub auto-verifies the email-verified student", async () => {
    const s = STUDENTS.one;
    const { userId, verificationRequestId } = ctx.one;
    const outcome = await attemptVerification(runnerArgs(s, userId, verificationRequestId), (args) =>
      runVerificationWithImages(args, { analyzeIdCardImpl: simulatedMatchGemini(s) }),
    );
    assert.equal(outcome.outcome, "decided");
    if (outcome.outcome !== "decided") return;
    assert.equal(outcome.decision.decision, "AUTO_VERIFY");
    assert.equal(outcome.requestStatus, "auto_verified");
    assert.equal(await requestStatus(verificationRequestId), "auto_verified");
    assert.equal(await profileStatus(userId), "active");
  });

  it("E2E-06b Gemini MATCH stub before email verify routes to manual review (G1 gate), then retry auto-verifies", async () => {
    const s = STUDENTS.two;
    const { userId, verificationRequestId } = ctx.two;
    // Upload first (the runner only ever sees stored bytes).
    await uploadIdDocuments(
      {
        userId,
        verificationRequestId,
        front: { bytes: FRONT_PNG, mimeType: "image/png" },
        back: { bytes: BACK_JPEG, mimeType: "image/jpeg" },
      },
      {
        storage: {
          save: async (input) => {
            const saved = await storage.put(input.key, input.bytes, input.mimeType);
            return { key: saved.key };
          },
          delete: async (key) => {
            await storage.delete(key);
          },
        },
      },
    );
    // Email still unverified (E2E-05): the G1 gate must reroute AUTO_VERIFY.
    const gated = await attemptVerification(runnerArgs(s, userId, verificationRequestId), (args) =>
      runVerificationWithImages(args, { analyzeIdCardImpl: simulatedMatchGemini(s) }),
    );
    assert.equal(gated.outcome, "decided");
    if (gated.outcome !== "decided") return;
    assert.equal(gated.decision.decision, "PENDING_REVIEW");
    assert.ok(gated.decision.reasons.includes("email_not_verified"));
    assert.equal(gated.requestStatus, "manual_review");
    assert.equal(await requestStatus(verificationRequestId), "manual_review");
    assert.equal(await profileStatus(userId), "pending_review");
    // Verify the email (fresh code; the cooldown from E2E-05 is reset via
    // the test helper — the limit itself was already proven in E2E-04).
    resetSignupOtpLimits();
    await issueSignupOtp({ userId, email: s.personalEmail }, { ip: "127.0.0.1", email });
    const code = email.lastCodeFor(s.personalEmail);
    assert.ok(code);
    assert.deepEqual(await verifySignupOtp({ userId, code }), { ok: true });
    assert.equal(await emailVerified(userId), true);
    // Retry on the still-decidable manual_review request -> auto-verify.
    const retried = await attemptVerification(
      runnerArgs(s, userId, verificationRequestId),
      (args) => runVerificationWithImages(args, { analyzeIdCardImpl: simulatedMatchGemini(s) }),
    );
    assert.equal(retried.outcome, "decided");
    if (retried.outcome !== "decided") return;
    assert.equal(retried.decision.decision, "AUTO_VERIFY");
    assert.equal(await requestStatus(verificationRequestId), "auto_verified");
    assert.equal(await profileStatus(userId), "active");
  });

  it("E2E-07 Gemini UNAVAILABLE stub leaves the request pending_review, never auto-verified", async () => {
    const s = STUDENTS.three;
    const result = await registerStudent(registrationInput(s));
    ctx.three = { userId: result.userId, verificationRequestId: result.verificationRequestId };
    await uploadIdDocuments(
      {
        userId: result.userId,
        verificationRequestId: result.verificationRequestId,
        front: { bytes: FRONT_PNG, mimeType: "image/png" },
        back: { bytes: BACK_JPEG, mimeType: "image/jpeg" },
      },
      {
        storage: {
          save: async (input) => {
            const saved = await storage.put(input.key, input.bytes, input.mimeType);
            return { key: saved.key };
          },
          delete: async (key) => {
            await storage.delete(key);
          },
        },
      },
    );
    const outcome = await attemptVerification(
      runnerArgs(s, result.userId, result.verificationRequestId),
      (args) => runVerificationWithImages(args, { analyzeIdCardImpl: simulatedUnavailableGemini }),
    );
    assert.equal(outcome.outcome, "unavailable");
    if (outcome.outcome !== "unavailable") return;
    assert.equal(outcome.reason, "VERIFICATION_UNAVAILABLE");
    assert.equal(await requestStatus(result.verificationRequestId), "pending_review");
    assert.equal(await profileStatus(result.userId), "pending_review");
  });

  it("E2E-08 status token: pending polls without consuming; concurrent terminal reads deliver exactly once (SEC-30)", async () => {
    // Pending request (student three): polling must not consume the token.
    const pendingToken = await issueVerificationStatusToken(ctx.three.verificationRequestId);
    const first = await getVerificationStatusByToken(pendingToken);
    assert.equal(first.status, "pending_review");
    assert.equal(first.studentStatus, "pending_review");
    const second = await getVerificationStatusByToken(pendingToken);
    assert.equal(second.status, "pending_review");
    // Unknown token -> the same 404 (no oracle).
    await assert.rejects(
      () => getVerificationStatusByToken("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"),
      (err: unknown) => {
        assert.ok(err instanceof VerificationStatusNotFoundError);
        assert.equal((err as { status: number }).status, 404);
        return true;
      },
    );
    // Terminal request (student one, auto_verified): two CONCURRENT reads
    // against the real PGLite must deliver exactly once.
    const terminalToken = await issueVerificationStatusToken(ctx.one.verificationRequestId);
    const outcomes = await Promise.allSettled([
      getVerificationStatusByToken(terminalToken),
      getVerificationStatusByToken(terminalToken),
    ]);
    const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
    const rejected = outcomes.filter((o) => o.status === "rejected");
    assert.equal(fulfilled.length, 1, "exactly one concurrent terminal read is delivered");
    assert.equal(rejected.length, 1, "the loser gets a 404, not a second delivery");
    assert.equal(
      (fulfilled[0] as PromiseFulfilledResult<{ status: string }>).value.status,
      "auto_verified",
    );
    const loser = (rejected[0] as PromiseRejectedResult).reason as unknown;
    assert.ok(loser instanceof VerificationStatusNotFoundError);
    assert.equal((loser as { status: number }).status, 404);
    // A later refresh is 404 too — the decision was delivered once.
    await assert.rejects(
      () => getVerificationStatusByToken(terminalToken),
      (err: unknown) => {
        assert.ok(err instanceof VerificationStatusNotFoundError);
        return true;
      },
    );
  });

  it("E2E-09 login -> own status + own image -> logout -> session invalid", async () => {
    const s = STUDENTS.two;
    const { userId, verificationRequestId } = ctx.two;
    assert.equal((await sessionRowsFor(userId)).length, 0, "no session before login");
    const { token } = await signIn(s);
    assert.equal((await getSessionUserId(token))?.userId, userId);
    assert.equal((await sessionRowsFor(userId)).length, 1, "exactly one session row after login");
    // Authenticated session use: own status + own image.
    const status = await getVerificationStatus(userId);
    assert.equal(status.status, "auto_verified");
    assert.equal(status.studentStatus, "active");
    assert.equal(status.emailVerified, true);
    const headers: Record<string, string> = {};
    const image = await getMyIdImageImpl(
      { id: verificationRequestId, side: "front" },
      userId,
      {
        storage,
        setResponseHeader: (name, value) => {
          headers[name.toLowerCase()] = value;
        },
      },
    );
    assert.equal(image.fileId.length > 0, true);
    assert.equal(image.contentType, "image/png");
    assert.ok(image.signedUrl?.startsWith("https://simulated-storage.invalid/"));
    assert.equal(image.expiresInSeconds, 900);
    assert.equal(headers["cache-control"], "no-store, private");
    // Logout revokes the session: the token stops resolving and the row is gone.
    await signOut(token);
    assert.equal(await getSessionUserId(token), null);
    assert.equal((await sessionRowsFor(userId)).length, 0, "no session row after logout");
  });

  it("E2E-10 admin suspend revokes the live session; the gate refuses afterwards (SEC-33)", async () => {
    const s = STUDENTS.one;
    const { userId, verificationRequestId } = ctx.one;
    // Seed a platform admin (user row required by the admin_roles FK).
    const adminId = randomUUID();
    const now = new Date().toISOString();
    await dbq(
      `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       values ($1, 'E2E Admin', 'e2e-admin@e2e-test.example', true, $2, $2)`,
      [adminId, now],
    );
    await dbq(
      `insert into admin_roles (user_id, role, university, granted_by)
       values ($1, 'platform_admin', null, null)`,
      [adminId],
    );
    // A non-admin must be refused.
    await assert.rejects(
      () =>
        suspendStudentImpl({ userId, reason: "E2E probe" }, randomUUID(), {
          db: {
            query: async (text, params = []) => dbq(text, params),
          },
        }),
      (err: unknown) => {
        assert.equal((err as { status?: number }).status, 403);
        return true;
      },
    );
    // Live session first, then suspend.
    const { token } = await signIn(s);
    assert.equal((await getSessionUserId(token))?.userId, userId);
    const result = await suspendStudentImpl({ userId, reason: "E2E suspend probe" }, adminId, {
      db: {
        query: async (text, params = []) => dbq(text, params),
      },
    });
    assert.deepEqual(result, { userId, status: "suspended" });
    assert.equal(await profileStatus(userId), "suspended");
    // The live session is revoked immediately.
    assert.equal(await getSessionUserId(token), null);
    assert.equal((await sessionRowsFor(userId)).length, 0);
    // The live check refuses every student action, even with a valid id.
    await assert.rejects(
      () => requireActiveStudent(userId, { query: async (t, p = []) => dbq(t, p) }),
      (err: unknown) => {
        assert.ok(err instanceof StudentSuspendedError);
        assert.equal((err as { status: number }).status, 403);
        assert.equal((err as { code: string }).code, "ACCOUNT_SUSPENDED");
        return true;
      },
    );
    await assert.rejects(
      () =>
        getMyIdImageImpl({ id: verificationRequestId, side: "front" }, userId, {
          storage,
          setResponseHeader: () => undefined,
        }),
      (err: unknown) => {
        assert.ok(err instanceof StudentSuspendedError);
        return true;
      },
    );
    // A FRESH sign-in still mints a session at the auth layer (Better Auth
    // does not know profile status) — but the route gate refuses it: the
    // student is sent to /verification, never the dashboard.
    const fresh = await signIn(s);
    assert.equal((await getSessionUserId(fresh.token))?.userId, userId);
    const gate: SessionGate = {
      mode: "live",
      devMode: false,
      signedIn: true,
      userId,
      studentStatus: await profileStatus(userId),
      isAdmin: false,
    };
    assert.equal(classifyGate(gate, "student"), "verification");
    assert.equal(classifyGate(gate, "admin"), "dashboard");
    await signOut(fresh.token);
    // Second suspend is a no-op reported as already suspended.
    await assert.rejects(
      () =>
        suspendStudentImpl({ userId }, adminId, {
          db: {
            query: async (text, params = []) => dbq(text, params),
          },
        }),
      /ALREADY_SUSPENDED/,
    );
  });

  it("E2E-11 password recovery: wrong code fails; reset works; old password + old sessions die", async () => {
    const s = STUDENTS.two;
    const { userId } = ctx.two;
    resetPasswordResetLimits();
    // Keep a live session to prove revocation.
    const { token: oldToken } = await signIn(s);
    assert.equal((await getSessionUserId(oldToken))?.userId, userId);
    await requestReset(s.personalEmail, { ip: "127.0.0.1", email });
    const code = email.lastCodeFor(s.personalEmail);
    assert.ok(code, "SIMULATED email must have captured a reset code");
    const newPassword = "E2eNewPassword2";
    await assert.rejects(
      () => verifyAndReset(s.personalEmail, wrongCode(code), newPassword),
      (err: unknown) => {
        const e = err as { code?: string; status?: number };
        assert.equal(e.code, "OTP_INVALID_OR_EXPIRED");
        assert.equal(e.status, 400);
        return true;
      },
    );
    assert.deepEqual(
      await verifyAndReset(s.personalEmail, code as string, newPassword),
      { ok: true },
    );
    // Old password fails; new password logs in; the pre-reset session is revoked.
    await assert.rejects(() => signIn(s), "old password must fail after reset");
    const after = await signIn({ ...s, password: newPassword });
    assert.equal(after.userId, userId);
    assert.equal(await getSessionUserId(oldToken), null, "old session revoked by reset");
    assert.equal((await sessionRowsFor(userId)).length, 1, "only the new session remains");
    await signOut(after.token);
  });

  it("E2E-12 cross-student image access 404s; unknown id 404s; bad side 400s", async () => {
    const { userId: ownerId, verificationRequestId } = ctx.two;
    const otherId = ctx.three.userId;
    assert.notEqual(otherId, ownerId);
    await assert.rejects(
      () =>
        getMyIdImageImpl({ id: verificationRequestId, side: "front" }, otherId, {
          storage,
          setResponseHeader: () => undefined,
        }),
      (err: unknown) => {
        assert.ok(err instanceof StudentImageNotFoundError);
        assert.equal((err as { status: number }).status, 404);
        return true;
      },
    );
    await assert.rejects(
      () =>
        getMyIdImageImpl({ id: randomUUID(), side: "front" }, ownerId, {
          storage,
          setResponseHeader: () => undefined,
        }),
      (err: unknown) => {
        assert.ok(err instanceof StudentImageNotFoundError);
        return true;
      },
    );
    await assert.rejects(
      () =>
        getMyIdImageImpl(
          { id: verificationRequestId, side: "middle" as "front" },
          ownerId,
          { storage, setResponseHeader: () => undefined },
        ),
      (err: unknown) => {
        assert.ok(err instanceof StudentImageInvalidInputError);
        assert.equal((err as { status: number }).status, 400);
        return true;
      },
    );
  });

  it("E2E-13 native sign-up is disabled: signUpEmail rejects, creates no user; mount predicate matches", async () => {
    // The exact predicate the /api/auth/$ mount uses to 404 sign-up.
    assert.equal(isSignUpPath("/api/auth/sign-up/email"), true);
    assert.equal(isSignUpPath("/api/auth/sign-up"), true);
    assert.equal(isSignUpPath("/api/auth/sign-in/email"), false);
    assert.equal(isSignUpPath("/api/auth/get-session"), false);
    const before = await dbq(`select count(*)::int as n from "user"`);
    const beforeCount = Number(before[0]?.n ?? 0);
    // Better Auth itself rejects the sign-up with sign-up disabled.
    await assert.rejects(
      () =>
        testAuth.api.signUpEmail({
          body: {
            name: "E2E Should Not Exist",
            email: "e2e-should-not-exist@e2e-test.example",
            password: "E2ePassword9",
          },
        }),
      (err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        assert.match(message, /sign.?up is not enabled/i);
        return true;
      },
    );
    const afterCount = Number(
      (await dbq(`select count(*)::int as n from "user"`))[0]?.n ?? 0,
    );
    assert.equal(afterCount, beforeCount, "rejected sign-up must create no user");
    const ghost = await dbq(`select id from "user" where email = $1`, [
      "e2e-should-not-exist@e2e-test.example",
    ]);
    assert.equal(ghost.length, 0);
  });
});
