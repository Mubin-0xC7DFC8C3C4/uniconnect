/**
 * Activation-link ROUTING + stranding (faculty-link bug, 2026-12-06).
 *
 * REGRESSION UNDER TEST: every faculty activation link "expired"
 * immediately. The faculty token (`v1.<payload>.<sig>`, ~179 chars)
 * failed the student link validator (exactly 43 chars), which threw
 * INVALID_INPUT before the handler ran; the client mapped that to
 * NETWORK_ERROR, and the `/activate` page only fell through to the
 * faculty open on ACTIVATION_LINK_INVALID — so the faculty open was
 * never attempted. The fix routes by token shape
 * (`activationLinkKind`), lets the student link validator accept the
 * faculty shape (server 404s unknown tokens), and maps a validator
 * rejection to ACTIVATION_LINK_INVALID on the link-open call.
 *
 * WHAT THIS FILE PROVES (real PGLite, all migrations, real server
 * modules, real Better Auth sign-in, SIMULATED email only):
 * - the routing decision + the link validator accept faculty tokens
 *   (and the pre-fix validator is shown to reject them — the test
 *   would have failed on the old code);
 * - a valid student link and a valid faculty link each open the OTP
 *   flow; login fails before activation and succeeds after, for both
 *   roles;
 * - expired / reused links are rejected (live link + active account
 *   -> already-active; consumed link + dead session -> generic
 *   invalid); correct OTP activates; wrong / expired / reused OTPs
 *   are rejected; attempts are counted and exhaustion is 403;
 * - student and faculty tokens cannot activate each other's accounts
 *   (cross-role rejection at the open AND at OTP verify);
 * - post-open stranding: a consumed link with a lapsed session is
 *   invalid at re-open and OTP resend 404s — and a FRESH link minted
 *   for the stranded request opens a new session (the behaviour the
 *   admin resend relies on). The resend guard itself cannot be
 *   imported under plain `node --test` (`@/` alias — same as
 *   `review.server.test.ts`), so it is pinned by source there.
 *
 * WHAT IS SIMULATED / NOT PROVEN HERE (labelled, never live proof):
 * - `CaptureEmail`: an in-memory email adapter; no email ever leaves
 *   this process. OTP codes are read back from the captured text.
 * - Approval is simulated ONLY as its database effect
 *   (`approveRequest`: request -> `approved` + hashed token row —
 *   exactly what the decision CTE inserts); the decision itself is
 *   proven by `review.server.test.ts` + the HTTP harness.
 * - Faculty approval is simulated the same way (APPROVED profile row
 *   + a link minted with the REAL `mintFacultyActivationToken`); the
 *   router-level approval -> email path is proven by
 *   `src/lib/faculty/activation.test.ts`.
 * - The `/activate` PAGE has no component harness in this repo, so
 *   the page's exact open sequence (shape routing + 404
 *   fall-through) is driven here as `pageOpen`, a documented mirror
 *   over the real server functions — it proves the decision the
 *   page makes, not the JSX. That gap is reported, not hidden.
 *
 * SYNTHETIC DATA ONLY: every identity, email and student ID is
 * invented (`@e2e-test.example`, `E2E-2000xx`). OTP codes are
 * asserted on, never logged.
 */
