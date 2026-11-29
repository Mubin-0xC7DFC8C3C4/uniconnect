/**
 * End-to-end harness (handler level) — UniConnect registration/auth.
 *
 * Drives the REAL server modules in production order against a REAL,
 * isolated, in-memory PGLite database with the REAL migration files
 * (`migrations/0001_auth.sql` … `0005_indexes.sql` plus
 * `0012_gemini_consent.sql` and `0013_activation.sql`) applied — no fake
 * `DbPort`, no remote/production database, no live provider, no secret,
 * no network egress.
 *
 * THE NEW FLOW (registration-workflow redesign, 2026-11-29 — no Gemini,
 * no signup OTP, no status token, no student-images):
 *   register (no OTP) -> admin approves -> activation LINK by email ->
 *   open the link (creates a 60-minute activation SESSION, request
 *   `approved` -> `pending_email_verification`) -> activation OTP on
 *   the OTP page (issued after the open, by the server-function layer)
 *   -> correct code activates the account (`emailVerified`, profile
 *   `active`, request `active`, `activated_at`) -> login -> dashboard.
 * A pending / rejected / approved-but-not-yet-activated student cannot
 * sign in (`requireEmailVerification: true` in Better Auth) and the
 * route gate sends a signed-in non-active student to `/login`
 * (`classifyGate` returns `"login"`, never `"verification"`).
 *
 * WHAT IS REAL HERE:
 * - `registerStudent` / `uploadIdDocuments` (scrypt password hashing,
 *   duplicate checks, transactions) against real Postgres (PGLite).
 * - Activation link + session (`issueActivationToken` /
 *   `openActivationLink` / `resolveActivationSession`) and activation
 *   OTP (`issueActivationOtp` / `verifyActivationOtp` /
 *   `resendActivationOtp`) — real SHA-256 token hashing, real scrypt
 *   OTP hashing, TTL, attempt counting, cooldowns, session rotation.
 *   The OTP is issued explicitly after a successful open, exactly as
 *   the server-function layer does (`openActivationLink` does NOT
 *   issue the OTP itself).
 * - Password-reset OTP (`requestReset` / `verifyAndReset`) — real scrypt
 *   OTP hashing, TTL, attempt counting, cooldowns, session revocation.
 * - Admin suspend (`suspendStudentImpl`) — real role check + CTE that
 *   flips the profile, writes the audit row and revokes sessions.
 * - Login/logout — a REAL Better Auth instance (same config shape as
 *   `src/lib/auth/server.ts`: `disableSignUp: true`,
 *   `requireEmailVerification: true`, 7-day sessions, `cookieCache`
 *   disabled, bearer plugin) over the SAME PGLite via the app's own
 *   `pgliteDialect`, verifying the REAL scrypt password hash written
 *   by `registerStudent`. The app singleton itself cannot be imported
 *   under plain `node --test` (extensionless `@/` imports — see the
 *   note below), so the instance is built here from the same library
 *   + dialect + config values.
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
 *   script harness instead. Where this file needs an approved
 *   application, it simulates ONLY the decision's database effect
 *   (a direct SQL update of `verification_requests.status` to
 *   `'approved'`) and says so in a comment at each site; this file
 *   proves the downstream activation path. The decision itself is
 *   proven by `review.server.test.ts` + the HTTP harness.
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
  type DbPort,
  type RegistrationError,
} from "../registration/register.server.ts";
import {
  ACTIVATION_ALREADY_ACTIVE,
  ACTIVATION_LINK_INVALID,
  ActivationError,
  hashActivationSessionToken,
  hasLiveActivationLink,
  issueActivationToken,
  openActivationLink,
} from "../registration/activation.server.ts";
import {
  __resetRateLimitsForTests as resetActivationOtpLimits,
  issueActivationOtp,
  resendActivationOtp,
  verifyActivationOtp,
} from "../registration/activation-otp.server.ts";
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
import type { EmailAdapter, EmailMessage } from "../email.server.ts";
import type { StorageAdapter } from "../storage.server.ts";

// ── Synthetic fixtures (invented for this test — never real data) ──────────

// Minimal valid images: magic bytes + a distinct payload. The server only
// trusts magic bytes + size, so these are faithful fixtures for the
// validation path.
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
  four: {
    key: "four",
    fullName: "E2E Test Four",
    studentId: "E2E-100004",
    normalizedStudentId: "E2E100004",
    department: "CSE",
    batch: "2023",
    phone: "+8801711000004",
    personalEmail: "e2e-four@e2e-test.example",
    password: "E2ePassword4",
  },
  five: {
    key: "five",
    fullName: "E2E Test Five",
    studentId: "E2E-100005",
    normalizedStudentId: "E2E100005",
    department: "CSE",
    batch: "2023",
    phone: "+8801711000005",
    personalEmail: "e2e-five@e2e-test.example",
    password: "E2ePassword5",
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

/** The harness's real PGLite-backed DbPort — passed explicitly to every
 * activation / activation-OTP call, whose default `db` is the app
 * singleton (`getSql()`), NOT this isolated test database. */
