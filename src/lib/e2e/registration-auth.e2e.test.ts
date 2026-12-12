/**
 * End-to-end harness (handler level) — UniConnect registration/auth.
 *
 * Drives the REAL server modules in production order against a REAL,
 * isolated, in-memory PGLite database with the REAL migration files
 * (`migrations/0001_auth.sql` … `0005_indexes.sql` plus
 * `0012_gemini_consent.sql` and `0013_activation.sql`, `0019`, `0020`
 * and `0021`) applied — no fake
 * `DbPort`, no remote/production database, no live provider, no secret,
 * no network egress.
 *
 * THE RESTORED FLOW (owner brief 2026-11-30 §3 — supersedes BOTH the
 * 2026-11-29 activation-link redesign AND the 2026-11-30 12:11
 * direct-login correction; no Gemini, no signup OTP, no status token):
 *   register (no OTP) -> admin approves (request `approved`, profile
 *   STAYS `pending_review`, `emailVerified` stays false — approval
 *   alone does NOT grant login) -> activation-link email (7-day
 *   single-use SHA-256-hashed token) -> link open consumes the link,
 *   creates a 60-minute session, request -> `pending_email_verification`
 *   -> OTP (6-digit, 10-min, 5 attempts, single-use) -> correct code
 *   activates the account (request `active`, profile `active` +
 *   `activated_at`, `emailVerified`) -> login with the existing email +
 *   password -> dashboard. A pending / rejected / approved-but-not-yet-
 *   activated student cannot sign in (`requireEmailVerification: true`
 *   in Better Auth) and the route gate sends a signed-in non-active
 *   student to `/login` (`classifyGate` returns `"login"`).
 * A rejected applicant may re-register with the same email + own
 * student ID (migration 0020) — OTP-GATED by migration 0021 (owner
 * decision H1): the applicant must first prove inbox ownership via a
 * 6-digit code (`requestReregistrationOtp` / `verifyReregistrationOtp`)
 * and present the single-use 30-minute token; without it the submit is
 * refused with the generic duplicate. The old request stays `rejected`,
 * a NEW `pending_review` request opens on the SAME user row, and the new
 * application goes through the same approval -> link -> OTP chain.
 *
 * WHAT IS REAL HERE:
 * - `registerStudent` / `uploadIdDocuments` (scrypt password hashing,
 *   duplicate checks, transactions, re-registration) against real
 *   Postgres (PGLite).
 * - The approval decision's database effect, simulated by direct SQL
 *   in `approveRequest` / `rejectRequest` (see below): request status,
 *   the activation-token row (hashed, 7-day expiry — exactly what the
 *   decision CTE in `src/lib/admin/review.server.ts` inserts), and the
 *   captured approval email carrying the link. The decision CTE itself
 *   cannot be imported under plain `node --test`; it is proven by
 *   `review.server.test.ts` + the HTTP harness.
 * - The link-open + OTP half is REAL code, not simulated:
 *   `openActivationLink` / `issueActivationOtp` / `verifyActivationOtp`
 *   / `resendActivationOtp` (real scrypt OTP hashing, TTL, attempt
 *   counting, cooldowns, session consumption) run against the same
 *   PGLite via an explicit `dbPort` + PGLite transaction runner.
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
 *   what the real code would send (the password-reset OTP code and the
 *   activation OTP code are extracted from the recorded message text —
 *   the same capture seam the unit tests use; the approval email's
 *   activation LINK is likewise read back from the captured text).
 *   No email ever leaves this process. The approval email itself is
 *   sent by `decideApplicationImpl`, which cannot be imported here
 *   (see below); its content (activation link + verification code,
 *   no direct-login promise) is pinned by source in
 *   `review.server.test.ts`, and `approveRequest` below reproduces
 *   ONLY its database effect + the captured link message.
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
 *   (the `approveRequest` / `rejectRequest` helpers: the request
 *   status, the hashed activation-token row, and the captured
 *   approval email) and says so in a comment at each site; this file
 *   proves the downstream link -> OTP -> login path with the REAL
 *   activation modules. The decision itself is proven by
 *   `review.server.test.ts` + the HTTP harness.
 * - Real Brevo delivery of the approval / OTP emails is NOT proven
 *   here (capture adapter only) — live-only, see the HTTP harness.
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
  generateActivationToken,
  hashActivationToken,
  openActivationLink,
} from "../registration/activation.server.ts";
import {
  __resetRateLimitsForTests as resetActivationOtpLimits,
  issueActivationOtp,
  resendActivationOtp,
  verifyActivationOtp,
} from "../registration/activation-otp.server.ts";
import {
  __resetRateLimitsForTests as resetReregistrationOtpLimits,
  requestReregistrationOtp,
  verifyReregistrationOtp,
} from "../registration/reregistration-otp.server.ts";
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
  six: {
    key: "six",
    fullName: "E2E Test Six",
    studentId: "E2E-100006",
    normalizedStudentId: "E2E100006",
    department: "CSE",
    batch: "2023",
    phone: "+8801711000006",
    personalEmail: "e2e-six@e2e-test.example",
    password: "E2ePassword6",
  },
  seven: {
    key: "seven",
    fullName: "E2E Test Seven",
    studentId: "E2E-100007",
    normalizedStudentId: "E2E100007",
    department: "CSE",
    batch: "2023",
    phone: "+8801711000007",
    personalEmail: "e2e-seven@e2e-test.example",
    password: "E2ePassword7",
  },
  eight: {
    key: "eight",
    fullName: "E2E Test Eight",
    studentId: "E2E-100008",
    normalizedStudentId: "E2E100008",
    department: "CSE",
    batch: "2023",
    phone: "+8801711000008",
    personalEmail: "e2e-eight@e2e-test.example",
    password: "E2ePassword8",
  },
  nine: {
    key: "nine",
    fullName: "E2E Test Nine",
    studentId: "E2E-100009",
    normalizedStudentId: "E2E100009",
    department: "CSE",
    batch: "2023",
    phone: "+8801711000009",
    personalEmail: "e2e-nine@e2e-test.example",
    password: "E2ePassword9",
  },
  ten: {
    key: "ten",
    fullName: "E2E Test Ten",
    studentId: "E2E-100010",
    normalizedStudentId: "E2E100010",
    department: "CSE",
    batch: "2023",
    phone: "+8801711000010",
    personalEmail: "e2e-ten@e2e-test.example",
    password: "E2ePassword10",
  },
  eleven: {
    key: "eleven",
    fullName: "E2E Test Eleven",
    studentId: "E2E-100011",
    normalizedStudentId: "E2E100011",
    department: "CSE",
    batch: "2023",
    phone: "+8801711000011",
    personalEmail: "e2e-eleven@e2e-test.example",
    password: "E2ePassword11",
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

  /** Latest activation-link token sent to `to`, or null when none was sent. */
  lastLinkTokenFor(to: string): string | null {
    const match = [...this.sent].reverse().find((m) => m.to === to);
    if (!match) return null;
    const token = match.text.match(/\/activate\?token=([A-Za-z0-9_-]{43})/)?.[1] ?? null;
    return token;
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

/** Transaction runner over the shared PGLite, for activation calls that
 * take a `tx` (their default `withTransaction` uses the app singleton,
 * NOT this isolated test database — same reason `dbPort` exists).
 * Mirrors the `txRunnerFor` in `stage-b.e2e.test.ts`. */
async function txRunner<T>(fn: (db: DbPort) => Promise<T>): Promise<T> {
  return pg.transaction(async (trx) => {
    const port: DbPort = {
      query: async (text, params = []) =>
        (await (trx as unknown as PGlite).query(text, params))
          .rows as Record<string, unknown>[],
    };
    return fn(port);
  });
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

// ── Decision-effect helpers (shared by the approval tests) ─────────────────

/**
 * Simulate ONLY the admin APPROVE decision's database effect, in full:
 * the request becomes `approved`, ONE activation-token row is inserted
 * (SHA-256 hash only, 7-day expiry — exactly what the decision CTE in
 * `src/lib/admin/review.server.ts` inserts via its $13 parameter), the
 * approval-email outcome is recorded as `sent`, and the approval email
 * (link + "you will then receive a verification code") is captured in
 * the SIMULATED email adapter — mirroring `buildActivationEmailMessage`.
 * The profile STAYS `pending_review` and `"emailVerified"` stays false:
 * approval alone does NOT activate the account. The decision itself
 * (review CTE, audit row, direct send) is NOT proven here — it cannot
 * be imported under plain `node --test` (see the file header) and is
 * proven by `review.server.test.ts` + the HTTP harness. This file
 * proves the downstream link -> OTP -> login path with the REAL
 * activation modules. Returns the PLAINTEXT token once (the capture
 * seam, like a student reading their inbox) — it is never stored.
 */
async function approveRequest(
  verificationRequestId: string,
): Promise<{ activationToken: string; userId: string }> {
  const moved = await dbq(
    `update verification_requests set status = 'approved', decided_at = now()
      where id = $1 and status = 'pending_review' returning id, user_id`,
    [verificationRequestId],
  );
  assert.equal(moved.length, 1, "approval simulation must move exactly one request");
  const userId = String(moved[0].user_id);
  const activationToken = generateActivationToken();
  await dbq(
    `insert into activation_tokens
       (token_hash, verification_request_id, user_id, expires_at)
     values ($1, $2, $3, now() + interval '7 days')`,
    [hashActivationToken(activationToken), verificationRequestId, userId],
  );
  await dbq(
    `update verification_requests
        set activation_email_status = 'sent', activation_email_sent_at = now()
      where id = $1`,
    [verificationRequestId],
  );
  const profile = await dbq(
    `select personal_email, full_name from student_profiles where user_id = $1`,
    [userId],
  );
  const recipient = String(profile[0]?.personal_email ?? "");
  const name = String(profile[0]?.full_name ?? "");
  const activationUrl = `https://uniconnect.tahmidanwarmubin.workers.dev/activate?token=${activationToken}`;
  await email.send({
    to: recipient,
    subject: "Your UniConnect application was approved — activate your account",
    text:
      `Dear ${name},\n\n` +
      `Your UniConnect application has been approved. To activate your account, open the link below — ` +
      `you will then receive a verification code by email to enter on the page. The link expires in 7 days and can only be used once.\n\n` +
      `${activationUrl}\n\n` +
      `If you did not apply to UniConnect, ignore this email.\n\n` +
      `— UniConnect, Metropolitan University`,
  });
  return { activationToken, userId };
}

/**
 * Simulate ONLY the reject decision's database effect: the request +
 * profile become `rejected` with a reason, and the applicant's live
 * sessions are revoked — exactly what the decision CTE in
 * `src/lib/admin/review.server.ts` writes on REJECT. The decision
 * itself (outbox enqueue of the rejection email) is proven elsewhere;
 * no rejection email is captured here. A rejection mints NO activation
 * token, session, or OTP.
 */
async function rejectRequest(verificationRequestId: string, reason: string): Promise<void> {
  const moved = await dbq(
    `update verification_requests set status = 'rejected', decision_reason = $2, decided_at = now()
      where id = $1 and status = 'pending_review' returning id, user_id`,
    [verificationRequestId, reason],
  );
  assert.equal(moved.length, 1, "rejection simulation must move exactly one request");
  const userId = String(moved[0].user_id);
  const profile = await dbq(
    `update student_profiles set status = 'rejected', rejection_reason = $2, updated_at = now()
      where user_id = $1 returning user_id`,
    [userId, reason],
  );
  assert.equal(profile.length, 1, "rejection simulation must reject the profile");
  await dbq(`delete from "session" where "userId" = $1`, [userId]);
}

/**
 * Open an approval link (REAL `openActivationLink`) and issue the OTP
 * (REAL `issueActivationOtp`, the same call the `/activate` wrapper
 * makes on a fresh open). Returns the live session token + the code
 * captured from the SIMULATED email. `resetActivationOtpLimits` is
 * called first so the 60 s/email cooldown from an earlier test never
 * leaks into this one (each call simulates a fresh minute).
 */
async function openLinkAndIssueOtp(
  activationToken: string,
  s: SyntheticStudent,
  userId: string,
): Promise<{ sessionToken: string; code: string }> {
  resetActivationOtpLimits();
  const opened = await openActivationLink(activationToken, {
    db: dbPort,
    tx: txRunner,
  });
  assert.equal(opened.resumed, false, "a fresh link open must not be a resume");
  assert.equal(opened.userId, userId);
  assert.equal(opened.email, s.personalEmail);
  const requestId = opened.verificationRequestId;
  assert.equal(
    await requestStatus(requestId),
    "pending_email_verification",
    "opening the link must move the request to pending_email_verification",
  );
  const sessions = await dbq(
    `select count(*)::int as n from activation_sessions
      where verification_request_id = $1 and consumed_at is null and expires_at > now()`,
    [requestId],
  );
  assert.equal(Number(sessions[0]?.n ?? -1), 1, "exactly one live activation session must exist");
  await issueActivationOtp(
    { userId, email: s.personalEmail },
    { ip: "127.0.0.1", email, db: dbPort, tx: txRunner },
  );
  const code = email.lastCodeFor(s.personalEmail);
  assert.ok(code, "SIMULATED email must have captured an activation code");
  return { sessionToken: opened.sessionToken, code: code as string };
}

/** Verify an activation OTP (REAL `verifyActivationOtp`) and assert success. */
async function completeActivation(sessionToken: string, code: string): Promise<void> {
  assert.deepEqual(
    await verifyActivationOtp({ sessionToken, code }, { db: dbPort, tx: txRunner }),
    { ok: true },
  );
}

/**
 * Assert NO LIVE activation artefacts remain for a request: the link
 * token is consumed (the row itself is PRESERVED — single-use means
 * consumed, never deleted), the session is consumed, and every
 * activation OTP for the user is consumed. Consumed rows are asserted
 * explicitly so a test cannot pass by the rows having vanished.
 */
async function assertNoLiveActivationArtifacts(
  userId: string,
  verificationRequestId: string,
): Promise<void> {
  const tokens = await dbq(
    `select token_hash, consumed_at from activation_tokens where verification_request_id = $1`,
    [verificationRequestId],
  );
  for (const row of tokens) {
    assert.notEqual(row.consumed_at, null, "every activation link token must be consumed, never left live");
  }
  const liveTokens = await dbq(
    `select count(*)::int as n from activation_tokens
      where verification_request_id = $1 and consumed_at is null and expires_at > now()`,
    [verificationRequestId],
  );
  assert.equal(Number(liveTokens[0]?.n ?? -1), 0, "no live activation link token may remain");
  const sessions = await dbq(
    `select count(*)::int as n from activation_sessions
      where verification_request_id = $1 and consumed_at is null and expires_at > now()`,
    [verificationRequestId],
  );
  assert.equal(Number(sessions[0]?.n ?? -1), 0, "no live activation session may remain");
  const otps = await dbq(
    `select count(*)::int as n from otp_codes
      where user_id = $1 and purpose = 'activation' and consumed_at is null`,
    [userId],
  );
  assert.equal(Number(otps[0]?.n ?? -1), 0, "no live activation OTP may remain");
}

/** Assert an approved application is AWAITING activation (not yet login-eligible):
 * request `approved`, profile still `pending_review`, email unverified,
 * `activated_at` unset, exactly one live link token, no live session yet. */
async function assertApprovedAwaitingActivation(
  userId: string,
  verificationRequestId: string,
): Promise<void> {
  assert.equal(await requestStatus(verificationRequestId), "approved");
  assert.equal(await profileStatus(userId), "pending_review");
  assert.equal(await emailVerified(userId), false);
  assert.equal(await activatedAt(userId), null);
  const liveTokens = await dbq(
    `select count(*)::int as n from activation_tokens
      where verification_request_id = $1 and consumed_at is null and expires_at > now()`,
    [verificationRequestId],
  );
  assert.equal(Number(liveTokens[0]?.n ?? -1), 1, "exactly one live activation link token must exist after approval");
  const sessions = await dbq(
    `select count(*)::int as n from activation_sessions where verification_request_id = $1`,
    [verificationRequestId],
  );
  assert.equal(Number(sessions[0]?.n ?? -1), 0, "no activation session may exist before the link is opened");
}

/** Assert the account is fully active AFTER the OTP: email verified,
 * profile `active`, request `active` (it moves `approved` ->
 * `pending_email_verification` -> `active`), `activated_at` set. */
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
      // pending_email_verification/active request states (restored
      // 2026-11-30, owner brief §3); 0019
      // normalises old-workflow approvals to login-eligible (a no-op
      // on this empty database — the backfill itself is proven by
      // scripts/validate-migrations.mjs).
      "0012_gemini_consent.sql",
      "0013_activation.sql",
      "0019_direct_login_on_approval.sql",
      // 0020 re-asserts the 0013 CHECK predicates (admitting
      // 'pending_email_verification' / 'active' + the 'activation' OTP
      // purpose) and documents the restored activation flow +
      // re-registration; it updates no rows. The 0019 backfill is a
      // no-op on this empty database — the backfill itself is proven
      // by scripts/validate-migrations.mjs.
      "0020_restore_student_activation.sql",
      // 0021 widens the otp_codes purpose CHECK with 'reregistration'
      // and adds the reregistration_tokens table (OTP-gated
      // re-registration, owner decision H1, 2026-12-02); additive only.
      "0021_reregistration_otp.sql",
      // 0027 adds verification_requests.academic_selection (jsonb,
      // Faculty Portal Phase 2a, 2026-12-07): registerStudent writes
      // the submitted Batch/Section onto the application record, so
      // the harness database needs the column. Additive only; the
      // academic-core tables (0014) are not needed here — the
      // registration flow reads them only when a selection is
      // submitted, and these scenarios submit none.
      "0027_application_academic_selection.sql",
    ]) {
      await pg.exec(readFileSync(join(root, "migrations", name), "utf8"));
    }
    // P-10 / 0029: the student re-registration path records a ledger
    // attempt in `re_registration_attempts`. Migration 0029 itself
    // cannot be applied here — its faculty-profile statements need
    // the 0015 tables, which this harness does not apply — so the
    // ledger table is created inline, copied verbatim from 0029
    // (table + both indexes). The live-row index is faculty-only and
    // not needed for the student flow.
    await pg.exec(`
      create table if not exists re_registration_attempts (
        id text primary key default gen_random_uuid()::text,
        user_id text not null references "user" (id) on delete cascade,
        applicant_kind text not null check (applicant_kind in ('student', 'faculty')),
        attempt_no integer check (attempt_no is null or attempt_no > 0),
        verification_request_id text references verification_requests (id) on delete set null,
        granted_by text references "user" (id) on delete set null,
        granted_reason text,
        created_at timestamptz not null default now(),
        check (
          (attempt_no is not null and granted_by is null)
          or (attempt_no is null and granted_by is not null)
        )
      );
      create unique index if not exists uq_re_registration_attempts_no
        on re_registration_attempts (user_id, applicant_kind, attempt_no)
        where attempt_no is not null;
      create index if not exists re_registration_attempts_user_idx
        on re_registration_attempts (user_id, applicant_kind, created_at desc);
    `);
    // Part 2 / 0047: the fresh-registration path consults the
    // self-deletion ledger (`student_self_deletion_cycles`) before the
    // insert. Migration 0047 itself cannot be applied here — its
    // `student_profiles.status` CHECK widening needs the 0002 table
    // shape this harness already has, but the phone DROP NOT NULL and
    // the ledger table are the only parts the registration flow reads,
    // so the ledger table is created inline, copied verbatim from 0047
    // (table + both indexes). The 'deleted' status value is never
    // written by these scenarios.
    await pg.exec(`
      create table if not exists student_self_deletion_cycles (
        id text primary key default gen_random_uuid()::text,
        email_normalized text not null,
        student_id_normalized text not null,
        previous_user_id text references "user" (id) on delete set null,
        cycle_no integer check (cycle_no is null or cycle_no > 0),
        granted_by text references "user" (id) on delete set null,
        granted_reason text,
        created_at timestamptz not null default now(),
        check (
          (cycle_no is not null and granted_by is null)
          or (cycle_no is null and granted_by is not null)
        )
      );
      create unique index if not exists uq_student_self_deletion_cycles_no
        on student_self_deletion_cycles (email_normalized, student_id_normalized, cycle_no)
        where cycle_no is not null;
      create index if not exists student_self_deletion_cycles_lookup_idx
        on student_self_deletion_cycles (email_normalized, student_id_normalized, created_at desc);
    `);
    // Automation flow: activation auto-links pending result records
    // (linkPendingResultsForStudent). The result tables (0014/0017)
    // are not applied by this harness, so create the minimal shape
    // the auto-link query reads; empty tables link nothing.
    await pg.exec(`
      create table if not exists courses (
        id text primary key default gen_random_uuid()::text,
        code text not null unique,
        title text not null,
        short_form text unique,
        credit numeric,
        type text not null default 'theory',
        department_id text
      );
      create table if not exists result_uploads (
        id text primary key default gen_random_uuid()::text,
        status text not null default 'extracted',
        extraction_summary jsonb
      );
      create table if not exists result_records (
        id text primary key default gen_random_uuid()::text,
        result_upload_id text references result_uploads (id),
        student_user_id text,
        student_id_raw text,
        course_id text,
        course_code_raw text,
        course_title_raw text,
        credit numeric,
        letter_grade text,
        grade_point numeric,
        status text not null default 'regular',
        semester_id text,
        academic_session_id text,
        attempt_no integer not null default 1,
        match_status text not null default 'unknown_student',
        match_notes text,
        is_published boolean not null default false,
        is_voided boolean not null default false,
        published_at timestamptz,
        created_at timestamptz not null default now()
      );
    `);
    resetPasswordResetLimits();
    resetActivationOtpLimits();
    resetReregistrationOtpLimits();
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
    // No OTP is issued at registration in the restored flow — and no
    // activation token exists yet either: the token is minted only by
    // the approval decision (E2E-04), and the OTP only after the link
    // is opened. (The only other OTP is password-reset, proven in
    // E2E-11.)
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

  it("E2E-04 approval mints a hashed link token but grants NO login; link -> OTP -> activation -> sign-in works, and the link + code are single-use", async () => {
    const s = STUDENTS.one;
    const { userId, verificationRequestId } = ctx.one;
    // Registration issued no OTP (proven in E2E-01) and approval has not
    // happened yet: no activation artefact exists for this student.
    await assertNoLiveActivationArtifacts(userId, verificationRequestId);
    // Admin approval is simulated by its database effect only (see
    // `approveRequest`); the decision itself is proven elsewhere.
    // Approval mints the link token and sends the approval email — but
    // the account is NOT login-eligible yet.
    const { activationToken } = await approveRequest(verificationRequestId);
    await assertApprovedAwaitingActivation(userId, verificationRequestId);
    // The token is stored ONLY as its SHA-256 hash, unconsumed, with a
    // ~7-day expiry; the plaintext appears ONLY in the captured email.
    const tokenRows = await dbq(
      `select token_hash, consumed_at, expires_at from activation_tokens where verification_request_id = $1`,
      [verificationRequestId],
    );
    assert.equal(tokenRows.length, 1, "exactly one activation token row must exist");
    assert.equal(String(tokenRows[0].token_hash), hashActivationToken(activationToken));
    assert.notEqual(String(tokenRows[0].token_hash), activationToken);
    assert.equal(tokenRows[0].consumed_at, null);
    const ttlMs = new Date(String(tokenRows[0].expires_at)).getTime() - Date.now();
    assert.ok(
      ttlMs > 7 * 24 * 60 * 60 * 1000 - 60_000 && ttlMs <= 7 * 24 * 60 * 60 * 1000,
      `expected ~7-day token expiry, got ${ttlMs}ms`,
    );
    assert.equal(
      (await dbq(`select activation_email_status from verification_requests where id = $1`, [verificationRequestId]))[0]?.activation_email_status,
      "sent",
    );
    const emailedToken = email.lastLinkTokenFor(s.personalEmail);
    assert.equal(emailedToken, activationToken, "the captured approval email must carry the minted link token");
    // Approval alone does NOT grant login: sign-in is denied and the
    // gate refuses the student area.
    assert.equal((await sessionRowsFor(userId)).length, 0, "no session before login");
    const denied = await attemptSignIn(s);
    assert.equal(denied.ok, false, "approved-but-not-activated sign-in must be denied");
    assert.equal((await sessionRowsFor(userId)).length, 0, "denied sign-in creates no session");
    assert.equal(classifyGate(await gateFor(userId), "student"), "login");
    // Open the link (REAL openActivationLink) + issue the OTP (REAL
    // issueActivationOtp): request -> pending_email_verification.
    const { sessionToken, code } = await openLinkAndIssueOtp(activationToken, s, userId);
    // A WRONG code fails with 400 and activates nothing (scenario 2).
    await assert.rejects(
      () => verifyActivationOtp({ sessionToken, code: wrongCode(code) }, { db: dbPort, tx: txRunner }),
      (err: unknown) => {
        const e = err as { code?: string; status?: number };
        assert.equal(e.code, "OTP_INVALID_OR_EXPIRED");
        assert.equal(e.status, 400);
        return true;
      },
    );
    assert.equal(await emailVerified(userId), false, "a wrong code must not verify the email");
    assert.equal(await profileStatus(userId), "pending_review");
    assert.equal(await requestStatus(verificationRequestId), "pending_email_verification");
    assert.equal((await attemptSignIn(s)).ok, false, "still no sign-in after a wrong code");
    // The CORRECT code activates the account in one transaction.
    await completeActivation(sessionToken, code);
    await assertActivated(userId, verificationRequestId);
    await assertNoLiveActivationArtifacts(userId, verificationRequestId);
    // The same student now signs in with the email + password from
    // registration, and the gate allows the student area.
    const { token } = await signIn(s);
    assert.equal((await getSessionUserId(token))?.userId, userId);
    assert.equal((await sessionRowsFor(userId)).length, 1, "exactly one session row after login");
    assert.equal(classifyGate(await gateFor(userId), "student"), "allow");
    await signOut(token);
    assert.equal(await getSessionUserId(token), null);
    // Single-use, both halves: the consumed link cannot open again,
    // and the consumed code cannot verify again.
    await assert.rejects(
      () => openActivationLink(activationToken, { db: dbPort, tx: txRunner }),
      (err: unknown) => {
        const e = err as { code?: string; status?: number };
        assert.equal(e.code, "ACTIVATION_LINK_INVALID");
        assert.equal(e.status, 404);
        return true;
      },
    );
    await assert.rejects(
      () => verifyActivationOtp({ sessionToken, code }, { db: dbPort, tx: txRunner }),
      (err: unknown) => {
        // The session is consumed and the request is `active`, so the
        // resolve fails first (404) — either way the code cannot verify
        // twice.
        assert.equal((err as { status?: number }).status, 404);
        return true;
      },
    );
    // A second decision is a no-op at the DB level: the guarded update
    // moves nothing once the request has left pending_review (the
    // ALREADY_DECIDED analogue — the real CTE reports it as an error).
    const again = await dbq(
      `update verification_requests set status = 'approved'
        where id = $1 and status = 'pending_review' returning id`,
      [verificationRequestId],
    );
    assert.equal(again.length, 0, "a decided application cannot be decided again");
    assert.equal(await requestStatus(verificationRequestId), "active");
  });


  it("E2E-05 pending student cannot sign in; after approval + link + OTP the same student signs in", async () => {
    const s = STUDENTS.two;
    const result = await registerStudent(registrationInput(s));
    ctx.two = { userId: result.userId, verificationRequestId: result.verificationRequestId };
    // Pending: sign-in is denied and no session is created.
    assert.equal((await sessionRowsFor(result.userId)).length, 0, "no session before login");
    const denied = await attemptSignIn(s);
    assert.equal(denied.ok, false, "pending student sign-in must be denied");
    if (!denied.ok) {
      const message = denied.error instanceof Error ? denied.error.message : String(denied.error);
      assert.match(message, /verif/i, "denial must mention email verification");
    }
    assert.equal((await sessionRowsFor(result.userId)).length, 0, "denied sign-in creates no session");
    assert.equal(await emailVerified(result.userId), false);
    // Admin approval (simulated database effect only) mints the link
    // token — but the account is still NOT login-eligible.
    const { activationToken } = await approveRequest(result.verificationRequestId);
    await assertApprovedAwaitingActivation(result.userId, result.verificationRequestId);
    assert.equal((await attemptSignIn(s)).ok, false, "approved-but-not-activated sign-in must be denied");
    // Link -> OTP -> activation, then the same student signs in and
    // the gate allows the student area.
    const { sessionToken, code } = await openLinkAndIssueOtp(activationToken, s, result.userId);
    await completeActivation(sessionToken, code);
    await assertActivated(result.userId, result.verificationRequestId);
    await assertNoLiveActivationArtifacts(result.userId, result.verificationRequestId);
    const { token } = await signIn(s);
    assert.equal((await getSessionUserId(token))?.userId, result.userId);
    assert.equal(classifyGate(await gateFor(result.userId), "student"), "allow");
    await signOut(token);
  });


  it("E2E-06 expired OTP is rejected, a resent code works, and the used code cannot verify twice (scenario 3)", async () => {
    const s = STUDENTS.three;
    const result = await registerStudent(registrationInput(s));
    ctx.three = { userId: result.userId, verificationRequestId: result.verificationRequestId };
    // No ID upload is needed for the login path itself; upload is
    // already proven in E2E-03.
    const { activationToken } = await approveRequest(result.verificationRequestId);
    await assertApprovedAwaitingActivation(result.userId, result.verificationRequestId);
    const { sessionToken, code } = await openLinkAndIssueOtp(activationToken, s, result.userId);
    // Expire the issued code in the DB (simulating the 10-minute TTL
    // passing): even the CORRECT code must now fail with the same 400
    // as a wrong code — no oracle, no activation.
    await dbq(
      `update otp_codes set expires_at = now() - interval '1 minute'
        where user_id = $1 and purpose = 'activation' and consumed_at is null`,
      [result.userId],
    );
    await assert.rejects(
      () => verifyActivationOtp({ sessionToken, code }, { db: dbPort, tx: txRunner }),
      (err: unknown) => {
        const e = err as { code?: string; status?: number };
        assert.equal(e.code, "OTP_INVALID_OR_EXPIRED");
        assert.equal(e.status, 400);
        return true;
      },
    );
    assert.equal(await emailVerified(result.userId), false, "an expired code must not activate");
    assert.equal(await profileStatus(result.userId), "pending_review");
    assert.equal(await requestStatus(result.verificationRequestId), "pending_email_verification");
    // Resend a fresh code (REAL resendActivationOtp) and verify with
    // it: the expired code stays dead, the fresh one activates. The
    // reset simulates the 60 s resend cooldown having elapsed.
    resetActivationOtpLimits();
    const resent = await resendActivationOtp(sessionToken, {
      ip: "127.0.0.1",
      email,
      db: dbPort,
      tx: txRunner,
    });
    assert.deepEqual(resent, { ok: true, alreadyVerified: false });
    const freshCode = email.lastCodeFor(s.personalEmail);
    assert.ok(freshCode, "SIMULATED email must have captured a resent code");
    assert.notEqual(freshCode, code, "the resent code must differ from the expired one");
    // The EXPIRED code still cannot verify even after a resend.
    await assert.rejects(
      () => verifyActivationOtp({ sessionToken, code }, { db: dbPort, tx: txRunner }),
      (err: unknown) => {
        assert.equal((err as { code?: string }).code, "OTP_INVALID_OR_EXPIRED");
        return true;
      },
    );
    await completeActivation(sessionToken, freshCode as string);
    await assertActivated(result.userId, result.verificationRequestId);
    await assertNoLiveActivationArtifacts(result.userId, result.verificationRequestId);
    const { token } = await signIn(s);
    assert.equal((await getSessionUserId(token))?.userId, result.userId);
    assert.equal((await sessionRowsFor(result.userId)).length, 1, "exactly one session row after login");
    assert.equal(classifyGate(await gateFor(result.userId), "student"), "allow");
    // Logout revokes the session: the token stops resolving and the
    // row is gone.
    await signOut(token);
    assert.equal(await getSessionUserId(token), null);
    assert.equal((await sessionRowsFor(result.userId)).length, 0, "no session row after logout");
  });


  it("E2E-08 rejected student cannot sign in, the gate refuses, a second decision is a no-op, and no activation token is ever minted", async () => {
    const s = STUDENTS.four;
    const result = await registerStudent(registrationInput(s));
    ctx.four = { userId: result.userId, verificationRequestId: result.verificationRequestId };
    // Admin rejection is simulated by its database effect only (see
    // `rejectRequest`); the decision itself is proven elsewhere.
    await rejectRequest(result.verificationRequestId, "ID photo unreadable.");
    assert.equal(await requestStatus(result.verificationRequestId), "rejected");
    assert.equal(await profileStatus(result.userId), "rejected");
    assert.equal(await emailVerified(result.userId), false);
    // A rejection mints NO activation token, session, or OTP — the
    // approval-only artefacts must be entirely absent (not merely
    // consumed).
    const tokens = await dbq(
      `select count(*)::int as n from activation_tokens where verification_request_id = $1`,
      [result.verificationRequestId],
    );
    assert.equal(Number(tokens[0]?.n ?? -1), 0, "a rejection must mint no activation token");
    const sessions = await dbq(
      `select count(*)::int as n from activation_sessions where verification_request_id = $1`,
      [result.verificationRequestId],
    );
    assert.equal(Number(sessions[0]?.n ?? -1), 0, "a rejection must mint no activation session");
    const otps = await dbq(
      `select count(*)::int as n from otp_codes where user_id = $1 and purpose = 'activation'`,
      [result.userId],
    );
    assert.equal(Number(otps[0]?.n ?? -1), 0, "a rejection must mint no activation OTP");
    // Sign-in is denied: the email was never verified.
    const denied = await attemptSignIn(s);
    assert.equal(denied.ok, false, "rejected student sign-in must be denied");
    assert.equal((await sessionRowsFor(result.userId)).length, 0, "denied sign-in creates no session");
    assert.equal(classifyGate(await gateFor(result.userId), "student"), "login");
    // A second decision — approve OR reject — is a no-op at the DB
    // level: the guarded update moves nothing once the request is
    // terminal (the real CTE reports ALREADY_DECIDED). The rejection
    // itself stays terminal for THIS request — but the applicant may
    // open a NEW application by re-registering (E2E-14).
    for (const status of ["approved", "rejected"]) {
      const again = await dbq(
        `update verification_requests set status = $2
          where id = $1 and status in ('pending_review', 'manual_review') returning id`,
        [result.verificationRequestId, status],
      );
      assert.equal(again.length, 0, `a rejected application cannot be re-decided to ${status}`);
    }
    assert.equal(await requestStatus(result.verificationRequestId), "rejected");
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

    // (b) Student two was activated in E2E-05 (approve -> link ->
    // OTP), so sign-in works and the gate allows the student area
    // (fed with gate state read from the REAL database).
    const s2 = STUDENTS.two;
    const { userId: userId2, verificationRequestId: requestId2 } = ctx.two;
    await assertActivated(userId2, requestId2);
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
    assert.equal(classifyGate(gate, "admin"), "admin-login");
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
    // approved in E2E-05 (sign-in proven in E2E-09), so sign-in works.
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

  it("E2E-12 pending, rejected, approved-awaiting-activation, and active students reach the gate correctly", async () => {
    // Pending student (registered in E2E-09, never approved).
    const five = ctx.five;
    assert.equal(await profileStatus(five.userId), "pending_review");
    assert.equal(classifyGate(await gateFor(five.userId), "student"), "login");
    // Rejected student: the same student's profile + request are set to
    // 'rejected' directly in SQL (the reject decision itself is proven
    // by review.server.test.ts + the HTTP harness, as in E2E-08).
    await dbq(`update student_profiles set status = 'rejected' where user_id = $1`, [
      five.userId,
    ]);
    await dbq(
      `update verification_requests set status = 'rejected' where id = $1`,
      [five.verificationRequestId],
    );
    assert.equal(await profileStatus(five.userId), "rejected");
    assert.equal(classifyGate(await gateFor(five.userId), "student"), "login");
    // Approved-but-not-yet-activated student (fresh registration):
    // request `approved`, profile STILL `pending_review`, email still
    // unverified — approval alone is a distinct state from active,
    // and the gate refuses it exactly like pending/rejected.
    const s6 = STUDENTS.six;
    const result6 = await registerStudent(registrationInput(s6));
    ctx.six = { userId: result6.userId, verificationRequestId: result6.verificationRequestId };
    const { activationToken } = await approveRequest(result6.verificationRequestId);
    await assertApprovedAwaitingActivation(result6.userId, result6.verificationRequestId);
    assert.equal(classifyGate(await gateFor(result6.userId), "student"), "login");
    assert.equal((await attemptSignIn(s6)).ok, false, "approved-but-not-activated sign-in must be denied");
    // Completing the link + OTP moves the same student to active, and
    // the gate allows the student area.
    const { sessionToken, code } = await openLinkAndIssueOtp(activationToken, s6, result6.userId);
    await completeActivation(sessionToken, code);
    await assertActivated(result6.userId, result6.verificationRequestId);
    assert.equal(classifyGate(await gateFor(result6.userId), "student"), "allow");
    // Active student (student three, E2E-06): request `active`,
    // profile `active`, email verified — the steady state. The gate
    // allows the student area. (Student one is not used here: E2E-10
    // suspends them.)
    const three = ctx.three;
    assert.equal(await requestStatus(three.verificationRequestId), "active");
    assert.equal(await emailVerified(three.userId), true);
    assert.equal(await profileStatus(three.userId), "active");
    assert.equal(classifyGate(await gateFor(three.userId), "student"), "allow");
    // (Sign-in denial for the unverified states is already proven in
    // E2E-05/E2E-09 for pending and in E2E-08 for rejected; this test
    // asserts the gate, not a second sign-in.)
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

  it("E2E-14 rejection -> OTP-gated re-register SAME email + own student ID -> pending -> approve -> OTP -> login with the NEW password (scenario 4)", async () => {
    const s = STUDENTS.seven;
    const first = await registerStudent(registrationInput(s));
    ctx.seven = { userId: first.userId, verificationRequestId: first.verificationRequestId };
    await rejectRequest(first.verificationRequestId, "ID photo unreadable.");
    assert.equal(await profileStatus(first.userId), "rejected");
    // The OTP-gated link flow (0021, H1) still works end to end: the
    // applicant proves inbox ownership (REAL `requestReregistrationOtp`,
    // captured by the SIMULATED email) and verifies it (REAL
    // `verifyReregistrationOtp`) to receive the single-use 30-minute
    // token. (The plain form ALSO re-opens a rejected application
    // with no token at all — owner decision 2026-12-11 — proven by
    // the dedicated E2E-18 below, not here: this scenario keeps the
    // token path so both paths stay covered.)
    resetReregistrationOtpLimits();
    await requestReregistrationOtp(s.personalEmail, {
      ip: "127.0.0.1",
      email,
      db: dbPort,
      tx: txRunner,
    });
    const reregCode = email.lastCodeFor(s.personalEmail);
    assert.ok(reregCode, "SIMULATED email must have captured a re-registration code");
    const { token: reregistrationToken } = await verifyReregistrationOtp(
      s.personalEmail,
      reregCode as string,
      { db: dbPort, tx: txRunner },
    );
    assert.match(reregistrationToken, /^[A-Za-z0-9_-]{43}$/);
    // Re-registering with ANOTHER user's student ID still 409s — and
    // changes nothing (the old request stays rejected, no new request).
    // The token is NOT burned by the failed attempt (the consume rolls
    // back with the transaction), so the same token works below.
    await assert.rejects(
      () =>
        registerStudent({
          ...registrationInput(s),
          studentId: STUDENTS.six.studentId,
          phone: "+8801711000099",
          reregistrationToken,
        }),
      (err: unknown) => {
        const e = asRegistrationError(err);
        assert.equal(e.code, DUPLICATE_REGISTRATION);
        assert.equal(e.status, 409);
        assert.equal(e.message, DUPLICATE_REGISTRATION_MESSAGE);
        return true;
      },
    );
    assert.equal(await requestStatus(first.verificationRequestId), "rejected");
    assert.equal(await profileStatus(first.userId), "rejected");
    // Re-register with the SAME email + the applicant's OWN student ID
    // + a new password + the token: a NEW pending_review request on
    // the SAME user row; the old request stays `rejected` forever.
    const newPassword = "E2ePassword7New";
    const reRegistered = await registerStudent({
      ...registrationInput(s),
      password: newPassword,
      confirmPassword: newPassword,
      reregistrationToken,
    });
    assert.equal(reRegistered.userId, first.userId, "re-registration must reuse the same user row");
    assert.notEqual(
      reRegistered.verificationRequestId,
      first.verificationRequestId,
      "re-registration must open a NEW verification request",
    );
    assert.equal(reRegistered.status, "pending_review");
    assert.equal(reRegistered.reRegistered, true);
    assert.equal(await requestStatus(first.verificationRequestId), "rejected", "the old request stays rejected");
    assert.equal(await requestStatus(reRegistered.verificationRequestId), "pending_review");
    assert.equal(await profileStatus(first.userId), "pending_review");
    assert.equal(await emailVerified(first.userId), false);
    const audit = await dbq(
      `select count(*)::int as n from audit_logs where action = 'registration.reregistered' and target_user_id = $1`,
      [first.userId],
    );
    assert.equal(Number(audit[0]?.n ?? 0), 1, "the re-registration must be audited with the previous request id");
    // The new application is pending, so sign-in is still denied.
    assert.equal((await attemptSignIn({ ...s, password: newPassword })).ok, false);
    // The new application goes through the SAME chain: approve -> link
    // -> OTP -> active -> login with the NEW password only.
    const { activationToken } = await approveRequest(reRegistered.verificationRequestId);
    await assertApprovedAwaitingActivation(first.userId, reRegistered.verificationRequestId);
    const { sessionToken, code } = await openLinkAndIssueOtp(
      activationToken,
      { ...s, password: newPassword },
      first.userId,
    );
    await completeActivation(sessionToken, code);
    await assertActivated(first.userId, reRegistered.verificationRequestId);
    await assertNoLiveActivationArtifacts(first.userId, reRegistered.verificationRequestId);
    const { token } = await signIn({ ...s, password: newPassword });
    assert.equal((await getSessionUserId(token))?.userId, first.userId);
    assert.equal(classifyGate(await gateFor(first.userId), "student"), "allow");
    await signOut(token);
    // The OLD password no longer works: re-registration replaced the
    // credential hash.
    await assert.rejects(
      () => signIn(s),
      "the pre-rejection password must fail after re-registration",
    );
  });

  it("E2E-18 plain-form re-registration after rejection: same email, NO token -> pending -> approve -> OTP -> login with the NEW password (owner decision 2026-12-11)", async () => {
    // The live bug: the plain registration form 409'd for a rejected
    // email (the OTP-gated token was mandatory), so a rejected student
    // could never re-apply without the emailed link. The full
    // lifecycle, with NO token anywhere: register -> reject (reason
    // stored + rejection email captured) -> plain re-register ->
    // pending -> approve -> activation link + OTP -> active -> login.
    const s = STUDENTS.eleven;
    const first = await registerStudent(registrationInput(s));
    ctx.eleven = { userId: first.userId, verificationRequestId: first.verificationRequestId };
    assert.equal(await requestStatus(first.verificationRequestId), "pending_review");
    // (1) New registration -> pending; sign-in denied (not activated).
    assert.equal((await attemptSignIn(s)).ok, false, "pending student sign-in must be denied");
    // (2) Admin rejects with a reason: the reason is stored on the
    // request AND the profile, and the rejected student still
    // cannot sign in. (The rejection EMAIL carrying the actual
    // reason is proven by the outbox suite — `buildDecisionEmailInput`
    // carries the admin reason and `renderOutboxEmail` renders it
    // verbatim — and the decide path enqueues exactly one rejection
    // email; this harness simulates only the decision's DB effect,
    // so no rejection email is captured here.)
    await rejectRequest(first.verificationRequestId, "The ID photo was too blurry to read.");
    assert.equal(await profileStatus(first.userId), "rejected");
    assert.equal(await requestStatus(first.verificationRequestId), "rejected");
    const storedReason = await dbq(
      `select decision_reason from verification_requests where id = $1`,
      [first.verificationRequestId],
    );
    assert.equal(storedReason[0]?.decision_reason, "The ID photo was too blurry to read.");
    const profileReason = await dbq(
      `select rejection_reason from student_profiles where user_id = $1`,
      [first.userId],
    );
    assert.equal(profileReason[0]?.rejection_reason, "The ID photo was too blurry to read.");
    assert.equal((await attemptSignIn(s)).ok, false, "rejected student sign-in must be denied");
    // (3) SAME email, plain form, NO token: succeeds, same user row,
    // NEW pending request; the old request stays rejected forever.
    const newPassword = "E2ePassword11New";
    const reRegistered = await registerStudent({
      ...registrationInput(s),
      password: newPassword,
      confirmPassword: newPassword,
    });
    assert.equal(reRegistered.userId, first.userId, "re-registration must reuse the same user row");
    assert.notEqual(
      reRegistered.verificationRequestId,
      first.verificationRequestId,
      "re-registration must open a NEW verification request",
    );
    assert.equal(reRegistered.status, "pending_review");
    assert.equal(reRegistered.reRegistered, true);
    assert.equal(await requestStatus(first.verificationRequestId), "rejected", "the old request stays rejected");
    assert.equal(await requestStatus(reRegistered.verificationRequestId), "pending_review");
    assert.equal(await profileStatus(first.userId), "pending_review");
    assert.equal(await emailVerified(first.userId), false);
    const audit = await dbq(
      `select count(*)::int as n from audit_logs where action = 'registration.reregistered' and target_user_id = $1`,
      [first.userId],
    );
    assert.equal(Number(audit[0]?.n ?? 0), 1, "the re-registration must be audited with the previous request id");
    // (10) A second plain submit while the new application is pending
    // 409s — no duplicate applications for the same email.
    await assert.rejects(
      () =>
        registerStudent({
          ...registrationInput(s),
          password: "E2ePassword11Again",
          confirmPassword: "E2ePassword11Again",
        }),
      (err: unknown) => {
        const e = asRegistrationError(err);
        assert.equal(e.code, DUPLICATE_REGISTRATION);
        assert.equal(e.status, 409);
        return true;
      },
    );
    // (11) The new application is pending, so sign-in is still denied.
    assert.equal((await attemptSignIn({ ...s, password: newPassword })).ok, false);
    // (9) No live activation artefacts survive the re-registration.
    await assertNoLiveActivationArtifacts(first.userId, reRegistered.verificationRequestId);
    // (4) Admin approves the NEW application: activation email (link)
    // is captured; approval alone still grants NO login.
    const { activationToken } = await approveRequest(reRegistered.verificationRequestId);
    await assertApprovedAwaitingActivation(first.userId, reRegistered.verificationRequestId);
    assert.equal((await attemptSignIn({ ...s, password: newPassword })).ok, false, "approved-but-not-activated sign-in must be denied");
    // (5) Click the activation link -> OTP page (session + code).
    const { sessionToken, code } = await openLinkAndIssueOtp(
      activationToken,
      { ...s, password: newPassword },
      first.userId,
    );
    // (6) Correct OTP -> activated; login works with the NEW password
    // only (the pre-rejection password is dead).
    await completeActivation(sessionToken, code);
    await assertActivated(first.userId, reRegistered.verificationRequestId);
    await assertNoLiveActivationArtifacts(first.userId, reRegistered.verificationRequestId);
    const { token } = await signIn({ ...s, password: newPassword });
    assert.equal((await getSessionUserId(token))?.userId, first.userId);
    assert.equal(classifyGate(await gateFor(first.userId), "student"), "allow");
    await signOut(token);
    await assert.rejects(
      () => signIn(s),
      "the pre-rejection password must fail after re-registration",
    );
  });

  it("E2E-15 duplicate-email per state: pending / approved-awaiting-activation / active / suspended all 409 (scenario 5)", async () => {
    const s = STUDENTS.eight;
    const result = await registerStudent(registrationInput(s));
    ctx.eight = { userId: result.userId, verificationRequestId: result.verificationRequestId };
    // PENDING: same email (different ID) and same ID (different email)
    // both 409 with the single generic response (SEC-29).
    const dupEmail = await registerStudent({
      ...registrationInput(s),
      studentId: "E2E-199998",
      phone: "+8801711999997",
    }).then(
      () => null,
      (err: unknown) => asRegistrationError(err),
    );
    const dupId = await registerStudent({
      ...registrationInput(s),
      personalEmail: "e2e-other-eight@e2e-test.example",
      phone: "+8801711999996",
    }).then(
      () => null,
      (err: unknown) => asRegistrationError(err),
    );
    assert.ok(dupEmail, "duplicate email must fail while pending");
    assert.ok(dupId, "duplicate student ID must fail while pending");
    for (const err of [dupEmail, dupId]) {
      assert.equal(err.code, DUPLICATE_REGISTRATION);
      assert.equal(err.status, 409);
      assert.equal(err.message, DUPLICATE_REGISTRATION_MESSAGE);
    }
    assert.equal(dupEmail.message, dupId.message);
    assert.ok(!dupEmail.message.includes(s.personalEmail), "message must not leak the email");
    // APPROVED-AWAITING-ACTIVATION: still 409 (only a REJECTED email
    // re-registers — E2E-14 proves that path).
    const { activationToken } = await approveRequest(result.verificationRequestId);
    await assertApprovedAwaitingActivation(result.userId, result.verificationRequestId);
    await assert.rejects(
      () =>
        registerStudent({
          ...registrationInput(s),
          studentId: "E2E-199997",
          phone: "+8801711999995",
        }),
      (err: unknown) => {
        assert.equal((err as { code?: string }).code, DUPLICATE_REGISTRATION);
        assert.equal((err as { status?: number }).status, 409);
        return true;
      },
    );
    // ACTIVE students' emails still 409 (students two + three are
    // active; student two's password was reset in E2E-11, but the
    // email identity is what the duplicate check reads).
    for (const active of [STUDENTS.two, STUDENTS.three]) {
      await assert.rejects(
        () =>
          registerStudent({
            ...registrationInput(active),
            studentId: "E2E-199996",
            phone: "+8801711999994",
          }),
        (err: unknown) => {
          assert.equal((err as { code?: string }).code, DUPLICATE_REGISTRATION);
          return true;
        },
      );
    }
    // SUSPENDED student's email still 409 (student one was suspended
    // in E2E-10).
    await assert.rejects(
      () =>
        registerStudent({
          ...registrationInput(STUDENTS.one),
          studentId: "E2E-199995",
          phone: "+8801711999993",
        }),
      (err: unknown) => {
        assert.equal((err as { code?: string }).code, DUPLICATE_REGISTRATION);
        return true;
      },
    );
    // Completing eight's own chain leaves the database tidy: link ->
    // OTP -> active -> sign-in works.
    const { sessionToken, code } = await openLinkAndIssueOtp(activationToken, s, result.userId);
    await completeActivation(sessionToken, code);
    await assertActivated(result.userId, result.verificationRequestId);
    const { token } = await signIn(s);
    assert.equal((await getSessionUserId(token))?.userId, result.userId);
    await signOut(token);
  });

  it("E2E-16 admin via /login fails, students are barred from /admin, and direct-API / stale-session bypasses fail (scenarios 6+7)", async () => {
    // The platform admin seeded in E2E-10 (read back from the DB —
    // the gate is fed with REAL database state, as in gateFor).
    const adminRows = await dbq(
      `select user_id from admin_roles where role = 'platform_admin' limit 1`,
    );
    assert.equal(adminRows.length, 1, "one platform admin must exist from E2E-10");
    const adminId = String(adminRows[0].user_id);
    const adminGate = await gateFor(adminId);
    assert.equal(adminGate.isAdmin, true);
    // An admin is NOT admitted to the student area: classifyGate sends
    // them back to /admin — and the /login page itself signs an admin
    // out with "Admin accounts must sign in at /admin/login" (pinned
    // by source in admin-login.test.ts; the live page behaviour is
    // HTTP-harness territory).
    assert.equal(classifyGate(adminGate, "student"), "admin");
    assert.equal(classifyGate(adminGate, "admin"), "allow");
    // A student (active) and a rejected student are barred from the
    // admin area: the gate sends them to /admin/login, never /admin.
    assert.equal(classifyGate(await gateFor(ctx.three.userId), "admin"), "admin-login");
    assert.equal(classifyGate(await gateFor(ctx.five.userId), "admin"), "admin-login");
    // (a) A forged / unknown activation LINK token: the SAME generic
    // 404 as an expired one — no oracle.
    await assert.rejects(
      () => openActivationLink(generateActivationToken(), { db: dbPort, tx: txRunner }),
      (err: unknown) => {
        const e = err as { code?: string; status?: number };
        assert.equal(e.code, "ACTIVATION_LINK_INVALID");
        assert.equal(e.status, 404);
        return true;
      },
    );
    // (b) A forged activation SESSION token cannot verify any code.
    await assert.rejects(
      () =>
        verifyActivationOtp(
          { sessionToken: generateActivationToken(), code: "000000" },
          { db: dbPort, tx: txRunner },
        ),
      (err: unknown) => {
        const e = err as { code?: string; status?: number };
        assert.equal(e.code, "VERIFICATION_NOT_FOUND");
        assert.equal(e.status, 404);
        return true;
      },
    );
    // (c) A STALE session (expired after the link was opened) is dead:
    // verify, resend, and re-opening the consumed link all fail.
    const s = STUDENTS.nine;
    const result = await registerStudent(registrationInput(s));
    ctx.nine = { userId: result.userId, verificationRequestId: result.verificationRequestId };
    const { activationToken } = await approveRequest(result.verificationRequestId);
    const { sessionToken, code } = await openLinkAndIssueOtp(activationToken, s, result.userId);
    await dbq(
      `update activation_sessions set expires_at = now() - interval '1 minute'
        where verification_request_id = $1 and consumed_at is null`,
      [result.verificationRequestId],
    );
    await assert.rejects(
      () => verifyActivationOtp({ sessionToken, code }, { db: dbPort, tx: txRunner }),
      (err: unknown) => {
        assert.equal((err as { code?: string }).code, "VERIFICATION_NOT_FOUND");
        assert.equal((err as { status?: number }).status, 404);
        return true;
      },
    );
    await assert.rejects(
      () => resendActivationOtp(sessionToken, { ip: "127.0.0.1", email, db: dbPort, tx: txRunner }),
      (err: unknown) => {
        assert.equal((err as { code?: string }).code, "VERIFICATION_NOT_FOUND");
        return true;
      },
    );
    await assert.rejects(
      () => openActivationLink(activationToken, { db: dbPort, tx: txRunner }),
      (err: unknown) => {
        assert.equal((err as { code?: string }).code, "ACTIVATION_LINK_INVALID");
        assert.equal((err as { status?: number }).status, 404);
        return true;
      },
    );
    // The account is still not activated, and the gate still refuses.
    assert.equal(await emailVerified(result.userId), false);
    assert.equal(await requestStatus(result.verificationRequestId), "pending_email_verification");
    assert.equal(classifyGate(await gateFor(result.userId), "student"), "login");
  });

  it("E2E-17 OTP mail failure leaves state consistent + retryable: 503, row invalidated, approval/link/session untouched (scenario 8)", async () => {
    const s = STUDENTS.ten;
    const result = await registerStudent(registrationInput(s));
    ctx.ten = { userId: result.userId, verificationRequestId: result.verificationRequestId };
    // Approval itself succeeded (simulated send OK — the approval-mail
    // failure seam, approval stands + activation_email_status='failed'
    // + Resend, is pinned by source in review.server.test.ts §3).
    const { activationToken } = await approveRequest(result.verificationRequestId);
    await assertApprovedAwaitingActivation(result.userId, result.verificationRequestId);
    // Open the link (REAL): the session is live even before any OTP.
    resetActivationOtpLimits();
    const opened = await openActivationLink(activationToken, { db: dbPort, tx: txRunner });
    assert.equal(opened.resumed, false);
    assert.equal(await requestStatus(result.verificationRequestId), "pending_email_verification");
    // The OTP send FAILS (provider down): honest 503, and the
    // just-created row is invalidated — a committed-but-unsent code
    // can never be guessed later.
    const failingEmail: EmailAdapter = {
      send: async (): Promise<{ messageId: string }> => {
        throw new Error("SIMULATED provider down");
      },
    };
    await assert.rejects(
      () =>
        issueActivationOtp(
          { userId: result.userId, email: s.personalEmail },
          { ip: "127.0.0.1", email: failingEmail, db: dbPort, tx: txRunner },
        ),
      (err: unknown) => {
        const e = err as { code?: string; status?: number };
        assert.equal(e.code, "EMAIL_SEND_FAILED");
        assert.equal(e.status, 503);
        return true;
      },
    );
    const otpRows = await dbq(
      `select consumed_at from otp_codes where user_id = $1 and purpose = 'activation'`,
      [result.userId],
    );
    assert.equal(otpRows.length, 1, "exactly one OTP row was created");
    assert.notEqual(otpRows[0].consumed_at, null, "the never-delivered code must be invalidated");
    assert.equal(email.lastCodeFor(s.personalEmail), null, "no code may have been captured as sent");
    // State is consistent and retryable: the request is still awaiting
    // verification, the profile still pending_review, the link is
    // consumed (as designed) but the SESSION is still live — so a
    // retry issues a fresh code on the same session, no new link needed.
    assert.equal(await requestStatus(result.verificationRequestId), "pending_email_verification");
    assert.equal(await profileStatus(result.userId), "pending_review");
    assert.equal(await emailVerified(result.userId), false);
    const liveSessions = await dbq(
      `select count(*)::int as n from activation_sessions
        where verification_request_id = $1 and consumed_at is null and expires_at > now()`,
      [result.verificationRequestId],
    );
    assert.equal(Number(liveSessions[0]?.n ?? -1), 1, "the activation session must survive the mail failure");
    // Retry (the reset simulates the 60 s resend cooldown having
    // elapsed): a fresh code is sent and verifies, and the account
    // activates + signs in.
    resetActivationOtpLimits();
    await issueActivationOtp(
      { userId: result.userId, email: s.personalEmail },
      { ip: "127.0.0.1", email, db: dbPort, tx: txRunner },
    );
    const code = email.lastCodeFor(s.personalEmail);
    assert.ok(code, "the retry must capture a fresh code");
    await completeActivation(opened.sessionToken, code as string);
    await assertActivated(result.userId, result.verificationRequestId);
    await assertNoLiveActivationArtifacts(result.userId, result.verificationRequestId);
    const { token } = await signIn(s);
    assert.equal((await getSessionUserId(token))?.userId, result.userId);
    assert.equal(classifyGate(await gateFor(result.userId), "student"), "allow");
    await signOut(token);
  });
});