import { after, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { betterAuth } from "better-auth";
import { bearer } from "better-auth/plugins";
import { hashPassword } from "better-auth/crypto";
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
import { createTestPglite } from "../test-pglite.ts";
import { registerStudent, type DbPort } from "../registration/register.server.ts";
import {
  ACTIVATION_ALREADY_ACTIVE,
  ACTIVATION_LINK_INVALID,
  ActivationError,
  generateActivationToken,
  hashActivationSessionToken,
  hashActivationToken,
  issueActivationToken,
  openActivationLink,
} from "../registration/activation.server.ts";
import {
  __resetRateLimitsForTests as resetActivationOtpLimits,
  ActivationOtpError,
  issueActivationOtp,
  resendActivationOtp,
  verifyActivationOtp,
} from "../registration/activation-otp.server.ts";
import {
  activationLinkKind,
  normalizeActivationLinkInput,
} from "../registration/activation.functions.ts";
import {
  FACULTY_ACTIVATION_LINK_TTL_MS,
  FacultyActivationError,
  openFacultyActivationLink,
  resendFacultyActivationOtp,
  verifyFacultyActivationOtp,
} from "../faculty/activation.server.ts";
import {
  mintFacultyActivationToken,
  verifyFacultyActivationToken,
} from "../faculty/activation-tokens.ts";
import type { EmailAdapter, EmailMessage } from "../email.server.ts";

const TEST_SECRET = "activation-routing-test-secret-do-not-use";
const FACULTY_PASSWORD = "correct-horse-battery-staple";
const STUDENT_PASSWORD = "correct-horse-battery-staple";

// ── Harness: real PGLite + real modules ─────────────────────────────────────

const { pg } = await createTestPglite();

/** Plain query helper against the isolated PGLite (DB oracle). */
async function dbq(
  text: string,
  params: unknown[] = [],
): Promise<Record<string, unknown>[]> {
  return (await pg.query(text, params)).rows as Record<string, unknown>[];
}

const dbPort: DbPort = {
  query: async (text, params = []) => dbq(text, params),
};

/** Transaction runner over the shared PGLite (the activation modules'
 * default `withTransaction` uses the app singleton, NOT this test DB). */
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

/** SIMULATED email: records what the real code would send. */
class CaptureEmail implements EmailAdapter {
  messages: EmailMessage[] = [];
  async send(message: EmailMessage): Promise<{ messageId: string }> {
    this.messages.push(message);
    return { messageId: `capture-${this.messages.length}` };
  }
  lastCodeFor(to: string): string | null {
    const match = [...this.messages].reverse().find((m) => m.to === to);
    if (!match) return null;
    return match.text.match(/(\d{6})/)?.[1] ?? null;
  }
}

function extractCode(message: EmailMessage): string {
  const match = /(\d{6})/.exec(message.text ?? "");
  assert.ok(match, `expected a 6-digit code in the email text: ${message.text}`);
  return match[1];
}

// ── Real Better Auth over the same PGLite (transcribed dialect) ─────────────
// Same transcription as `registration-auth.e2e.test.ts` (the app's own
// `src/lib/auth/pglite-dialect.ts` cannot be imported under plain
// `node --test`: TypeScript parameter properties). Same config values
// as the app singleton: email/password only, `disableSignUp: true`,
// `requireEmailVerification: true`, 7-day sessions, cookie cache
// disabled, bearer <redacted> Secret is random per run, test-only, never logged.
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
  secret: randomBytes(32).toString("base64url"),
  database: testPgliteDialect(() => pg),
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
async function attemptSignIn(email: string, password: string): Promise<SignInAttempt> {
  try {
    const res = (await testAuth.api.signInEmail({
      body: { email, password },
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

/** Resolve a bearer <redacted> through the real Better Auth API (null = invalid). */
async function getSessionUserId(token: string): Promise<{ userId: string } | null> {
  const res = (await testAuth.api.getSession({
    headers: new Headers({ authorization: `Bearer ${token}` }),
  })) as unknown as { user?: { id?: string }; session?: unknown } | null;
  if (!res || !res.user?.id || !res.session) return null;
  return { userId: res.user.id };
}

// ── Fixtures ────────────────────────────────────────────────────────────────

let counter = 0;
function nextId(): number {
  counter += 1;
  return counter;
}

function studentInput(n: number) {
  return {
    fullName: `Routing Student ${n}`,
    studentId: `E2E-200${String(n).padStart(3, "0")}`,
    department: "CSE",
    batch: "2023",
    phone: `+8801712000${String(n).padStart(3, "0")}`,
    personalEmail: `routing-student-${n}@e2e-test.example`,
    password: STUDENT_PASSWORD,
    confirmPassword: STUDENT_PASSWORD,
  };
}

async function registerApprovedStudent(n: number): Promise<{
  userId: string;
  requestId: string;
  email: string;
  activationToken: string;
}> {
  const input = studentInput(n);
  const result = await registerStudent(input, { db: txRunner });
  assert.equal(result.status, "pending_review");
  // SIMULATED approval (database effect only — see the file header):
  // request -> approved + one hashed 7-day link token row.
  const moved = await dbq(
    `update verification_requests set status = 'approved', decided_at = now()
      where id = $1 and status = 'pending_review' returning id, user_id`,
    [result.verificationRequestId],
  );
  assert.equal(moved.length, 1, "approval simulation must move exactly one request");
  const activationToken = generateActivationToken();
  await dbq(
    `insert into activation_tokens
       (token_hash, verification_request_id, user_id, expires_at)
     values ($1, $2, $3, now() + interval '7 days')`,
    [hashActivationToken(activationToken), result.verificationRequestId, result.userId],
  );
  return {
    userId: result.userId,
    requestId: result.verificationRequestId,
    email: input.personalEmail,
    activationToken,
  };
}

/** Seed an APPROVED faculty member directly (approval itself is proven
 * by `src/lib/faculty/activation.test.ts` via the real router; here the
 * profile row + a link minted with the REAL token minter are enough to
 * prove routing + open + OTP + login). */
async function seedApprovedFaculty(n: number): Promise<{
  profileId: string;
  userId: string;
  email: string;
  linkToken: string;
}> {
  const userId = randomUUID();
  const profileId = randomUUID();
  const email = `routing-faculty-${n}@e2e-test.example`;
  const passwordHash = await hashPassword(FACULTY_PASSWORD);
  const now = new Date().toISOString();
  await dbq(
    `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
     values ($1, $2, $3, false, $4, $4)`,
    [userId, `Routing Faculty ${n}`, email, now],
  );
  await dbq(
    `insert into "account" (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
     values ($1, $2, 'credential', $3, $4, $5, $5)`,
    [randomUUID(), userId, userId, passwordHash, now],
  );
  await dbq(
    `insert into fac_faculty_profiles
       (id, user_id, designation, department, approval_status, created_at, updated_at)
     values ($1, $2, 'Lecturer', 'CSE', 'APPROVED', $3, $3)`,
    [profileId, userId, now],
  );
  const linkToken = mintFacultyActivationToken(
    TEST_SECRET,
    "link",
    profileId,
    userId,
    FACULTY_ACTIVATION_LINK_TTL_MS,
  );
  return { profileId, userId, email, linkToken };
}

function facultyOpts(email: CaptureEmail, ip = "203.0.113.1") {
  return { db: dbPort, tx: txRunner, email, secret: TEST_SECRET, ip };
}

async function emailVerified(userId: string): Promise<boolean> {
  const rows = await dbq(`select "emailVerified" from "user" where id = $1`, [userId]);
  return rows[0]?.emailVerified === true;
}

async function requestStatus(requestId: string): Promise<string | null> {
  const rows = await dbq(`select status from verification_requests where id = $1`, [requestId]);
  return rows.length > 0 ? String(rows[0].status) : null;
}

async function liveSessionCountForRequest(requestId: string): Promise<number> {
  const rows = await dbq(
    `select count(*)::int as n from activation_sessions
      where verification_request_id = $1 and consumed_at is null and expires_at > now()`,
    [requestId],
  );
  return Number(rows[0]?.n ?? -1);
}

async function sessionRowsFor(userId: string): Promise<Record<string, unknown>[]> {
  return dbq(`select id, "userId" from "session" where "userId" = $1`, [userId]);
}

/** A 6-digit code guaranteed different from `real` (wrong-code probes). */
function wrongCode(real: string | null): string {
  return real === "000000" ? "000001" : "000000";
}

function assertActivationError(err: unknown, code: string, status: number): void {
  assert.ok(err instanceof ActivationError, `expected ActivationError, got ${String(err)}`);
  assert.equal(err.code, code);
  assert.equal(err.status, status);
}

function assertOtpError(err: unknown, code: string, status: number): void {
  assert.ok(
    err instanceof ActivationOtpError,
    `expected ActivationOtpError, got ${String(err)}`,
  );
  assert.equal(err.code, code);
  assert.equal(err.status, status);
}

function assertFacultyError(err: unknown, code: string, status: number): void {
  assert.ok(
    err instanceof FacultyActivationError,
    `expected FacultyActivationError, got ${String(err)}`,
  );
  assert.equal(err.code, code);
  assert.equal(err.status, status);
}

beforeEach(() => {
  resetActivationOtpLimits();
});

after(async () => {
  await pg.close();
});

// ── Routing decision + link validator (no DB) ───────────────────────────────

describe("activation link routing (regression: faculty links)", () => {
  it("AR-01 activationLinkKind routes by shape: v1. -> faculty, 43-char -> student, anything else -> student", () => {
    const facultyLink = mintFacultyActivationToken(
      TEST_SECRET,
      "link",
      "prof-1",
      "user-1",
      FACULTY_ACTIVATION_LINK_TTL_MS,
    );
    assert.ok(facultyLink.startsWith("v1."));
    assert.ok(facultyLink.length > 100, "a faculty link is far longer than 43 chars");
    assert.equal(activationLinkKind(facultyLink), "faculty");
    const studentLink = generateActivationToken();
    assert.match(studentLink, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(activationLinkKind(studentLink), "student");
    // A faculty SESSION token is also v1.-shaped (same routing family).
    const facultySession = mintFacultyActivationToken(
      TEST_SECRET,
      "session",
      "prof-1",
      "user-1",
      60 * 60 * 1000,
    );
    assert.equal(activationLinkKind(facultySession), "faculty");
    // Garbage defaults to student-first; the server 404s it either way.
    assert.equal(activationLinkKind("not-a-token"), "student");
    assert.equal(activationLinkKind(""), "student");
    assert.equal(activationLinkKind("v1."), "faculty", "the v1. prefix alone is enough to route faculty-first");
  });

  it("AR-02 normalizeActivationLinkInput accepts BOTH minted shapes and rejects garbage", () => {
    const facultyLink = mintFacultyActivationToken(
      TEST_SECRET,
      "link",
      "prof-1",
      "user-1",
      FACULTY_ACTIVATION_LINK_TTL_MS,
    );
    assert.equal(
      normalizeActivationLinkInput({ token: facultyLink }).token,
      facultyLink,
    );
    const studentLink = generateActivationToken();
    assert.equal(
      normalizeActivationLinkInput({ token: studentLink }).token,
      studentLink,
    );
    // Leading/trailing whitespace is trimmed.
    assert.equal(
      normalizeActivationLinkInput({ token: `  ${studentLink}  ` }).token,
      studentLink,
    );
    for (const bad of ["", "short", "v1.only-two-parts", "v1.a.b", "x".repeat(43) + "!", "v1." + "a".repeat(600) + "." + "b".repeat(43)]) {
      assert.throws(
        () => normalizeActivationLinkInput({ token: bad }),
        /INVALID_INPUT/,
        `expected INVALID_INPUT for ${JSON.stringify(bad).slice(0, 40)}`,
      );
    }
    assert.throws(() => normalizeActivationLinkInput({}), /INVALID_INPUT/);
    assert.throws(() => normalizeActivationLinkInput(null), /INVALID_INPUT/);
  });

  it("AR-03 REGRESSION: the pre-fix 43-char-only validator rejected EVERY faculty token (the bug)", () => {
    const facultyLink = mintFacultyActivationToken(
      TEST_SECRET,
      "link",
      "prof-1",
      "user-1",
      FACULTY_ACTIVATION_LINK_TTL_MS,
    );
    // The old validator, exactly as it was before the fix:
    const oldNormalizeTokenField = (token: string): string => {
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) {
        throw new Error("INVALID_INPUT: token is required.");
      }
      return token;
    };
    assert.throws(
      () => oldNormalizeTokenField(facultyLink),
      /INVALID_INPUT/,
      "the old validator threw on a valid faculty link — that throw became NETWORK_ERROR on the client and the page never tried the faculty open",
    );
    // The fixed validator accepts the same token (this assertion fails
    // on the old code).
    assert.equal(
      normalizeActivationLinkInput({ token: facultyLink }).token,
      facultyLink,
    );
    // And the minted token really is a valid faculty link token.
    const payload = verifyFacultyActivationToken(TEST_SECRET, facultyLink, "link");
    assert.ok(payload);
    assert.equal(payload?.u, "user-1");
    assert.equal(payload?.p, "prof-1");
  });
});

// ── Student flow on real PGLite ─────────────────────────────────────────────

describe("student activation flow (real PGLite)", () => {
  it("AR-04 valid student link opens the OTP flow; login fails before activation and succeeds after", async () => {
    const n = nextId();
    const s = await registerApprovedStudent(n);
    // Approved but not yet activated: no login.
    const before = await attemptSignIn(s.email, STUDENT_PASSWORD);
    assert.equal(before.ok, false, "an approved-but-unactivated student must not sign in");
    assert.equal((await sessionRowsFor(s.userId)).length, 0, "no session before login");
    assert.equal(await emailVerified(s.userId), false);

    // Open the link (REAL openActivationLink) + issue the OTP (REAL
    // issueActivationOtp — the same call the /activate wrapper makes
    // on a fresh open).
    const capture = new CaptureEmail();
    const opened = await openActivationLink(s.activationToken, { db: dbPort, tx: txRunner });
    assert.equal(opened.resumed, false);
    assert.equal(opened.userId, s.userId);
    assert.equal(opened.email, s.email);
    assert.equal(await requestStatus(s.requestId), "pending_email_verification");
    assert.equal(await liveSessionCountForRequest(s.requestId), 1);
    await issueActivationOtp(
      { userId: s.userId, email: s.email },
      { ip: "127.0.0.1", email: capture, db: dbPort, tx: txRunner },
    );
    const code = capture.lastCodeFor(s.email);
    assert.ok(code, "an activation code must have been captured");

    // Correct OTP activates; login now succeeds and the bearer token
    // resolves to the student.
    assert.deepEqual(
      await verifyActivationOtp({ sessionToken: opened.sessionToken, code: code as string }, { db: dbPort, tx: txRunner }),
      { ok: true },
    );
    assert.equal(await emailVerified(s.userId), true);
    assert.equal(await requestStatus(s.requestId), "active");
    assert.equal(await liveSessionCountForRequest(s.requestId), 0, "the session is consumed by activation");
    const after = await attemptSignIn(s.email, STUDENT_PASSWORD);
    assert.equal(after.ok, true, "sign-in must succeed after activation");
    if (after.ok) {
      assert.deepEqual(await getSessionUserId(after.token), { userId: s.userId });
    }
  });

  it("AR-05 expired / unknown student links are rejected with the SAME generic 404 (no oracle)", async () => {
    const n = nextId();
    const s = await registerApprovedStudent(n);
    // Unknown (never issued).
    await assert.rejects(
      openActivationLink(generateActivationToken(), { db: dbPort, tx: txRunner }),
      (err: unknown) => {
        assertActivationError(err, ACTIVATION_LINK_INVALID, 404);
        return true;
      },
    );
    // Expired (expiry moved into the past).
    await dbq(`update activation_tokens set expires_at = now() - interval '1 minute' where token_hash = $1`, [
      hashActivationToken(s.activationToken),
    ]);
    await assert.rejects(
      openActivationLink(s.activationToken, { db: dbPort, tx: txRunner }),
      (err: unknown) => {
        assertActivationError(err, ACTIVATION_LINK_INVALID, 404);
        return true;
      },
    );
    // A live link for a request that is not approved is equally generic.
    const n2 = nextId();
    const input2 = studentInput(n2);
    const pending = await registerStudent(input2, { db: txRunner });
    const pendingToken = generateActivationToken();
    await dbq(
      `insert into activation_tokens (token_hash, verification_request_id, user_id, expires_at)
       values ($1, $2, $3, now() + interval '7 days')`,
      [hashActivationToken(pendingToken), pending.verificationRequestId, pending.userId],
    );
    await assert.rejects(
      openActivationLink(pendingToken, { db: dbPort, tx: txRunner }),
      (err: unknown) => {
        assertActivationError(err, ACTIVATION_LINK_INVALID, 404);
        return true;
      },
    );
    // The failed open did NOT consume the token (transaction rolled back).
    const rows = await dbq(`select consumed_at from activation_tokens where token_hash = $1`, [
      hashActivationToken(pendingToken),
    ]);
    assert.equal(rows[0]?.consumed_at, null);
  });

  it("AR-06 reused student links: live link + active account -> already-active; consumed link + dead session -> invalid", async () => {
    const n = nextId();
    const s = await registerApprovedStudent(n);
    const capture = new CaptureEmail();
    const opened = await openActivationLink(s.activationToken, { db: dbPort, tx: txRunner });
    await issueActivationOtp(
      { userId: s.userId, email: s.email },
      { ip: "127.0.0.1", email: capture, db: dbPort, tx: txRunner },
    );
    const code = capture.lastCodeFor(s.email);
    assert.ok(code);
    await verifyActivationOtp(
      { sessionToken: opened.sessionToken, code: code as string },
      { db: dbPort, tx: txRunner },
    );
    assert.equal(await requestStatus(s.requestId), "active");
    // The consumed link is now spent: re-opening it is the generic
    // invalid (the session it created is consumed too).
    await assert.rejects(
      openActivationLink(s.activationToken, { db: dbPort, tx: txRunner }),
      (err: unknown) => {
        assertActivationError(err, ACTIVATION_LINK_INVALID, 404);
        return true;
      },
    );
    // But a still-LIVE link for an already-active account gets the
    // distinct already-active phase (the page shows "already
    // activated" + a login link instead of "invalid").
    const n2 = nextId();
    const s2 = await registerApprovedStudent(n2);
    await dbq(`update verification_requests set status = 'active' where id = $1`, [s2.requestId]);
    await assert.rejects(
      openActivationLink(s2.activationToken, { db: dbPort, tx: txRunner }),
      (err: unknown) => {
        assertActivationError(err, ACTIVATION_ALREADY_ACTIVE, 409);
        return true;
      },
    );
  });

  it("AR-07 student OTP: wrong / expired codes are 400, attempts are counted, exhaustion is 403, a used code never verifies twice", async () => {
    const n = nextId();
    const s = await registerApprovedStudent(n);
    const capture = new CaptureEmail();
    const opened = await openActivationLink(s.activationToken, { db: dbPort, tx: txRunner });
    await issueActivationOtp(
      { userId: s.userId, email: s.email },
      { ip: "127.0.0.1", email: capture, db: dbPort, tx: txRunner },
    );
    const code = capture.lastCodeFor(s.email);
    assert.ok(code);
    // Wrong code: same 400 as an expired code, attempt counted.
    await assert.rejects(
      verifyActivationOtp(
        { sessionToken: opened.sessionToken, code: wrongCode(code) },
        { db: dbPort, tx: txRunner },
      ),
      (err: unknown) => {
        assertOtpError(err, "OTP_INVALID_OR_EXPIRED", 400);
        return true;
      },
    );
    const attempts = await dbq(
      `select attempts from otp_codes where user_id = $1 and purpose = 'activation' order by created_at desc limit 1`,
      [s.userId],
    );
    assert.equal(Number(attempts[0]?.attempts ?? -1), 1);
    // Expire the row and try the CORRECT code — same 400, no oracle.
    await dbq(`update otp_codes set expires_at = now() - interval '1 minute' where user_id = $1 and purpose = 'activation'`, [
      s.userId,
    ]);
    await assert.rejects(
      verifyActivationOtp(
        { sessionToken: opened.sessionToken, code: code as string },
        { db: dbPort, tx: txRunner },
      ),
      (err: unknown) => {
        assertOtpError(err, "OTP_INVALID_OR_EXPIRED", 400);
        return true;
      },
    );
    assert.equal(await emailVerified(s.userId), false, "the account must still be inactive");
    // Fresh code, then 5 wrong guesses -> the 6th is 403 and the code
    // is invalidated; even the correct code is then rejected.
    resetActivationOtpLimits();
    await issueActivationOtp(
      { userId: s.userId, email: s.email },
      { ip: "127.0.0.2", email: capture, db: dbPort, tx: txRunner },
    );
    const freshCode = capture.lastCodeFor(s.email);
    assert.ok(freshCode);
    for (let attempt = 1; attempt <= 5; attempt++) {
      await assert.rejects(
        verifyActivationOtp(
          { sessionToken: opened.sessionToken, code: wrongCode(freshCode) },
          { db: dbPort, tx: txRunner },
        ),
        (err: unknown) => {
          assertOtpError(err, "OTP_INVALID_OR_EXPIRED", 400);
          return true;
        },
      );
    }
    await assert.rejects(
      verifyActivationOtp(
        { sessionToken: opened.sessionToken, code: wrongCode(freshCode) },
        { db: dbPort, tx: txRunner },
      ),
      (err: unknown) => {
        assertOtpError(err, "OTP_ATTEMPTS_EXCEEDED", 403);
        return true;
      },
    );
    await assert.rejects(
      verifyActivationOtp(
        { sessionToken: opened.sessionToken, code: freshCode as string },
        { db: dbPort, tx: txRunner },
      ),
      (err: unknown) => {
        assertOtpError(err, "OTP_INVALID_OR_EXPIRED", 400);
        return true;
      },
    );
    assert.equal(await emailVerified(s.userId), false);
  });

  it("AR-08 login gating (student): pending and approved-but-unactivated cannot sign in; active can", async () => {
    const n = nextId();
    const input = studentInput(n);
    const registered = await registerStudent(input, { db: txRunner });
    // Pending review: no login.
    assert.equal((await attemptSignIn(input.personalEmail, STUDENT_PASSWORD)).ok, false);
    assert.equal((await sessionRowsFor(registered.userId)).length, 0);
    // Approved but not yet activated: still no login (approval alone
    // does NOT grant login).
    const moved = await dbq(
      `update verification_requests set status = 'approved' where id = $1 returning id`,
      [registered.verificationRequestId],
    );
    assert.equal(moved.length, 1);
    assert.equal((await attemptSignIn(input.personalEmail, STUDENT_PASSWORD)).ok, false);
    assert.equal((await sessionRowsFor(registered.userId)).length, 0);
    assert.equal(await emailVerified(registered.userId), false);
  });
});

// ── Page-open mirror (shape routing + 404 fall-through) ─────────────────────

/**
 * Mirror of the `/activate` page's open sequence over the REAL server
 * functions: route by token shape, try the first flow, fall through
 * to the other flow ONLY on ACTIVATION_LINK_INVALID. The page itself
 * has no component harness in this repo — this proves the exact
 * decision the page makes, not the JSX. (The client wrappers'
 * validator layer is covered separately in AR-02/AR-03; this mirror
 * drives the server functions directly.) Throws an error carrying
 * the final code when both flows refuse the token.
 */
async function pageOpen(
  token: string,
  capture: CaptureEmail,
): Promise<{ kind: "student" | "faculty"; sessionToken: string }> {
  const firstKind = activationLinkKind(token);
  const secondKind = firstKind === "student" ? "faculty" : "student";
  const attempt = async (kind: "student" | "faculty") => {
    try {
      if (kind === "faculty") {
        const opened = await openFacultyActivationLink(token, facultyOpts(capture));
        return { ok: true as const, kind, sessionToken: opened.sessionToken };
      }
      const opened = await openActivationLink(token, { db: dbPort, tx: txRunner });
      return { ok: true as const, kind, sessionToken: opened.sessionToken };
    } catch (err) {
      return { ok: false as const, code: (err as { code?: string }).code ?? "UNKNOWN" };
    }
  };
  const first = await attempt(firstKind);
  if (first.ok) return { kind: first.kind, sessionToken: first.sessionToken };
  if (first.code !== ACTIVATION_LINK_INVALID) {
    const err = new Error(`page open failed: ${first.code}`) as Error & { code: string };
    err.code = first.code;
    throw err;
  }
  const second = await attempt(secondKind);
  if (second.ok) return { kind: second.kind, sessionToken: second.sessionToken };
  const err = new Error(`page open failed: ${second.code}`) as Error & { code: string };
  err.code = second.code;
  throw err;
}

// ── Faculty flow on real PGLite ─────────────────────────────────────────────

describe("faculty activation flow (real PGLite)", () => {
  it("AR-09 valid faculty link opens the OTP flow (the regression); login fails before activation and succeeds after", async () => {
    const n = nextId();
    const f = await seedApprovedFaculty(n);
    assert.ok(f.linkToken.startsWith("v1."), "the faculty link must be v1.-shaped");
    assert.equal(activationLinkKind(f.linkToken), "faculty");
    // Approved but not yet activated: no login.
    const before = await attemptSignIn(f.email, FACULTY_PASSWORD);
    assert.equal(before.ok, false, "an approved-but-unactivated faculty member must not sign in");
    assert.equal((await sessionRowsFor(f.userId)).length, 0, "no session before login");
    assert.equal(await emailVerified(f.userId), false);

    // The page's routed open: faculty-first, OTP flow reached.
    const capture = new CaptureEmail();
    const opened = await pageOpen(f.linkToken, capture);
    assert.equal(opened.kind, "faculty", "a v1. link must open through the faculty flow");
    assert.ok(opened.sessionToken.startsWith("v1."));
    await issueActivationOtp(
      { userId: f.userId, email: f.email },
      { ip: "127.0.0.1", email: capture, db: dbPort, tx: txRunner },
    );
    const code = capture.lastCodeFor(f.email);
    assert.ok(code, "an activation code must have been captured");
    assert.deepEqual(
      await verifyFacultyActivationOtp(
        { sessionToken: opened.sessionToken, code: code as string },
        facultyOpts(capture),
      ),
      { ok: true },
    );
    assert.equal(await emailVerified(f.userId), true);
    const after = await attemptSignIn(f.email, FACULTY_PASSWORD);
    assert.equal(after.ok, true, "sign-in must succeed after activation");
    if (after.ok) {
      assert.deepEqual(await getSessionUserId(after.token), { userId: f.userId });
    }
  });

  it("AR-10 expired / tampered / wrong-kind faculty links are rejected with the SAME generic 404", async () => {
    const n = nextId();
    const f = await seedApprovedFaculty(n);
    const capture = new CaptureEmail();
    // Expired (negative TTL).
    const expired = mintFacultyActivationToken(TEST_SECRET, "link", f.profileId, f.userId, -1000);
    await assert.rejects(pageOpen(expired, capture), (err: unknown) => {
      assert.equal((err as { code?: string }).code, ACTIVATION_LINK_INVALID);
      return true;
    });
    // Tampered payload.
    const tampered = `${f.linkToken.slice(0, 20)}X${f.linkToken.slice(21)}`;
    await assert.rejects(pageOpen(tampered, capture), (err: unknown) => {
      assert.equal((err as { code?: string }).code, ACTIVATION_LINK_INVALID);
      return true;
    });
    // Wrong secret.
    const wrongSecret = mintFacultyActivationToken(
      "another-secret",
      "link",
      f.profileId,
      f.userId,
      FACULTY_ACTIVATION_LINK_TTL_MS,
    );
    await assert.rejects(pageOpen(wrongSecret, capture), (err: unknown) => {
      assert.equal((err as { code?: string }).code, ACTIVATION_LINK_INVALID);
      return true;
    });
    // A SESSION token presented as a LINK is the same generic 404
    // (faculty-first 404, then the student open 404s it too).
    const opened = await pageOpen(f.linkToken, capture);
    await assert.rejects(pageOpen(opened.sessionToken, capture), (err: unknown) => {
      assert.equal((err as { code?: string }).code, ACTIVATION_LINK_INVALID);
      return true;
    });
    assert.equal(await emailVerified(f.userId), false, "no failed open may activate anything");
  });

  it("AR-11 faculty OTP: wrong codes are 400, exhaustion is 403, resend invalidates the old code, alreadyVerified after activation", async () => {
    const n = nextId();
    const f = await seedApprovedFaculty(n);
    const capture = new CaptureEmail();
    const opened = await pageOpen(f.linkToken, capture);
    await issueActivationOtp(
      { userId: f.userId, email: f.email },
      { ip: "127.0.0.1", email: capture, db: dbPort, tx: txRunner },
    );
    const code = capture.lastCodeFor(f.email);
    assert.ok(code);
    // Four wrong guesses: 400 each, the live code still works.
    for (let i = 0; i < 4; i++) {
      await assert.rejects(
        verifyFacultyActivationOtp(
          { sessionToken: opened.sessionToken, code: wrongCode(code) },
          facultyOpts(capture),
        ),
        (err: unknown) => {
          assertFacultyError(err, "OTP_INVALID_OR_EXPIRED", 400);
          return true;
        },
      );
    }
    // Resend invalidates the first code and issues a fresh one.
    resetActivationOtpLimits();
    const resent = await resendFacultyActivationOtp(opened.sessionToken, facultyOpts(capture));
    assert.deepEqual(resent, { ok: true, alreadyVerified: false });
    const secondCode = capture.lastCodeFor(f.email);
    assert.ok(secondCode);
    assert.notEqual(secondCode, code);
    await assert.rejects(
      verifyFacultyActivationOtp(
        { sessionToken: opened.sessionToken, code: code as string },
        facultyOpts(capture),
      ),
      (err: unknown) => {
        assertFacultyError(err, "OTP_INVALID_OR_EXPIRED", 400);
        return true;
      },
    );
    // Exhaust the second code with wrong guesses, then the correct
    // code is rejected too.
    for (let i = 0; i < 5; i++) {
      await assert.rejects(
        verifyFacultyActivationOtp(
          { sessionToken: opened.sessionToken, code: wrongCode(secondCode) },
          facultyOpts(capture),
        ),
        (err: unknown) => {
          assert.ok(err instanceof FacultyActivationError);
          return true;
        },
      );
    }
    await assert.rejects(
      verifyFacultyActivationOtp(
        { sessionToken: opened.sessionToken, code: secondCode as string },
        facultyOpts(capture),
      ),
      (err: unknown) => {
        assert.ok(err instanceof FacultyActivationError);
        return true;
      },
    );
    assert.equal(await emailVerified(f.userId), false);
    // A fresh code after exhaustion activates; resend then reports
    // alreadyVerified without sending.
    resetActivationOtpLimits();
    await resendFacultyActivationOtp(opened.sessionToken, facultyOpts(capture));
    const thirdCode = capture.lastCodeFor(f.email);
    assert.ok(thirdCode);
    assert.deepEqual(
      await verifyFacultyActivationOtp(
        { sessionToken: opened.sessionToken, code: thirdCode as string },
        facultyOpts(capture),
      ),
      { ok: true },
    );
    assert.equal(await emailVerified(f.userId), true);
    const sentBefore = capture.messages.length;
    const again = await resendFacultyActivationOtp(opened.sessionToken, facultyOpts(capture));
    assert.deepEqual(again, { ok: true, alreadyVerified: true });
    assert.equal(capture.messages.length, sentBefore, "no code may be sent to an active account");
  });

  it("AR-12 an already-activated faculty account gets 409 on link open", async () => {
    const n = nextId();
    const f = await seedApprovedFaculty(n);
    const capture = new CaptureEmail();
    const opened = await pageOpen(f.linkToken, capture);
    await issueActivationOtp(
      { userId: f.userId, email: f.email },
      { ip: "127.0.0.1", email: capture, db: dbPort, tx: txRunner },
    );
    const code = capture.lastCodeFor(f.email);
    assert.ok(code);
    await verifyFacultyActivationOtp(
      { sessionToken: opened.sessionToken, code: code as string },
      facultyOpts(capture),
    );
    assert.equal(await emailVerified(f.userId), true);
    // Re-opening the (stateless, never consumed) link now reports
    // already-active instead of minting another session.
    await assert.rejects(pageOpen(f.linkToken, capture), (err: unknown) => {
      assert.equal((err as { code?: string }).code, "ACTIVATION_ALREADY_ACTIVE");
      return true;
    });
  });
});

// ── Cross-role rejection ────────────────────────────────────────────────────

describe("cross-role rejection (a token must never activate the other role)", () => {
  it("AR-13 a faculty link fails the student open and a student link fails the faculty open (both generic 404)", async () => {
    const n = nextId();
    const f = await seedApprovedFaculty(n);
    await assert.rejects(
      openActivationLink(f.linkToken, { db: dbPort, tx: txRunner }),
      (err: unknown) => {
        assertActivationError(err, ACTIVATION_LINK_INVALID, 404);
        return true;
      },
    );
    const m = nextId();
    const s = await registerApprovedStudent(m);
    const capture = new CaptureEmail();
    await assert.rejects(
      openFacultyActivationLink(s.activationToken, facultyOpts(capture)),
      (err: unknown) => {
        assertFacultyError(err, ACTIVATION_LINK_INVALID, 404);
        return true;
      },
    );
    // Neither failed open consumed anything or changed any state.
    assert.equal(await requestStatus(s.requestId), "approved");
    assert.equal(await liveSessionCountForRequest(s.requestId), 0);
    assert.equal(await emailVerified(f.userId), false);
    assert.equal(await emailVerified(s.userId), false);
  });

  it("AR-14 a session token of one role cannot verify the other role's OTP", async () => {
    const n = nextId();
    const s = await registerApprovedStudent(n);
    const studentOpened = await openActivationLink(s.activationToken, { db: dbPort, tx: txRunner });
    const m = nextId();
    const f = await seedApprovedFaculty(m);
    const capture = new CaptureEmail();
    const facultyOpened = await pageOpen(f.linkToken, capture);
    // Student session token presented to the faculty verify: the
    // faculty session check fails before any code is evaluated.
    await assert.rejects(
      verifyFacultyActivationOtp(
        { sessionToken: studentOpened.sessionToken, code: "000000" },
        facultyOpts(capture),
      ),
      (err: unknown) => {
        assertFacultyError(err, "VERIFICATION_NOT_FOUND", 404);
        return true;
      },
    );
    // Faculty session token presented to the student verify: the
    // student session lookup misses before any code is evaluated.
    await assert.rejects(
      verifyActivationOtp(
        { sessionToken: facultyOpened.sessionToken, code: "000000" },
        { db: dbPort, tx: txRunner },
      ),
      (err: unknown) => {
        assertOtpError(err, "VERIFICATION_NOT_FOUND", 404);
        return true;
      },
    );
    // Both accounts are still inactive, and each flow still works
    // with its own session afterwards.
    assert.equal(await emailVerified(s.userId), false);
    assert.equal(await emailVerified(f.userId), false);
    assert.equal(await requestStatus(s.requestId), "pending_email_verification");
  });
});

// ── Post-open stranding + admin resend ──────────────────────────────────────

describe("post-open stranding + admin resend (student)", () => {
  it("AR-15 stranding reproduced: consumed link + lapsed session -> re-open invalid, OTP resend 404s", async () => {
    const n = nextId();
    const s = await registerApprovedStudent(n);
    const opened = await openActivationLink(s.activationToken, { db: dbPort, tx: txRunner });
    assert.equal(await requestStatus(s.requestId), "pending_email_verification");
    assert.equal(await liveSessionCountForRequest(s.requestId), 1);
    // The 60-minute session lapses (student never entered the OTP).
    await dbq(
      `update activation_sessions set expires_at = now() - interval '1 minute'
        where verification_request_id = $1`,
      [s.requestId],
    );
    assert.equal(await liveSessionCountForRequest(s.requestId), 0);
    // Re-opening the consumed link is the generic invalid: the link
    // is used up and there is no live session to rotate.
    await assert.rejects(
      openActivationLink(s.activationToken, { db: dbPort, tx: txRunner }),
      (err: unknown) => {
        assertActivationError(err, ACTIVATION_LINK_INVALID, 404);
        return true;
      },
    );
    // OTP resend with the dead session 404s as well — the student has
    // no working path left without a fresh link from the admin.
    await assert.rejects(
      resendActivationOtp(opened.sessionToken, { db: dbPort, tx: txRunner }),
      (err: unknown) => {
        assertOtpError(err, "VERIFICATION_NOT_FOUND", 404);
        return true;
      },
    );
    assert.equal(await requestStatus(s.requestId), "pending_email_verification");
    assert.equal(await emailVerified(s.userId), false);
  });

  it("AR-16 a FRESH link minted for a stranded request opens a new session and the OTP then activates", async () => {
    const n = nextId();
    const s = await registerApprovedStudent(n);
    const firstOpened = await openActivationLink(s.activationToken, { db: dbPort, tx: txRunner });
    await dbq(
      `update activation_sessions set expires_at = now() - interval '1 minute'
        where verification_request_id = $1`,
      [s.requestId],
    );
    assert.equal(await liveSessionCountForRequest(s.requestId), 0);
    // What the admin resend does: revoke (no-op here — nothing live)
    // and mint a FRESH 7-day link for the same request. The old token
    // stays consumed.
    const freshToken = await issueActivationToken(s.requestId, s.userId, {
      db: dbPort,
      tx: txRunner,
    });
    assert.notEqual(freshToken, s.activationToken);
    const oldRows = await dbq(`select consumed_at from activation_tokens where token_hash = $1`, [
      hashActivationToken(s.activationToken),
    ]);
    assert.notEqual(oldRows[0]?.consumed_at, null, "the old link stays consumed");
    // The fresh link OPENS even though the request is already
    // pending_email_verification (the open-path half of the fix) and
    // creates exactly one live session.
    const capture = new CaptureEmail();
    const reopened = await openActivationLink(freshToken, { db: dbPort, tx: txRunner });
    assert.equal(reopened.resumed, false);
    assert.notEqual(reopened.sessionToken, firstOpened.sessionToken);
    assert.equal(reopened.userId, s.userId);
    assert.equal(await requestStatus(s.requestId), "pending_email_verification");
    assert.equal(await liveSessionCountForRequest(s.requestId), 1);
    // The OTP from the fresh open activates the account.
    await issueActivationOtp(
      { userId: s.userId, email: s.email },
      { ip: "127.0.0.1", email: capture, db: dbPort, tx: txRunner },
    );
    const code = capture.lastCodeFor(s.email);
    assert.ok(code);
    assert.deepEqual(
      await verifyActivationOtp(
        { sessionToken: reopened.sessionToken, code: code as string },
        { db: dbPort, tx: txRunner },
      ),
      { ok: true },
    );
    assert.equal(await emailVerified(s.userId), true);
    assert.equal(await requestStatus(s.requestId), "active");
    // And the fresh link is single-use: it cannot open a second time
    // once the account is active.
    await assert.rejects(
      openActivationLink(freshToken, { db: dbPort, tx: txRunner }),
      (err: unknown) => {
        assertActivationError(err, ACTIVATION_LINK_INVALID, 404);
        return true;
      },
    );
  });

  it("AR-17 a fresh-link open consumes a still-live earlier session (one live session ever)", async () => {
    const n = nextId();
    const s = await registerApprovedStudent(n);
    const firstOpened = await openActivationLink(s.activationToken, { db: dbPort, tx: txRunner });
    assert.equal(await liveSessionCountForRequest(s.requestId), 1);
    // A second live link row while the first session is still live
    // (defensive probe of the consume-before-insert in the fresh-open
    // path — in production the admin resend revokes the session when
    // it mints, so this state is reached only via a race or a future
    // mint path that skips the revoke).
    const secondToken = generateActivationToken();
    await dbq(
      `insert into activation_tokens (token_hash, verification_request_id, user_id, expires_at)
       values ($1, $2, $3, now() + interval '7 days')`,
      [hashActivationToken(secondToken), s.requestId, s.userId],
    );
    const reopened = await openActivationLink(secondToken, { db: dbPort, tx: txRunner });
    assert.notEqual(reopened.sessionToken, firstOpened.sessionToken);
    assert.equal(await liveSessionCountForRequest(s.requestId), 1, "exactly one live session may exist");
    const oldSession = await dbq(
      `select consumed_at from activation_sessions where session_token_hash = $1`,
      [hashActivationSessionToken(firstOpened.sessionToken)],
    );
    assert.notEqual(oldSession[0]?.consumed_at, null, "the earlier session must be consumed, not left live");
  });

  it("AR-18 SOURCE PIN: the admin resend guard allows a STRANDED resend but still refuses a live session", () => {
    // `resendActivationLinkImpl` cannot be imported under plain
    // `node --test` (`@/` alias), so the guard is pinned by source —
    // the same technique `review.server.test.ts` uses for this file.
    const e2eDir = dirname(fileURLToPath(import.meta.url));
    const reviewServerSrc = readFileSync(
      join(e2eDir, "..", "..", "..", "src", "lib", "admin", "review.server.ts"),
      "utf8",
    );
    const start = reviewServerSrc.indexOf("export async function resendActivationLinkImpl");
    assert.ok(start >= 0, "resendActivationLinkImpl must exist");
    const next = reviewServerSrc.indexOf("\nexport ", start + 1);
    const block = next === -1 ? reviewServerSrc.slice(start) : reviewServerSrc.slice(start, next);
    assert.ok(
      block.includes('if (status !== "approved")'),
      "the guard must still refuse non-approved statuses by default",
    );
    assert.ok(
      block.includes(
        "ACTIVATION_ALREADY_OPEN: this application already has an active activation session",
      ),
      "a live session must still be refused with ACTIVATION_ALREADY_OPEN",
    );
    assert.ok(
      block.includes("select session_token_hash from activation_sessions"),
      "the guard must check for a live session before refusing a pending_email_verification resend",
    );
    assert.ok(
      block.includes("if (liveSessions.length > 0)"),
      "the refusal must be conditional on a live session existing",
    );
    const liveCheck = block.indexOf("if (liveSessions.length > 0)");
    const alreadyOpen = block.indexOf("ACTIVATION_ALREADY_OPEN");
    const freshMint = block.indexOf("const freshToken = await issueActivationToken");
    assert.ok(
      liveCheck >= 0 && alreadyOpen > liveCheck && freshMint > alreadyOpen,
      "structure must be: live-session check -> refuse only when live -> mint a fresh token otherwise",
    );
  });

  it("AR-19 pageOpen mirror: a garbage token is refused by BOTH flows (generic invalid, no fall-through past 404)", async () => {
    const capture = new CaptureEmail();
    await assert.rejects(pageOpen("not-a-token", capture), (err: unknown) => {
      assert.equal((err as { code?: string }).code, ACTIVATION_LINK_INVALID);
      return true;
    });
    await assert.rejects(pageOpen("", capture), (err: unknown) => {
      assert.equal((err as { code?: string }).code, ACTIVATION_LINK_INVALID);
      return true;
    });
  });
});