const dbPort: DbPort = {
  query: async (text, params = []) => dbq(text, params),
};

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

async function activatedAt(userId: string): Promise<string | null> {
  const rows = await dbq(
    `select activated_at from student_profiles where user_id = $1`,
    [userId],
  );
  const value = rows[0]?.activated_at;
  return value === null || value === undefined ? null : String(value);
}

/** A 6-digit code guaranteed different from `real` (wrong-code probes). */
function wrongCode(real: string | null): string {
  return real === "000000" ? "000001" : "000000";
}

function asRegistrationError(err: unknown): RegistrationError {
  assert.ok(err instanceof Error);
  return err as RegistrationError;
}

function asCodedError(err: unknown): { code?: string; status?: number } {
  return err as { code?: string; status?: number };
}

// Real Better Auth instance over the SAME PGLite, built here because the
// app singleton (`src/lib/auth/server.ts`) cannot be imported under plain
// `node --test` (extensionless imports). Same library, same config values
// as the app singleton: email / password only, `disableSignUp: true`,
// `requireEmailVerification: true`, 7-day sessions refreshed at most
// daily, session-cookie cache disabled (revocation must be immediate),
// bearer plugin (the preview's token path). Secret is random per run,
// test-only, and never logged.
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
  emailAndPassword: {
    enabled: true,
    disableSignUp: true,
    requireEmailVerification: true,
  },
  session: {
    expiresIn: 60 * 60 * 24 * 7,
    updateAge: 60 * 60 * 24,
    cookieCache: { enabled: false },
  },
  plugins: [bearer()],
});

type SignInAttempt =
  | { ok: true; userId: string; token: string }
  | { ok: false; error: unknown };

/** Attempt a Better Auth sign-in, capturing the rejection instead of throwing. */
async function attemptSignIn(s: SyntheticStudent): Promise<SignInAttempt> {
  try {
    const res = (await testAuth.api.signInEmail({
      body: { email: s.personalEmail, password: s.password },
    })) as unknown as {
      user?: { id?: string };
      session?: { token?: string };
      token?: string;
    };
    const token = res.session?.token ?? res.token;
    const userId = res.user?.id;
    if (typeof token !== "string" || token.length === 0) {
      return { ok: false, error: new Error("sign-in returned no session token") };
    }
    if (typeof userId !== "string" || userId.length === 0) {
      return { ok: false, error: new Error("sign-in returned no user") };
    }
    return { ok: true, userId, token };
  } catch (err) {
    return { ok: false, error: err };
  }
}

/** Sign in through the real Better Auth API; returns the session token. */
async function signIn(s: SyntheticStudent): Promise<{ userId: string; token: string }> {
  const attempt = await attemptSignIn(s);
  if (!attempt.ok) {
    const detail =
      attempt.error instanceof Error ? attempt.error.message : String(attempt.error);
    assert.fail(`sign-in must succeed: ${detail}`);
  }
  return { userId: attempt.userId, token: attempt.token };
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

// ── Activation-flow helpers (shared by the activation tests) ───────────────

/**
 * Simulate ONLY the admin decision's database effect: the request becomes
 * `approved`. The decision itself (review CTE, audit row, approval email)
 * is NOT proven here — it cannot be imported under plain `node --test`
 * (see the file header) and is proven by `review.server.test.ts` + the
 * HTTP harness. This file proves the downstream activation path.
 */
async function approveRequest(verificationRequestId: string): Promise<void> {
  const moved = await dbq(
    `update verification_requests set status = 'approved'
      where id = $1 and status = 'pending_review' returning id`,
    [verificationRequestId],
  );
  assert.equal(moved.length, 1, "approval simulation must move exactly one request");
}

async function liveActivationLinks(verificationRequestId: string): Promise<number> {
  const rows = await dbq(
    `select count(*)::int as n from activation_tokens
      where verification_request_id = $1 and consumed_at is null and expires_at > now()`,
    [verificationRequestId],
  );
  return Number(rows[0]?.n ?? 0);
}

async function liveActivationSessions(verificationRequestId: string): Promise<number> {
  const rows = await dbq(
    `select count(*)::int as n from activation_sessions
      where verification_request_id = $1 and consumed_at is null and expires_at > now()`,
    [verificationRequestId],
  );
  return Number(rows[0]?.n ?? 0);
}

/** Approve (simulated, see above) + issue the link + open it once. */
async function approveAndOpen(
  s: SyntheticStudent,
  userId: string,
  verificationRequestId: string,
): Promise<{ linkToken: string; sessionToken: string }> {
  await approveRequest(verificationRequestId);
  assert.equal(await requestStatus(verificationRequestId), "approved");
  const linkToken = await issueActivationToken(verificationRequestId, userId, {
    db: dbPort,
  });
  assert.equal(await liveActivationLinks(verificationRequestId), 1, "exactly one live link");
  assert.equal(await hasLiveActivationLink(verificationRequestId, { db: dbPort }), true);
  const opened = await openActivationLink(linkToken, { db: dbPort });
  assert.equal(opened.resumed, false, "first open creates a fresh session");
  assert.equal(opened.userId, userId);
  assert.equal(opened.email, s.personalEmail);
  assert.equal(opened.verificationRequestId, verificationRequestId);
  assert.equal(await requestStatus(verificationRequestId), "pending_email_verification");
  assert.equal(await liveActivationLinks(verificationRequestId), 0, "link consumed by the open");
  assert.equal(await liveActivationSessions(verificationRequestId), 1, "exactly one live session");
  return { linkToken, sessionToken: opened.sessionToken };
}

/** Issue an activation OTP (what the server-function layer does after a
 * successful open) and read the code back from the SIMULATED email. */
async function issueOtpCode(s: SyntheticStudent, userId: string): Promise<string> {
  assert.deepEqual(
    await issueActivationOtp(
      { userId, email: s.personalEmail },
      { ip: "127.0.0.1", email, db: dbPort },
    ),
    { ok: true },
  );
  const code = email.lastCodeFor(s.personalEmail);
  assert.ok(code, "SIMULATED email must have captured an activation code");
  assert.match(code, /^\d{6}$/);
  return code;
}

/** Assert the account is fully active after a successful activation OTP. */
async function assertActivated(userId: string, verificationRequestId: string): Promise<void> {
  assert.equal(await emailVerified(userId), true);
  assert.equal(await profileStatus(userId), "active");
  assert.equal(await requestStatus(verificationRequestId), "active");
  assert.ok(await activatedAt(userId), "activated_at must be set");
}

/** Read the route-gate state for a student from the REAL database. */
async function gateFor(userId: string): Promise<SessionGate> {
  const profileRows = await dbq(
    `select status from student_profiles where user_id = $1`,
    [userId],
  );
  const requestRows = await dbq(
    `select status from verification_requests where user_id = $1 order by submitted_at desc limit 1`,
    [userId],
  );
  const adminRows = await dbq(
    `select 1 from admin_roles where user_id = $1 limit 1`,
    [userId],
  );
  return {
    mode: "live",
    devMode: false,
    signedIn: true,
    userId,
    studentStatus:
      profileRows.length > 0 ? String(profileRows[0].status) : null,
    requestStatus:
      requestRows.length > 0 ? String(requestRows[0].status) : null,
    isAdmin: adminRows.length > 0,
  };
}

// Per-student workflow state, filled in as the narrative runs.
const ctx: Record<
  string,
  {
    userId: string;
    verificationRequestId: string;
    linkToken?: string;
    sessionToken?: string;
    code?: string;
  }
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
      // (stashed 2026-11-28); 0012 records Gemini consent (legacy
      // column, still applied); 0013 adds the activation link/session
      // tables, the 'activation' OTP purpose and the
      // pending_email_verification/active request states.
      "0012_gemini_consent.sql",
      "0013_activation.sql",
    ]) {
      await pg.exec(readFileSync(join(root, "migrations", name), "utf8"));
    }
    resetActivationOtpLimits();
    resetPasswordResetLimits();
    // Sanity: the auth tables the Better Auth instance needs must exist.
    const tables = await dbq(
      `select table_name from information_schema.tables where table_schema = 'public' and table_name in ('user', 'account', 'session', 'student_profiles', 'verification_requests', 'otp_codes', 'id_documents', 'verification_status_tokens', 'admin_roles', 'activation_tokens', 'activation_sessions')`,
    );
    assert.equal(tables.length, 11, "all eleven workflow tables must exist after migrations");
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
    // No OTP is issued at registration in the new flow (OTP is
    // OTP-on-approval, after the activation link is opened).
    const otpRows = await dbq(
      `select id from otp_codes where user_id = $1`,
      [result.userId],
    );
    assert.equal(otpRows.length, 0, "registration must issue no OTP");
    // No Gemini consent is recorded: `registerStudent` no longer inserts
    // `gemini_consent` (Gemini is removed; the column keeps its default).
    const consentRows = await dbq(
      `select gemini_consent from verification_requests where id = $1`,
      [result.verificationRequestId],
    );
    assert.equal(consentRows[0]?.gemini_consent, false, "no gemini_consent recorded");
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

  it("E2E-04 activation OTP after approval (SIMULATED email): wrong code 400, resend cooldown 429, correct code activates", async () => {
    const s = STUDENTS.one;
    const { userId, verificationRequestId } = ctx.one;
    // Registration issued no OTP (proven in E2E-01) and approval has not
    // happened yet: no activation OTP exists for this student.
    assert.equal(
      Number(
        (await dbq(`select count(*)::int as n from otp_codes where user_id = $1 and purpose = 'activation'`, [userId]))[0]?.n ?? 0,
      ),
      0,
    );
    // Admin approval is simulated by its database effect only (see
    // `approveRequest`); the decision itself is proven elsewhere.
    const { linkToken, sessionToken } = await approveAndOpen(s, userId, verificationRequestId);
    ctx.one.linkToken = linkToken;
    ctx.one.sessionToken = sessionToken;
    // The OTP is issued explicitly after the open (what the
    // server-function layer does — `openActivationLink` does not issue it).
    const code = await issueOtpCode(s, userId);
    ctx.one.code = code;
    assert.equal(email.sent.filter((m) => m.to === s.personalEmail).length, 1);
    // Wrong code -> same 400 as an expired/missing code, account stays inactive.
    await assert.rejects(
      () => verifyActivationOtp({ sessionToken, code: wrongCode(code) }, { db: dbPort }),
      (err: unknown) => {
        const e = asCodedError(err);
        assert.equal(e.code, "OTP_INVALID_OR_EXPIRED");
        assert.equal(e.status, 400);
        return true;
      },
    );
    assert.equal(await emailVerified(userId), false);
    // Immediate resend -> 429 cooldown (60 s/email).
    await assert.rejects(
      () => resendActivationOtp(sessionToken, { ip: "127.0.0.1", email, db: dbPort }),
      (err: unknown) => {
        const e = asCodedError(err);
        assert.equal(e.code, "OTP_COOLDOWN");
        assert.equal(e.status, 429);
        return true;
      },
    );
    // Correct code -> the account activates: email verified, profile
    // active, request active, activated_at set. Only now may the student
    // sign in.
    assert.deepEqual(
      await verifyActivationOtp({ sessionToken, code }, { db: dbPort }),
      { ok: true },
    );
    await assertActivated(userId, verificationRequestId);
    // The OTP row and the activation session are both consumed.
    const otpRows = await dbq(
      `select consumed_at from otp_codes where user_id = $1 and purpose = 'activation'`,
      [userId],
    );
    assert.equal(otpRows.length, 1);
    assert.ok(otpRows[0]?.consumed_at !== null, "OTP row consumed");
    const sessionRows = await dbq(
      `select consumed_at from activation_sessions where verification_request_id = $1`,
      [verificationRequestId],
    );
    assert.equal(sessionRows.length, 1);
    assert.ok(sessionRows[0]?.consumed_at !== null, "activation session consumed");
    // The activation wrote its audit row.
    const auditRows = await dbq(
      `select action from audit_logs where target_user_id = $1 and action = 'ACTIVATION_COMPLETED'`,
      [userId],
    );
    assert.equal(auditRows.length, 1);
  });

  it("E2E-05 expired activation OTP fails with the same 400 (no oracle)", async () => {
    const s = STUDENTS.two;
    const result = await registerStudent(registrationInput(s));
    ctx.two = { userId: result.userId, verificationRequestId: result.verificationRequestId };
    const { linkToken, sessionToken } = await approveAndOpen(
      s,
      result.userId,
      result.verificationRequestId,
    );
    ctx.two.linkToken = linkToken;
    ctx.two.sessionToken = sessionToken;
    const code = await issueOtpCode(s, result.userId);
    ctx.two.code = code;
    // A wrong code and an expired code must be indistinguishable: both
    // return the same 400. Probe the wrong code first and record it.
    let wrongCodeError = "";
    await assert.rejects(
      () => verifyActivationOtp({ sessionToken, code: wrongCode(code) }, { db: dbPort }),
      (err: unknown) => {
        wrongCodeError = asCodedError(err).code ?? "";
        assert.equal(wrongCodeError, "OTP_INVALID_OR_EXPIRED");
        assert.equal(asCodedError(err).status, 400);
        return true;
      },
    );
    // Expire the row directly (test manipulation of its own isolated DB).
    await dbq(
      `update otp_codes set expires_at = now() - interval '1 minute'
        where user_id = $1 and purpose = 'activation'`,
      [result.userId],
    );
    await assert.rejects(
      () => verifyActivationOtp({ sessionToken, code }, { db: dbPort }),
      (err: unknown) => {
        const e = asCodedError(err);
        assert.equal(e.code, "OTP_INVALID_OR_EXPIRED");
        assert.equal(e.status, 400);
        assert.equal(e.code, wrongCodeError, "expired and wrong codes share one code");
        return true;
      },
    );
    assert.equal(await emailVerified(result.userId), false);
    assert.equal(await profileStatus(result.userId), "pending_review");
    assert.equal(await requestStatus(result.verificationRequestId), "pending_email_verification");
  });

  it("E2E-06 activation link resilience: re-opening the link while the session is live returns a rotated session (no second session)", async () => {
    const s = STUDENTS.three;
    const result = await registerStudent(registrationInput(s));
    ctx.three = { userId: result.userId, verificationRequestId: result.verificationRequestId };
    // No ID upload is needed for the activation path itself; upload is
    // already proven in E2E-03.
    const { linkToken, sessionToken: sessionA } = await approveAndOpen(
      s,
      result.userId,
      result.verificationRequestId,
    );
    ctx.three.linkToken = linkToken;
    // Re-open the SAME (now consumed) link while session A is live:
    // the session is ROTATED — a new plaintext, resumed: true.
    const reopened = await openActivationLink(linkToken, { db: dbPort });
    assert.equal(reopened.resumed, true);
    assert.notEqual(reopened.sessionToken, sessionA, "rotated session must differ");
    assert.equal(reopened.userId, result.userId);
    assert.equal(reopened.verificationRequestId, result.verificationRequestId);
    // Exactly ONE live session exists for the request, and it is the new
    // one — the old session was consumed by the rotation, never a second
    // independent session.
    assert.equal(await liveActivationSessions(result.verificationRequestId), 1);
    const oldSessionRows = await dbq(
      `select consumed_at from activation_sessions where session_token_hash = $1`,
      [hashActivationSessionToken(sessionA)],
    );
    assert.equal(oldSessionRows.length, 1);
    assert.ok(oldSessionRows[0]?.consumed_at !== null, "old session consumed by rotation");
    const newSessionRows = await dbq(
      `select consumed_at from activation_sessions where session_token_hash = $1`,
      [hashActivationSessionToken(reopened.sessionToken)],
    );
    assert.equal(newSessionRows.length, 1);
    assert.equal(newSessionRows[0]?.consumed_at, null, "new session is live");
    // The OTP verifies with the NEW (rotated) session token.
    const code = await issueOtpCode(s, result.userId);
    assert.deepEqual(
      await verifyActivationOtp({ sessionToken: reopened.sessionToken, code }, { db: dbPort }),
      { ok: true },
    );
    await assertActivated(result.userId, result.verificationRequestId);
    ctx.three.sessionToken = reopened.sessionToken;
    ctx.three.code = code;

    // Expired session: a fresh student whose session has expired cannot
    // re-open the link — the generic invalid-link error, no oracle.
    const s4 = STUDENTS.four;
    const result4 = await registerStudent(registrationInput(s4));
    ctx.four = { userId: result4.userId, verificationRequestId: result4.verificationRequestId };
    const opened4 = await approveAndOpen(
      s4,
      result4.userId,
      result4.verificationRequestId,
    );
    ctx.four.linkToken = opened4.linkToken;
    ctx.four.sessionToken = opened4.sessionToken;
    await dbq(
      `update activation_sessions set expires_at = now() - interval '1 minute'
        where verification_request_id = $1 and consumed_at is null`,
      [result4.verificationRequestId],
    );
    await assert.rejects(
      () => openActivationLink(opened4.linkToken, { db: dbPort }),
      (err: unknown) => {
        assert.ok(err instanceof ActivationError);
        assert.equal(asCodedError(err).code, ACTIVATION_LINK_INVALID);
        assert.equal(asCodedError(err).status, 404);
        return true;
      },
    );
    // Student four is left approved-but-not-email-verified (request
    // pending_email_verification, email unverified) — the gate case
    // E2E-12 needs.
    assert.equal(await requestStatus(result4.verificationRequestId), "pending_email_verification");
    assert.equal(await emailVerified(result4.userId), false);
  });

  it("E2E-08 reused activation link and OTP are rejected", async () => {
    const s = STUDENTS.one;
    const { userId, verificationRequestId, linkToken, sessionToken, code } = ctx.one;
    assert.ok(linkToken && sessionToken && code, "E2E-04 must have stored the activation material");
    assert.equal(await requestStatus(verificationRequestId), "active");
    // Re-opening the link after a successful activation is rejected: the
    // link is consumed and the account is already active. The code is
    // one of the two documented rejections, never a new session.
    await assert.rejects(
      () => openActivationLink(linkToken, { db: dbPort }),
      (err: unknown) => {
        const e = asCodedError(err);
        assert.ok(
          e.code === ACTIVATION_LINK_INVALID || e.code === ACTIVATION_ALREADY_ACTIVE,
          `expected ${ACTIVATION_LINK_INVALID} or ${ACTIVATION_ALREADY_ACTIVE}, got ${e.code}`,
        );
        assert.ok(e.status === 404 || e.status === 409);
        return true;
      },
    );
    assert.equal(await liveActivationSessions(verificationRequestId), 0, "no live session after reuse");
    // A second verify with the SAME code is rejected. NOTE (deviation
    // from the brief's expectation of 400 OTP_INVALID_OR_EXPIRED): the
    // activation session was consumed when the OTP activated the
    // account, so `verifyActivationOtp` fails at session resolution
    // BEFORE it ever looks the code up, and reports the session's
    // generic 404 `VERIFICATION_NOT_FOUND`. The code is still
    // unusable — the rejection is proven here with the code the
    // implementation actually returns.
    await assert.rejects(
      () => verifyActivationOtp({ sessionToken, code }, { db: dbPort }),
      (err: unknown) => {
        const e = asCodedError(err);
        assert.equal(e.code, "VERIFICATION_NOT_FOUND");
        assert.equal(e.status, 404);
        return true;
      },
    );
    assert.equal(await emailVerified(userId), true, "account stays active");
    assert.equal(await profileStatus(userId), "active");
    void s;
  });

  it("E2E-09 pending student cannot log in; active student can log in and the gate allows the dashboard; logout invalidates the session", async () => {
    // (a) A pending student (registered, never approved) attempting
    // Better Auth sign-in is DENIED — `requireEmailVerification: true`
    // — and no session is created.
    const s5 = STUDENTS.five;
    const result5 = await registerStudent(registrationInput(s5));
    ctx.five = { userId: result5.userId, verificationRequestId: result5.verificationRequestId };
    assert.equal((await sessionRowsFor(result5.userId)).length, 0, "no session before login");
    const denied = await attemptSignIn(s5);
    assert.equal(denied.ok, false, "pending student sign-in must be denied");
    if (!denied.ok) {
      const message = denied.error instanceof Error ? denied.error.message : String(denied.error);
      assert.match(message, /verif/i, "denial must mention email verification");
    }
    assert.equal((await sessionRowsFor(result5.userId)).length, 0, "denied sign-in creates no session");
    assert.equal(await emailVerified(result5.userId), false);

    // (b) Complete the activation for student two (approved in E2E-05,
    // session still live, OTP expired there): resend a fresh code via
    // the live session and verify it. The cooldown from E2E-05 is
    // cleared with the test helper — the cooldown itself was already
    // proven in E2E-04.
    const s2 = STUDENTS.two;
    const { userId: userId2, verificationRequestId: requestId2 } = ctx.two;
    const sessionToken2 = ctx.two.sessionToken;
    assert.ok(sessionToken2, "E2E-05 must have stored the live session token");
    resetActivationOtpLimits();
    assert.deepEqual(
      await resendActivationOtp(sessionToken2, { ip: "127.0.0.1", email, db: dbPort }),
      { ok: true, alreadyVerified: false },
    );
    const code2 = email.lastCodeFor(s2.personalEmail);
    assert.ok(code2, "SIMULATED email must have captured the resent code");
    assert.match(code2, /^\d{6}$/);
    assert.deepEqual(
      await verifyActivationOtp({ sessionToken: sessionToken2, code: code2 }, { db: dbPort }),
      { ok: true },
    );
    await assertActivated(userId2, requestId2);
    // The same student now signs in successfully, and the gate allows
    // the student area (fed with gate state read from the REAL database).
    assert.equal((await sessionRowsFor(userId2)).length, 0, "no session before login");
    const { token } = await signIn(s2);
    assert.equal((await getSessionUserId(token))?.userId, userId2);
    assert.equal((await sessionRowsFor(userId2)).length, 1, "exactly one session row after login");
    assert.equal(classifyGate(await gateFor(userId2), "student"), "allow");

    // (c) Logout revokes the session: the token stops resolving and the
    // row is gone.
    await signOut(token);
    assert.equal(await getSessionUserId(token), null);
    assert.equal((await sessionRowsFor(userId2)).length, 0, "no session row after logout");
  });

  it("E2E-10 admin suspend revokes the live session; the gate refuses afterwards (SEC-33)", async () => {
    const s = STUDENTS.one;
    const { userId, verificationRequestId } = ctx.one;
    // Seed a platform admin (user row required by the admin_roles FK).
    // `emailVerified = true` mirrors `scripts/bootstrap-admin.mjs`, so
    // the admin is unaffected by `requireEmailVerification: true`.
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
          db: dbPort,
        }),
      (err: unknown) => {
        assert.equal((err as { status?: number }).status, 403);
        return true;
      },
    );
    // Live session first, then suspend. Student one was activated in
    // E2E-04, so suspend (active-only) applies and sign-in works.
    const { token } = await signIn(s);
    assert.equal((await getSessionUserId(token))?.userId, userId);
    const result = await suspendStudentImpl({ userId, reason: "E2E suspend probe" }, adminId, {
      db: dbPort,
    });
    assert.deepEqual(result, { userId, status: "suspended" });
    assert.equal(await profileStatus(userId), "suspended");
    // The live session is revoked immediately.
    assert.equal(await getSessionUserId(token), null);
    assert.equal((await sessionRowsFor(userId)).length, 0);
    // The live check refuses every student action, even with a valid id.
    await assert.rejects(
      () => requireActiveStudent(userId, dbPort),
      (err: unknown) => {
        assert.ok(err instanceof StudentSuspendedError);
        assert.equal((err as { status: number }).status, 403);
        assert.equal((err as { code: string }).code, "ACCOUNT_SUSPENDED");
        return true;
      },
    );
    // A FRESH sign-in still mints a session at the auth layer (Better Auth
    // does not know profile status) — but the route gate refuses it: the
    // student is sent to /login, never the dashboard. (The old
    // "verification" decision no longer exists.)
    const fresh = await signIn(s);
    assert.equal((await getSessionUserId(fresh.token))?.userId, userId);
    const gate = await gateFor(userId);
    assert.equal(classifyGate(gate, "student"), "login");
    assert.equal(classifyGate(gate, "admin"), "dashboard");
    await signOut(fresh.token);
    // Second suspend is a no-op reported as already suspended.
    await assert.rejects(
      () =>
        suspendStudentImpl({ userId }, adminId, {
          db: dbPort,
        }),
      /ALREADY_SUSPENDED/,
    );
    void verificationRequestId;
  });

  it("E2E-11 password recovery: wrong code fails; reset works; old password + old sessions die", async () => {
    const s = STUDENTS.two;
    const { userId } = ctx.two;
    resetPasswordResetLimits();
    // Keep a live session to prove revocation. Student two was
    // activated in E2E-09, so sign-in works.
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

  it("E2E-12 pending, rejected, and unverified students cannot access the Dashboard (gate)", async () => {
    // Pending student (registered in E2E-09, never approved).
    const five = ctx.five;
    assert.equal(await profileStatus(five.userId), "pending_review");
    assert.equal(classifyGate(await gateFor(five.userId), "student"), "login");
    // Rejected student: the same student's profile + request are set to
    // 'rejected' directly in SQL (the reject decision itself is proven
    // by review.server.test.ts + the HTTP harness, as in E2E-04/05).
    await dbq(`update student_profiles set status = 'rejected' where user_id = $1`, [
      five.userId,
    ]);
    await dbq(
      `update verification_requests set status = 'rejected' where id = $1`,
      [five.verificationRequestId],
    );
    assert.equal(await profileStatus(five.userId), "rejected");
    assert.equal(classifyGate(await gateFor(five.userId), "student"), "login");
    // Approved-but-not-email-verified student (student four, E2E-06:
    // request pending_email_verification, email unverified, session expired).
    const four = ctx.four;
    assert.equal(await requestStatus(four.verificationRequestId), "pending_email_verification");
    assert.equal(await emailVerified(four.userId), false);
    assert.equal(classifyGate(await gateFor(four.userId), "student"), "login");
    // Active student: the gate allows the student area.
    const three = ctx.three;
    assert.equal(await profileStatus(three.userId), "active");
    assert.equal(classifyGate(await gateFor(three.userId), "student"), "allow");
    // (Sign-in denial for the unverified states is already proven in
    // E2E-09 for pending; this test asserts the gate, not a second
    // sign-in.)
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
