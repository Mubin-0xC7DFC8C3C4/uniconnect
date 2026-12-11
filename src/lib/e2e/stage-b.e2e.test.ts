/**
 * Stage B end-to-end (handler level) — UniConnect Phase 2.
 *
 * Chains the REAL server modules in production order against REAL,
 * isolated, in-memory PGLite databases with the REAL migration files
 * applied (`createTestPglite` — every `migrations/*.sql`, incl.
 * 0014–0017). No fake DbPort, no production database, no live provider,
 * no secret, no network egress. Synthetic data only
 * (`@e2e-test.example`); the real application c25b3803 is never touched.
 *
 * WHAT THIS FILE PROVES (gaps the module tests do not chain together):
 * - SB-01 student REJECTION state: a rejected application can never
 *   become login-eligible on the OLD request (no token is minted by a
 *   rejection, the email stays unverified), cannot sign in, and the
 *   route gate refuses it; the identity is NOT reserved forever —
 *   the applicant may re-register with the same email + own student
 *   ID (migration 0020), opening a NEW `pending_review` request on
 *   the SAME user row while the old request stays `rejected` — OTP-GATED
 *   by migration 0021 (owner decision H1): inbox ownership is proven
 *   with a code first and the submit presents the single-use token. The
 *   full re-register -> approve -> link -> OTP -> login chain is
 *   proven in `registration-auth.e2e.test.ts` E2E-14; this test proves
 *   the rejection STATE + the re-registration itself.
 * - SB-02 faculty full chain: register -> admin approve -> activation
 *   link email -> open -> OTP -> active -> REAL Better Auth sign-in ->
 *   dashboard -> assignment -> roster -> attendance -> marks entry +
 *   calculation -> submit -> admin review -> return (reopen) ->
 *   edit -> resubmit; plus isolation (faculty B, student, signed-out).
 * - SB-03 routine version history: publish v1 -> publish v2, v1 stops
 *   being current, the student sees v2 only; publish audit rows exist.
 * - SB-04 results cumulative history: publish semester 1 -> publish
 *   semester 2; semester-1 records (incl. the F attempt) are never
 *   overwritten, CGPA finalises per semester and overall; the student
 *   sees only their own published records — the exact rows the
 *   transcript CSV download serialises.
 * - SB-05 admin Control Center: every tab implementation returns real
 *   data from the database and every management action hits the real
 *   backend; the activity log surfaces the real audit rows the
 *   publish/submit flows wrote.
 *
 * WHAT IS SIMULATED (labelled SIMULATED — never live proof):
 * - Email capture (in-memory adapters recording what the real code
 *   would send; OTP codes read back from the captured text). No email
 *   ever leaves this process.
 * - Storage capture (in-memory object store for the routine/result
 *   upload bytes). No Supabase/local provider is touched.
 * - The module Auth double (`TestAuth`, `x-test-user` header) for the
 *   faculty API — the faculty member's REAL Better Auth sign-in is
 *   proven separately with a real Better Auth instance over the same
 *   PGLite (SB-02), exactly as `registration-auth.e2e.test.ts` does
 *   for students.
 *
 * WHAT THIS FILE DELIBERATELY DOES NOT PROVE:
 * - The admin student decision itself (`decideApplicationImpl`):
 *   that module imports the `@/` alias and cannot be imported under
 *   plain `node --test` (reproduced 2026-11-28; see the file header of
 *   `registration-auth.e2e.test.ts`). Its behaviour is pinned by
 *   source in `review.server.test.ts` and proven over real HTTP by
 *   `scripts/e2e-registration-auth.mjs`. Where this file needs a
 *   rejected application it applies ONLY the decision's database
 *   effect (a direct SQL update) and says so at each site — the same
 *   convention the approval simulation in `registration-auth.e2e`
 *   uses. This file proves the rejection STATE behaves correctly
 *   end-to-end, not the decision CTE.
 * - No notifications/outbox rows are asserted for routine/result
 *   publication or marks submission: no such mechanism exists in the
 *   code — those flows write `audit_logs` rows (`routine.published`,
 *   `results.published`, `MARKS_SHEET_SUBMITTED`, `MARKS_SHEET_RETURNED`),
 *   which ARE asserted here and surfaced by `listActivityImpl`.
 *   The rejection email outbox enqueue lives inside
 *   `decideApplicationImpl` (unimportable here) and stays source-pinned.
 * - Live Google Classroom is UNPROVEN (no credentials supplied);
 *   Google is a disabled client here, as in `faculty.test.ts`.
 */
import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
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
import type { PGlite } from "@electric-sql/pglite";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import {
  registerStudent,
  type DbPort,
} from "../registration/register.server.ts";
import {
  __resetRateLimitsForTests as resetActivationOtpLimits,
  issueActivationOtp,
} from "../registration/activation-otp.server.ts";
import {
  __resetRateLimitsForTests as resetReregistrationOtpLimits,
  requestReregistrationOtp,
  verifyReregistrationOtp,
} from "../registration/reregistration-otp.server.ts";
import { classifyGate, type SessionGate } from "../auth/session-gate.ts";
import {
  ACCOUNT_NOT_ACTIVE,
  requireActiveStudent,
  StudentNotActiveError,
} from "../registration/student-status.server.ts";
import { createFacultyApi, type ApiResponse } from "../faculty/api/router.ts";
import type {
  AuthAdapter,
  EmailAdapter,
  Principal,
  RawRequest,
} from "../faculty/adapters/interfaces.ts";
import {
  AesGcmTokenCipher,
  InMemoryRateLimiter,
  systemClock,
} from "../faculty/adapters/defaults.ts";
import {
  DisabledGoogleOAuthClient,
  UniConnectAuditSink,
  UniConnectDirectoryAdapter,
  UniConnectIdentityAdapter,
  createTestPgDb,
} from "../faculty/adapters.ts";
import type { Deps, ModuleConfig } from "../faculty/services/context.ts";
import {
  FacultyActivationError,
  openFacultyActivationLink,
  verifyFacultyActivationOtp,
} from "../faculty/activation.server.ts";
import { createSqlRoutineDb } from "../routine/match.server.ts";
import {
  createRoutineUploadImpl,
  publishRoutineImpl,
  type RoutineStorage,
} from "../routine/admin.server.ts";
import { getMyRoutineImpl } from "../routine/student.server.ts";
import { createSqlResultDb } from "../results/match.server.ts";
import {
  createResultUploadImpl,
  finalizeCgpaImpl,
  publishResultsImpl,
  type ResultStorage,
} from "../results/admin.server.ts";
import { getMyResultsImpl } from "../results/student.server.ts";
import {
  deleteAcademicImpl,
  getOverviewImpl,
  getPoliciesImpl,
  getStudentDetailImpl,
  listAcademicImpl,
  listActivityImpl,
  listApprovalsImpl,
  listStudentsImpl,
  saveAcademicImpl,
  setPolicyImpl,
  setStudentStatusImpl,
} from "../admin/control-center.server.ts";
const APP_BASE_URL = "https://uniconnect.tahmidanwarmubin.workers.dev";
const FACULTY_ACTIVATION_SECRET = "stage-b-e2e-test-secret-do-not-use";
const FACULTY_PASSWORD = "correct-horse-battery-staple";

// ── Shared PGLite helpers ──────────────────────────────────────────────────

function dbPortFor(pg: PGlite): DbPort {
  return {
    query: async (text, params = []) =>
      (await pg.query(text, params)).rows as Record<string, unknown>[],
  };
}

/** Transaction runner over a test PGLite, for impls that take a `tx`. */
function txRunnerFor(pg: PGlite) {
  return async <T>(fn: (db: DbPort) => Promise<T>): Promise<T> =>
    pg.transaction(async (trx) => {
      const port = dbPortFor(trx as unknown as PGlite);
      return fn(port);
    });
}

// ── Real Better Auth over a test PGLite (transcribed dialect) ──────────────
// Same transcription as `registration-auth.e2e.test.ts`: the app's own
// `src/lib/auth/pglite-dialect.ts` uses TypeScript parameter properties,
// which `node --experimental-strip-types` cannot parse. Only the two
// constructors differ (explicit field assignment). Same library, same
// config values as the app singleton: email/password only,
// `disableSignUp: true`, `requireEmailVerification: true`, 7-day
// sessions, cookie cache disabled, bearer plugin.

function testPgliteDialect(getClient: () => Promise<PGlite> | PGlite): Dialect {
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
    if (this.client === undefined) this.client = await this.getClient();
    if (this.connection !== undefined) {
      return new Promise((resolve) => {
        this.queue.push(resolve);
      });
    }
    this.connection = new TestPGliteConnection(this.client);
    return this.connection;
  }

  async releaseConnection(connection: DatabaseConnection): Promise<void> {
    if (connection !== this.connection) throw new Error("Invalid connection");
    const next = this.queue.shift();
    if (next === undefined) {
      this.connection = undefined;
      return;
    }
    next(this.connection);
  }

  async beginTransaction(conn: DatabaseConnection, settings: TransactionSettings): Promise<void> {
    const c = conn as TestPGliteConnection;
    if (settings.isolationLevel) {
      await c.executeQuery(
        CompiledQuery.raw(`start transaction isolation level ${settings.isolationLevel}`),
      );
    } else {
      await c.executeQuery(CompiledQuery.raw("begin"));
    }
  }

  async commitTransaction(conn: DatabaseConnection): Promise<void> {
    await (conn as TestPGliteConnection).executeQuery(CompiledQuery.raw("commit"));
  }

  async rollbackTransaction(conn: DatabaseConnection): Promise<void> {
    await (conn as TestPGliteConnection).executeQuery(CompiledQuery.raw("rollback"));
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
    const result = await this.client.query(compiledQuery.sql, [...compiledQuery.parameters]);
    if (result.affectedRows) {
      return { numAffectedRows: BigInt(result.affectedRows), rows: result.rows as O[] };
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
    const result = await this.client.query(compiledQuery.sql, [...compiledQuery.parameters]);
    for (let i = 0; i < result.rows.length; i += chunkSize) {
      yield { rows: result.rows.slice(i, i + chunkSize) as O[] };
    }
  }
}

function makeTestAuth(pg: PGlite) {
  return betterAuth({
    secret: randomBytes(32).toString("hex"),
    database: testPgliteDialect(() => pg),
    emailAndPassword: { enabled: true, disableSignUp: true, requireEmailVerification: true },
    session: { expiresIn: 60 * 60 * 24 * 7, updateAge: 60 * 60 * 24, cookieCache: { enabled: false } },
    plugins: [bearer()],
  });
}

async function attemptSignIn(
  auth: ReturnType<typeof makeTestAuth>,
  email: string,
  password: string,
): Promise<{ ok: true; userId: string; token: string } | { ok: false; error: unknown }> {
  try {
    const res = (await auth.api.signInEmail({ body: { email, password } })) as unknown as {
      user?: { id?: string };
      session?: { token?: string };
      token?: string;
    };
    const token = res.session?.token ?? res.token;
    const userId = res.user?.id;
    if (typeof token !== "string" || token.length === 0) return { ok: false, error: new Error("no session token") };
    if (typeof userId !== "string" || userId.length === 0) return { ok: false, error: new Error("no user") };
    return { ok: true, userId, token };
  } catch (err) {
    return { ok: false, error: err };
  }
}

// ── SB-01: student rejection state ─────────────────────────────────────────

describe("SB-01 student rejection state (real handlers, SIMULATED decision effect)", () => {
  let t: TestPglite;
  let db: DbPort;
  let tx: ReturnType<typeof txRunnerFor>;
  let auth: ReturnType<typeof makeTestAuth>;

  beforeEach(async () => {
    resetActivationOtpLimits();
    resetReregistrationOtpLimits();
    t = await createTestPglite();
    db = dbPortFor(t.pg);
    tx = txRunnerFor(t.pg);
    auth = makeTestAuth(t.pg);
  });

  it("a rejected application can never activate, cannot sign in, and the gate refuses it — but the applicant may re-register on the same row", async () => {
    const input = {
      fullName: "E2E Rejected One",
      studentId: "E2E-200001",
      department: "CSE",
      batch: "2023",
      phone: "+8801712000001",
      personalEmail: "e2e-rejected@e2e-test.example",
      password: "E2ePassword1",
      confirmPassword: "E2ePassword1",
    };
    const reg = await registerStudent(input, { db: tx });
    assert.equal(reg.status, "pending_review");
    // SIMULATED decision effect ONLY (see file header): the decision
    // CTE itself cannot run under node --test. The request + profile
    // become `rejected` with a reason, exactly as the decision writes.
    const decided = await db.query(
      `update verification_requests set status = 'rejected', decision_reason = 'ID photo unreadable'
        where id = $1 and status = 'pending_review' returning id`,
      [reg.verificationRequestId],
    );
    assert.equal(decided.length, 1);
    await db.query(
      `update student_profiles set status = 'rejected' where user_id = $1`,
      [reg.userId],
    );
    const profile = await db.query(`select status from student_profiles where user_id = $1`, [reg.userId]);
    assert.equal(profile[0]?.status, "rejected");
    const request = await db.query(`select status, decision_reason from verification_requests where id = $1`, [reg.verificationRequestId]);
    assert.equal(request[0]?.status, "rejected");
    assert.equal(request[0]?.decision_reason, "ID photo unreadable");
    // No activation token was minted for this request — a rejection
    // mints none (tokens are minted only by an approval, on the
    // restored activation flow, owner brief 2026-11-30 §3).
    const activationTokens = await db.query(`select token_hash from activation_tokens where verification_request_id = $1`, [reg.verificationRequestId]);
    assert.equal(activationTokens.length, 0);
    const activationSessions = await db.query(`select session_token_hash from activation_sessions where verification_request_id = $1`, [reg.verificationRequestId]);
    assert.equal(activationSessions.length, 0);
    const activationOtps = await db.query(`select id from otp_codes where user_id = $1 and purpose = 'activation'`, [reg.userId]);
    assert.equal(activationOtps.length, 0);
    // Sign-in is denied: the email was never verified.
    const denied = await attemptSignIn(auth, input.personalEmail, input.password);
    assert.equal(denied.ok, false, "rejected student sign-in must be denied");
    if (!denied.ok) {
      const message = denied.error instanceof Error ? denied.error.message : String(denied.error);
      assert.match(message, /verif/i);
    }
    const sessions = await db.query(`select id from "session" where "userId" = $1`, [reg.userId]);
    assert.equal(sessions.length, 0, "denied sign-in creates no session");
    // The route gate refuses the student area (and requireActiveStudent
    // refuses every student action).
    const gate: SessionGate = {
      mode: "live",
      devMode: false,
      signedIn: true,
      userId: reg.userId,
      studentStatus: "rejected",
      requestStatus: "rejected",
      isAdmin: false,
    };
    assert.equal(classifyGate(gate, "student"), "login");
    // NOTE: `requireActiveStudent` refuses every non-`active` profile
    // (restored 2026-11-30, H2): a rejected profile is refused here as
    // well as at sign-in (`requireEmailVerification`, proven above) and
    // by the route gate (proven just above).
    await assert.rejects(
      () => requireActiveStudent(reg.userId, db),
      (err: unknown) => {
        assert.ok(err instanceof StudentNotActiveError);
        assert.equal((err as { code: string }).code, ACCOUNT_NOT_ACTIVE);
        return true;
      },
    );
    // Rejection is terminal for the OLD request only: the same email +
    // the applicant's OWN student ID re-registers a NEW application on
    // the SAME user row (migration 0020) — OTP-GATED by migration 0021
    // (owner decision H1): the applicant first proves inbox ownership
    // via a code (REAL `requestReregistrationOtp` /
    // `verifyReregistrationOtp`, the code read back from a capturing
    // fake email) and presents the single-use token. The old request
    // stays `rejected` forever; the new one is `pending_review`.
    const sent: { to: string; text: string }[] = [];
    await requestReregistrationOtp(input.personalEmail, {
      ip: "127.0.0.1",
      email: {
        send: async (msg: { to: string; text: string }) => {
          sent.push(msg);
          return { messageId: "sb-01-1" };
        },
      },
      db,
      tx,
    });
    const reregCode = sent[0]?.text.match(/(\d{6})/)?.[1];
    assert.ok(reregCode, "the capturing fake email must carry a re-registration code");
    const { token: reregistrationToken } = await verifyReregistrationOtp(
      input.personalEmail,
      reregCode as string,
      { db, tx },
    );
    const reRegistered = await registerStudent(
      {
        ...input,
        password: "E2ePassword1New",
        confirmPassword: "E2ePassword1New",
        phone: "+8801712000099",
        reregistrationToken,
      },
      { db: tx },
    );
    assert.equal(reRegistered.userId, reg.userId, "re-registration must reuse the same user row");
    assert.notEqual(reRegistered.verificationRequestId, reg.verificationRequestId);
    assert.equal(reRegistered.status, "pending_review");
    assert.equal(reRegistered.reRegistered, true);
    const oldRequest = await db.query(`select status from verification_requests where id = $1`, [reg.verificationRequestId]);
    assert.equal(oldRequest[0]?.status, "rejected", "the old request stays rejected");
    assert.equal(
      (await db.query(`select status from verification_requests where id = $1`, [reRegistered.verificationRequestId]))[0]?.status,
      "pending_review",
    );
    assert.equal(
      (await db.query(`select status from student_profiles where user_id = $1`, [reg.userId]))[0]?.status,
      "pending_review",
    );
    // The new application is pending, so sign-in is still denied — the
    // student must go through approval -> link -> OTP first (that full
    // chain is proven in registration-auth.e2e.test.ts E2E-14).
    const stillDenied = await attemptSignIn(auth, input.personalEmail, "E2ePassword1New");
    assert.equal(stillDenied.ok, false, "re-registered (pending) sign-in must be denied");
    // And while the new application is pending, a further duplicate
    // registration is the generic 409 again.
    await assert.rejects(
      () => registerStudent({ ...input, phone: "+8801712000098" }, { db: tx }),
      (err: unknown) => {
        assert.equal((err as { status?: number }).status, 409);
        return true;
      },
    );
    await t.pg.close();
  });
});

// ── SB-02: faculty full chain ──────────────────────────────────────────────

interface FacultySentEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
}

class ModuleTestEmail implements EmailAdapter {
  sent: FacultySentEmail[] = [];
  async send(msg: FacultySentEmail): Promise<void> {
    this.sent.push(msg);
  }
}

class ModuleTestAuth implements AuthAdapter {
  private principals = new Map<string, Principal>();
  set(userId: string, role: string, email?: string) {
    this.principals.set(userId, { userId, role, email });
  }
  async authenticate(req: RawRequest): Promise<Principal | null> {
    return this.principals.get(req.headers["x-test-user"] ?? "") ?? null;
  }
}

class CaptureHostEmail {
  sent: { to: string; subject: string; text: string }[] = [];
  async send(msg: { to: string; subject: string; text: string; html?: string }): Promise<{ messageId: string }> {
    this.sent.push({ to: msg.to, subject: msg.subject, text: msg.text });
    return { messageId: "test-1" };
  }
  latestCode(): string {
    const text = this.sent[this.sent.length - 1]?.text ?? "";
    const m = /(\d{6})/.exec(text);
    assert.ok(m, "no 6-digit code in captured email text");
    return m[1];
  }
}

class EmptyClassroom {
  readonly source = "GOOGLE" as const;
  async listCourses() {
    return [];
  }
  async listCourseWork() {
    return [];
  }
  async listStudents() {
    return [];
  }
  async listSubmissions() {
    return [];
  }
}

interface FacultyHarness {
  pg: PGlite;
  db: DbPort;
  tx: ReturnType<typeof txRunnerFor>;
  deps: Deps;
  api: ReturnType<typeof createFacultyApi>;
  auth: ModuleTestAuth;
  email: ModuleTestEmail;
  hostEmail: CaptureHostEmail;
  call: (method: string, path: string, userId: string | null, body?: unknown) => Promise<ApiResponse>;
  registerFaculty: (name: string) => Promise<{ profileId: string; userId: string; email: string }>;
  approveFaculty: (profileId: string) => Promise<ApiResponse>;
  assign: (facultyProfileId: string) => Promise<string>;
}

async function makeFacultyHarness(): Promise<FacultyHarness> {
  const { pg, sql } = await createTestPglite();
  const sqlProvider = () => Promise.resolve(sql);
  await pg.exec(
    `insert into departments(id,name,code) values('d1','CSE','CSE');
     insert into programs(id,department_id,name,code) values('p1','d1','BSc CSE','BSC-CSE');
     insert into batches(id,program_id,batch_no,name) values('b60','p1',60,'60th');
     insert into sections(id,batch_id,name) values('s60a','b60','A');
     insert into academic_sessions(id,name,term,year) values('as1','Autumn 2026','Autumn',2026);
     insert into courses(id,code,title,short_form) values('c1','CSE-421','Artificial Intelligence','AI');
     insert into course_offerings(id,course_id,academic_session_id,batch_id,section_id)
       values('o1','c1','as1','b60','s60a');
     insert into "user"(id,name,email,"emailVerified") values('admin-1','Test Admin','admin@e2e-test.example',true);
     insert into admin_roles(user_id,role) values('admin-1','platform_admin');
     insert into "user"(id,name,email,"emailVerified") values('stu-1','Student One','student1@e2e-test.example',true);
     insert into "user"(id,name,email,"emailVerified") values('stu-2','Student Two','student2@e2e-test.example',true);
     insert into student_profiles(user_id,full_name,phone,personal_email,student_id)
       values('stu-1','Student One','01000000001','student1@e2e-test.example','222-115-068'),
              ('stu-2','Student Two','01000000002','student2@e2e-test.example','222-115-133');
     insert into enrollments(id,student_user_id,course_offering_id,batch_id,section_id)
       values('e1','stu-1','o1','b60','s60a'),('e2','stu-2','o1','b60','s60a')`,
  );
  const db = dbPortFor(pg);
  const tx = txRunnerFor(pg);
  const auth = new ModuleTestAuth();
  auth.set("admin-1", "ADMIN", "admin@e2e-test.example");
  auth.set("stu-1", "STUDENT", "student1@e2e-test.example");
  auth.set("stu-2", "STUDENT", "student2@e2e-test.example");
  const email = new ModuleTestEmail();
  const hostEmail = new CaptureHostEmail();
  const config: ModuleConfig = {
    allowedEmailDomains: ["e2e-test.example"],
    adminRoles: ["ADMIN"],
    reopenRoles: ["FACULTY", "ADMIN"],
    categoryRules: { projectKeywords: ["project"], othersKeywords: ["quiz", "presentation", "lab", "viva", "participation"] },
    appBaseUrl: APP_BASE_URL,
    demoMode: false,
    driveVerify: false,
  };
  const deps: Deps = {
    db: createTestPgDb(pg),
    identity: new UniConnectIdentityAdapter(sqlProvider),
    directory: new UniConnectDirectoryAdapter(sqlProvider),
    email,
    cipher: new AesGcmTokenCipher(randomBytes(32).toString("base64")),
    rateLimiter: new InMemoryRateLimiter(),
    clock: systemClock,
    audit: new UniConnectAuditSink(sqlProvider),
    google: new DisabledGoogleOAuthClient(),
    classroom: new EmptyClassroom() as never,
    config,
    activationSecret: FACULTY_ACTIVATION_SECRET,
  };
  const api = createFacultyApi(deps, auth);
  const call = async (method: string, path: string, userId: string | null, body?: unknown) => {
    const [p, qs] = path.split("?");
    const query = Object.fromEntries(new URLSearchParams(qs ?? ""));
    return api.handle({
      method,
      path: p,
      query,
      headers: { "content-type": "application/json", "x-test-user": userId ?? undefined },
      body,
      ip: "203.0.113.1",
    });
  };
  const registerFaculty = async (name: string) => {
    const emailAddr = `${name.toLowerCase().replace(/\W+/g, ".")}@e2e-test.example`;
    const reg = await call("POST", "/faculty/register", null, {
      fullName: name,
      email: emailAddr,
      password: FACULTY_PASSWORD,
      designation: "Lecturer",
      department: "CSE",
    });
    assert.equal(reg.status, 201, `register failed: ${JSON.stringify(reg.json)}`);
    const profileId = (reg.json as { profileId: string }).profileId;
    const row = await pg.query<{ id: string }>(`select id from "user" where email = $1`, [emailAddr]);
    const userId = row.rows[0].id as string;
    auth.set(userId, "FACULTY", emailAddr);
    return { profileId, userId, email: emailAddr };
  };
  const approveFaculty = (profileId: string) =>
    call("POST", `/admin/faculty/${profileId}/approve`, "admin-1", {});
  const assign = async (facultyProfileId: string) => {
    const r = await call("POST", "/admin/assignments", "admin-1", {
      facultyProfileId,
      courseCode: "CSE 421",
      courseTitle: "Artificial Intelligence",
      batchRef: "b60",
      batchLabel: "60 Batch",
      sectionRef: "s60a",
      sectionLabel: "A",
      maxAssignmentMarks: "10",
      maxProjectMarks: "15",
      maxOthersMarks: "5",
      maxAttendanceMarks: "10",
      schedules: [
        { dayOfWeek: 0, startTime: "09:00", endTime: "10:30", room: "R-301" },
        { dayOfWeek: 2, startTime: "11:00", endTime: "12:30", room: "R-301" },
      ],
    });
    assert.equal(r.status, 201, `assign failed: ${JSON.stringify(r.json)}`);
    return (r.json as { id: string }).id;
  };
  return { pg, db, tx, deps, api, auth, email, hostEmail, call, registerFaculty, approveFaculty, assign };
}

function facultyActivationOpts(h: FacultyHarness) {
  return { db: h.db, tx: h.tx, email: h.hostEmail, secret: FACULTY_ACTIVATION_SECRET, ip: "203.0.113.1" };
}

function extractFacultyLinkToken(html: string): string {
  const m = /\/activate\?token=([A-Za-z0-9._-]+)/.exec(html);
  assert.ok(m, "no activation link in approval email html");
  return m[1];
}

describe("SB-02 faculty full chain (real faculty API + real activation + real Better Auth sign-in)", () => {
  let h: FacultyHarness;

  beforeEach(async () => {
    resetActivationOtpLimits();
    h = await makeFacultyHarness();
  });

  it("register -> approve -> link -> OTP -> active -> sign-in -> dashboard -> assignment -> roster -> attendance -> marks -> submit -> admin return -> resubmit", async () => {
    // Register: PENDING, one profile, credential account (scrypt hash).
    const f = await h.registerFaculty("Chain Faculty");
    const profileRows = await h.pg.query<{ approval_status: string }>(
      `select approval_status from fac_faculty_profiles where id = $1`,
      [f.profileId],
    );
    assert.equal(profileRows.rows[0]?.approval_status, "PENDING");
    const accountRows = await h.pg.query<{ password: string }>(
      `select password from "account" where "userId" = $1 and "providerId" = 'credential'`,
      [f.userId],
    );
    assert.equal(accountRows.rows.length, 1);
    assert.notEqual(accountRows.rows[0]?.password, FACULTY_PASSWORD, "password must be stored hashed, never plaintext");
    // Pending faculty cannot reach faculty resources yet.
    assert.equal((await h.call("GET", "/faculty/dashboard", f.userId)).status, 403);
    // Approve: one HTML activation email with a 7-day link, never a sign-in link.
    const approved = await h.approveFaculty(f.profileId);
    assert.equal(approved.status, 200);
    assert.equal((approved.json as { emailSent: boolean }).emailSent, true);
    assert.equal(h.email.sent.length, 1);
    assert.equal(h.email.sent[0].to, f.email);
    assert.ok(h.email.sent[0].html.includes("/activate?token=v1."));
    assert.ok(!h.email.sent[0].html.includes("/login"));
    // Open the link -> 60-minute session; OTP issued; correct code activates.
    const opened = await openFacultyActivationLink(extractFacultyLinkToken(h.email.sent[0].html), facultyActivationOpts(h));
    assert.equal(opened.userId, f.userId);
    assert.equal(opened.resumed, false);
    await issueActivationOtp(
      { userId: f.userId, email: f.email },
      { ip: "203.0.113.1", email: h.hostEmail, db: h.db, tx: h.tx },
    );
    const code = h.hostEmail.latestCode();
    assert.deepEqual(
      await verifyFacultyActivationOtp({ sessionToken: opened.sessionToken, code }, facultyActivationOpts(h)),
      { ok: true },
    );
    const verified = await h.pg.query<{ emailVerified: boolean }>(`select "emailVerified" from "user" where id = $1`, [f.userId]);
    assert.equal(verified.rows[0]?.emailVerified, true);
    // The SAME code cannot verify twice.
    await assert.rejects(
      verifyFacultyActivationOtp({ sessionToken: opened.sessionToken, code }, facultyActivationOpts(h)),
      (err: unknown) => err instanceof FacultyActivationError && err.code === "OTP_INVALID_OR_EXPIRED",
    );
    // REAL Better Auth sign-in now works (emailVerified + credential account).
    const testAuth = makeTestAuth(h.pg);
    const signedIn = await attemptSignIn(testAuth, f.email, FACULTY_PASSWORD);
    assert.equal(signedIn.ok, true, `faculty sign-in must succeed: ${signedIn.ok ? "" : String((signedIn as { error: unknown }).error)}`);
    if (signedIn.ok) {
      const session = (await testAuth.api.getSession({
        headers: new Headers({ authorization: `Bearer ${signedIn.token}` }),
      })) as unknown as { user?: { id?: string } } | null;
      assert.equal(session?.user?.id, f.userId);
    }
    // Dashboard: the class appears on the faculty's own dashboard.
    // (The old routine-CSV assertion was removed 2026-12-10 with the
    // faculty routine download itself — routine download is deferred
    // for both Student and Faculty, v1.1.2. The dashboard check above
    // already proves the assigned class is visible to its faculty.)
    const courseId = await h.assign(f.profileId);
    const dash = await h.call("GET", "/faculty/dashboard", f.userId);
    assert.equal(dash.status, 200);
    const dashClasses = (dash.json as { days: { classes: { courseCode: string; room: string }[] }[] }).days.flatMap((d) => d.classes);
    assert.ok(dashClasses.some((c) => c.courseCode === "CSE 421" && c.room === "R-301"), "dashboard must show the assigned class");
    // Roster: the section page + the attendance day list both enrolled students.
    const section = await h.call("GET", `/faculty/sections/${courseId}`, f.userId);
    assert.equal(section.status, 200);
    assert.ok(JSON.stringify(section.json).includes("CSE 421"));
    const day = await h.call("GET", `/faculty/sections/${courseId}/attendance?date=2026-03-02`, f.userId);
    assert.equal(day.status, 200);
    const dayStudents = (day.json as { students: { studentId: string }[] }).students;
    assert.deepEqual(dayStudents.map((s) => s.studentId).sort(), ["222-115-068", "222-115-133"]);
    // Attendance: full roster required; 1 present / 1 absent -> matrix marks 10.00 / 0.00.
    const partial = await h.call("PUT", `/faculty/sections/${courseId}/attendance`, f.userId, {
      date: "2026-03-02",
      records: [{ studentRef: "stu-1", status: "PRESENT" }],
    });
    assert.equal(partial.status, 400, "partial roster must be refused");
    const saved = await h.call("PUT", `/faculty/sections/${courseId}/attendance`, f.userId, {
      date: "2026-03-02",
      records: [
        { studentRef: "stu-1", status: "PRESENT" },
        { studentRef: "stu-2", status: "ABSENT" },
      ],
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal((saved.json as { present: number }).present, 1);
    const matrix = await h.call("GET", `/faculty/sections/${courseId}/attendance/matrix`, f.userId);
    const m = matrix.json as { heldDays: number; students: { studentId: string; attendanceMarks: string }[] };
    assert.equal(m.heldDays, 1);
    assert.equal(m.students.find((s) => s.studentId === "222-115-068")?.attendanceMarks, "10.00");
    assert.equal(m.students.find((s) => s.studentId === "222-115-133")?.attendanceMarks, "0.00");
    // Marks entry + calculation: totals include the auto attendance marks.
    const entered = await h.call("PUT", `/faculty/sections/${courseId}/marks-sheet`, f.userId, {
      entries: [
        { studentRef: "stu-1", assignment: "8", project: "12", others: "4" },
        { studentRef: "stu-2", assignment: "6", project: "10", others: "3" },
      ],
      expectedVersion: 1,
    });
    assert.equal(entered.status, 200, JSON.stringify(entered.json));
    const sheet = await h.call("GET", `/faculty/sections/${courseId}/marks-sheet`, f.userId);
    const entries = (sheet.json as { entries: { studentId: string; total: string; attendance: string }[] }).entries;
    assert.equal(entries.find((e) => e.studentId === "222-115-068")?.total, "34.00");
    assert.equal(entries.find((e) => e.studentId === "222-115-133")?.total, "19.00");
    // Submit locks the sheet (423); admin sees it (A13: drafts hidden, submitted visible).
    assert.equal((await h.call("GET", "/admin/marks-sheets", "admin-1")).status, 200);
    assert.equal(((await h.call("GET", "/admin/marks-sheets", "admin-1")).json as unknown[]).length, 0, "draft must stay hidden from admin");
    assert.equal((await h.call("POST", `/faculty/sections/${courseId}/marks-sheet/submit`, f.userId, {})).status, 200);
    assert.equal(
      (await h.call("PUT", `/faculty/sections/${courseId}/marks-sheet`, f.userId, {
        entries: [{ studentRef: "stu-1", assignment: "9" }],
        expectedVersion: 2,
      })).status,
      423,
    );
    const adminList = await h.call("GET", "/admin/marks-sheets", "admin-1");
    assert.equal(((adminList.json as unknown[]) ?? []).length, 1);
    const sheetId = (adminList.json as { sheetId: string }[])[0].sheetId;
    assert.equal((await h.call("GET", `/admin/marks-sheets/${sheetId}`, "admin-1")).status, 200);
    // Admin return (reopen) with a reason unlocks; faculty edits and resubmits.
    assert.equal(
      (await h.call("POST", `/admin/marks-sheets/${sheetId}/return`, "admin-1", { reason: "Assignment marks look wrong" })).status,
      200,
    );
    const afterReturn = await h.call("GET", `/faculty/sections/${courseId}/marks-sheet`, f.userId);
    const liveVersion = (afterReturn.json as { sheet: { version: number } }).sheet.version;
    assert.equal(
      (await h.call("PUT", `/faculty/sections/${courseId}/marks-sheet`, f.userId, {
        entries: [{ studentRef: "stu-1", assignment: "9" }],
        expectedVersion: liveVersion,
      })).status,
      200,
    );
    assert.equal((await h.call("POST", `/faculty/sections/${courseId}/marks-sheet/submit`, f.userId, {})).status, 200);
    // Audit trail: two submissions, one return — never silently reopened.
    const audit = await h.pg.query<{ action: string; n: string }>(
      `select action, count(*)::text as n from audit_logs where action in ('MARKS_SHEET_SUBMITTED','MARKS_SHEET_RETURNED') group by action order by action`,
    );
    assert.deepEqual(
      audit.rows.map((r) => [r.action, r.n]),
      [["MARKS_SHEET_RETURNED", "1"], ["MARKS_SHEET_SUBMITTED", "2"]],
    );
    await h.pg.close();
  });

  it("isolation: faculty B cannot touch faculty A's course; students and signed-out callers are refused", async () => {
    const a = await h.registerFaculty("Faculty A");
    const b = await h.registerFaculty("Faculty B");
    await h.approveFaculty(a.profileId);
    await h.approveFaculty(b.profileId);
    const courseId = await h.assign(a.profileId);
    assert.equal((await h.call("GET", `/faculty/sections/${courseId}`, b.userId)).status, 403);
    assert.equal((await h.call("GET", `/faculty/sections/${courseId}`, a.userId)).status, 200);
    assert.equal((await h.call("GET", "/faculty/courses", b.userId)).status, 200);
    assert.equal(((await h.call("GET", "/faculty/courses", b.userId)).json as unknown[]).length, 0);
    assert.equal(((await h.call("GET", "/faculty/courses", a.userId)).json as unknown[]).length, 1);
    // Faculty B's own routine is empty: no cross-faculty leakage.
    // (Re-expressed 2026-12-10 via the routine JSON — the routine CSV
    // was removed with the faculty routine download, v1.1.2.)
    const routineB = await h.call("GET", "/faculty/routine", b.userId);
    assert.equal(routineB.status, 200);
    assert.deepEqual(
      (routineB.json as { linkedOfferingIds: string[] }).linkedOfferingIds,
      [],
      "B must have no linked offerings",
    );
    assert.deepEqual(
      (routineB.json as { entries: unknown[] }).entries,
      [],
      "B's routine must list none of A's classes",
    );
    // A student cannot reach faculty routes or admin routes.
    assert.equal((await h.call("GET", "/faculty/dashboard", "stu-1")).status, 403);
    assert.equal((await h.call("GET", "/admin/marks-sheets", "stu-1")).status, 403);
    assert.equal((await h.call("GET", "/admin/faculty", "stu-1")).status, 403);
    // Signed-out cannot reach them either (401).
    assert.equal((await h.call("GET", "/faculty/dashboard", null)).status, 401);
    assert.equal((await h.call("GET", "/admin/marks-sheets", null)).status, 401);
    await h.pg.close();
  });
});

// ── SB-03: routine version history ─────────────────────────────────────────

function fakeRoutineStorage(pdf: Buffer): RoutineStorage {
  return {
    put: async () => undefined,
    get: async () => ({ body: new Uint8Array(pdf), contentType: "application/pdf" }),
  };
}

describe("SB-03 routine version history (real publish flow)", () => {
  let t: TestPglite;
  let db: DbPort;
  let tx: ReturnType<typeof txRunnerFor>;

  beforeEach(async () => {
    t = await createTestPglite();
    db = { query: async (text, params = []) => t.sql.query(text, params) };
    tx = txRunnerFor(t.pg);
    await t.pg.exec(`
      insert into "user"(id, name, email, "emailVerified") values
        ('admin-1','Admin','admin@e2e-test.example', true),
        ('stu-a','Student A','a@e2e-test.example', true),
        ('stu-b','Student B','b@e2e-test.example', true);
      insert into admin_roles(user_id, role, university) values ('admin-1','platform_admin', null);
      insert into student_profiles(user_id, full_name, phone, personal_email, university, department, batch, student_id, status)
        values ('stu-a','Student A','01000000001','a@e2e-test.example','Metropolitan University','CSE','60','232-115-001','active'),
               ('stu-b','Student B','01000000002','b@e2e-test.example','Metropolitan University','CSE','60','232-115-002','active');
      insert into departments(id, name, code) values ('d1','CSE','CSE');
      insert into programs(id, department_id, name, code) values ('p1','d1','BSc CSE','BSC-CSE');
      insert into batches(id, program_id, batch_no, name) values ('b60','p1',60,'60th');
      insert into sections(id, batch_id, name) values ('s60a','b60','A');
      insert into academic_sessions(id, name, term, year, status) values ('as1','Autumn 2026','Autumn',2026,'active');
      insert into courses(id, code, title, short_form, credit) values ('c-ai','CSE-401','Artificial Intelligence','AI',3);
      insert into course_offerings(id, course_id, academic_session_id, batch_id, section_id)
        values ('o-ai-a','c-ai','as1','b60','s60a');
      insert into enrollments(id, student_user_id, course_offering_id, batch_id, section_id, status)
        values ('e-a','stu-a','o-ai-a','b60','s60a','enrolled');
    `);
  });

  it("publish v1 -> publish v2: v1 stops being current, the student sees v2 only, both publishes are audited", async () => {
    const pdf = Buffer.from("%PDF-1.4 fake");
    const v1 = await createRoutineUploadImpl(
      "admin-1",
      { filename: "r1.pdf", base64: pdf.toString("base64") },
      { db, storage: fakeRoutineStorage(pdf) },
    );
    // The upload's session is set by extraction; this test bypasses it, so it links as1 directly.
    await t.pg.exec(`update routine_uploads set academic_session_id = 'as1' where id = '${v1.uploadId}'`);
    await t.pg.exec(`
      insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, course_short_form_raw, faculty_short_form_raw, match_status)
        values ('re-1','${v1.uploadId}','o-ai-a',0,'09:00','10:30','503','b60','s60a','AI','BAH','matched');
    `);
    const published1 = await publishRoutineImpl("admin-1", v1.uploadId, { db, tx });
    assert.equal(published1.versionNo, 1);
    let mine = await getMyRoutineImpl("stu-a", { db });
    assert.equal(mine.versionNo, 1);
    assert.equal(mine.entries.length, 1);
    assert.equal(mine.entries[0].room, "503");
    // Second publication supersedes the first — history is kept, not overwritten.
    const v2 = await createRoutineUploadImpl(
      "admin-1",
      { filename: "r2.pdf", base64: pdf.toString("base64") },
      { db, storage: fakeRoutineStorage(pdf) },
    );
    // The upload's session is set by extraction; this test bypasses it, so it links as1 directly.
    await t.pg.exec(`update routine_uploads set academic_session_id = 'as1' where id = '${v2.uploadId}'`);
    await t.pg.exec(`
      insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, course_short_form_raw, faculty_short_form_raw, match_status)
        values ('re-2','${v2.uploadId}','o-ai-a',0,'09:00','10:30','504','b60','s60a','AI','BAH','matched');
    `);
    const published2 = await publishRoutineImpl("admin-1", v2.uploadId, { db, tx });
    assert.equal(published2.versionNo, 2);
    const versions = await t.sql.query<{ version_no: number; is_current: boolean }>(
      `select version_no, is_current from routine_versions order by version_no`,
    );
    assert.deepEqual(
      versions.map((v) => [v.version_no, v.is_current]),
      [[1, false], [2, true]],
    );
    mine = await getMyRoutineImpl("stu-a", { db });
    assert.equal(mine.versionNo, 2);
    assert.equal(mine.entries.length, 1);
    assert.equal(mine.entries[0].room, "504", "the student sees v2, never the superseded v1");
    // The student with no enrollment still sees nothing.
    const other = await getMyRoutineImpl("stu-b", { db });
    assert.equal(other.entries.length, 0);
    // Both publications wrote audit rows (the Admin activity log's source).
    const audit = await t.sql.query<{ n: string }>(
      `select count(*)::text as n from audit_logs where action = 'routine.published'`,
    );
    assert.equal(audit[0]?.n, "2");
    await t.pg.close();
  });
});

// ── SB-04: results cumulative history ──────────────────────────────────────

function fakeResultStorage(pdf: Buffer): ResultStorage {
  return {
    put: async () => undefined,
    get: async () => ({ body: new Uint8Array(pdf), contentType: "application/pdf" }),
  };
}

async function setResultPolicies(db: DbPort) {
  await setPolicyImpl(
    "admin-1",
    {
      key: "grading_scale",
      value: {
        scale: [
          { grade: "A+", point: 4 },
          { grade: "A", point: 3.75 },
          { grade: "A-", point: 3.5 },
          { grade: "B+", point: 3.25 },
          { grade: "B", point: 3 },
          { grade: "F", point: 0 },
        ],
        passing_grades: ["A+", "A", "A-", "B+", "B"],
        retake: "latest",
        max_point: 4,
      },
    },
    { db },
  );
  await setPolicyImpl("admin-1", { key: "pass_mark", value: { minimum_grade: "D" } }, { db });
  await setPolicyImpl("admin-1", { key: "retake_policy", value: { mode: "latest" } }, { db });
}

describe("SB-04 results cumulative history (real publish + CGPA flow)", () => {
  let t: TestPglite;
  let db: DbPort;
  let tx: ReturnType<typeof txRunnerFor>;

  beforeEach(async () => {
    t = await createTestPglite();
    db = { query: async (text, params = []) => t.sql.query(text, params) };
    tx = txRunnerFor(t.pg);
    await t.pg.exec(`
      insert into "user"(id, name, email, "emailVerified") values
        ('admin-1','Admin','admin@e2e-test.example', true),
        ('stu-a','Student A','a@e2e-test.example', true),
        ('stu-b','Student B','b@e2e-test.example', true);
      insert into admin_roles(user_id, role, university) values ('admin-1','platform_admin', null);
      insert into student_profiles(user_id, full_name, phone, personal_email, university, department, batch, student_id, status)
        values ('stu-a','Student A','01000000001','a@e2e-test.example','Metropolitan University','CSE','60','232-115-001','active'),
               ('stu-b','Student B','01000000002','b@e2e-test.example','Metropolitan University','CSE','60','232-115-002','active');
      insert into departments(id, name, code) values ('d1','CSE','CSE');
      insert into programs(id, department_id, name, code) values ('p1','d1','BSc CSE','BSC-CSE');
      insert into batches(id, program_id, batch_no, name) values ('b60','p1',60,'60th');
      insert into academic_sessions(id, name, term, year, status) values ('as1','Spring 2026','Spring',2026,'active');
      insert into semesters(id, academic_session_id, name, year_no, term_no)
        values ('sem1','as1','3rd year 1st term',3,1), ('sem2','as1','3rd year 2nd term',3,2);
      insert into courses(id, code, title, short_form, credit) values
        ('c-134','CSE-134','Data Structure Lab','DSP',1.5),
        ('c-238','CSE-238','Microprocessor and Interfacing Lab','MPL',1.5),
        ('c-301','CSE-301','Operating Systems','OS',3);
    `);
  });

  it("publish sem1 -> publish sem2: sem1 records (incl. the F) survive, CGPA finalises per semester and overall, only the owner sees them", async () => {
    const pdf = Buffer.from("%PDF-1.4 fake");
    // Semester 1: A- (1.5 cr) + F (1.5 cr). CGPA is blocked until the
    // grading scale + pass mark + retake policy are configured.
    const up1 = await createResultUploadImpl(
      "admin-1",
      { filename: "r1.pdf", base64: pdf.toString("base64") },
      { db, storage: fakeResultStorage(pdf) },
    );
    // The upload's session + semester are set by extraction; this test bypasses it, so it links as1/sem1 directly.
    await t.pg.exec(`update result_uploads set academic_session_id = 'as1', semester_id = 'sem1' where id = '${up1.uploadId}'`);
    await t.pg.exec(`
      insert into result_records(id, result_upload_id, student_user_id, student_id_raw, course_id, course_code_raw, course_title_raw, credit, letter_grade, grade_point, status, semester_id, academic_session_id, attempt_no, ocr_confidence, match_status)
        values ('rr-1','${up1.uploadId}','stu-a','232-115-001','c-134','CSE-134','Data Structure Lab',1.5,'A-','3.5','regular','sem1','as1',1,92,'matched'),
               ('rr-2','${up1.uploadId}','stu-a','232-115-001','c-238','CSE-238','Microprocessor and Interfacing Lab',1.5,'F','0','regular','sem1','as1',1,95,'matched');
    `);
    assert.deepEqual(await publishResultsImpl("admin-1", up1.uploadId, { db, tx }), { published: 2 });
    await assert.rejects(
      finalizeCgpaImpl("admin-1", { academicSessionId: "as1", semesterId: "sem1" }, { db }),
      /CGPA_BLOCKED.*grading_scale/,
    );
    await setResultPolicies(db);
    const done1 = await finalizeCgpaImpl("admin-1", { academicSessionId: "as1", semesterId: "sem1" }, { db });
    assert.equal(done1.finalized, 1);
    const cgpa1 = await t.sql.query<{ gpa: string; credits_completed: string; credits_attempted: string }>(
      `select gpa, credits_completed, credits_attempted from cgpa_records where student_user_id = 'stu-a' and semester_id = 'sem1'`,
    );
    assert.equal(Number(cgpa1[0]?.gpa), 1.75);
    assert.equal(Number(cgpa1[0]?.credits_completed), 1.5, "the F course earns no completed credit");
    assert.equal(Number(cgpa1[0]?.credits_attempted), 3, "the F course still counts as attempted credit");
    // Semester 2: B (3 cr). Publishing it must not touch semester 1.
    const up2 = await createResultUploadImpl(
      "admin-1",
      { filename: "r2.pdf", base64: pdf.toString("base64") },
      { db, storage: fakeResultStorage(pdf) },
    );
    // The upload's session + semester are set by extraction; this test bypasses it, so it links as1/sem2 directly.
    await t.pg.exec(`update result_uploads set academic_session_id = 'as1', semester_id = 'sem2' where id = '${up2.uploadId}'`);
    await t.pg.exec(`
      insert into result_records(id, result_upload_id, student_user_id, student_id_raw, course_id, course_code_raw, course_title_raw, credit, letter_grade, grade_point, status, semester_id, academic_session_id, attempt_no, ocr_confidence, match_status)
        values ('rr-4','${up2.uploadId}','stu-a','232-115-001','c-301','CSE-301','Operating Systems',3,'B','3','regular','sem2','as1',1,93,'matched');
    `);
    assert.deepEqual(await publishResultsImpl("admin-1", up2.uploadId, { db, tx }), { published: 1 });
    await finalizeCgpaImpl("admin-1", { academicSessionId: "as1", semesterId: "sem2" }, { db });
    const sem1After = await t.sql.query<{ letter_grade: string; attempt_no: number }>(
      `select letter_grade, attempt_no from result_records where student_user_id = 'stu-a' and semester_id = 'sem1' order by course_code_raw`,
    );
    assert.deepEqual(
      sem1After.map((r) => [r.letter_grade, r.attempt_no]),
      [["A-", 1], ["F", 1]],
      "semester-1 history is preserved exactly, including the failed grade",
    );
    // Student view: both semesters, own records only, with the exact
    // seven columns the transcript CSV download serialises.
    const mine = await getMyResultsImpl("stu-a", { db });
    assert.equal(mine.semesters.length, 2);
    const s1 = mine.semesters.find((s) => s.semesterId === "sem1");
    const s2 = mine.semesters.find((s) => s.semesterId === "sem2");
    assert.equal(s1?.records.length, 2);
    assert.equal(s1?.gpa, 1.75);
    assert.equal(s2?.records.length, 1);
    assert.equal(s2?.gpa, 3);
    for (const sem of mine.semesters) {
      for (const row of sem.records) {
        assert.ok(row.studentId.length > 0);
        assert.ok(row.courseCode && row.courseTitle);
        assert.ok(typeof row.credit === "number");
        assert.ok(row.letterGrade !== null);
        assert.ok(typeof row.gradePoint === "number");
        assert.ok(row.status.length > 0);
      }
    }
    // Overall CGPA: (3.5 x 1.5 + 0 x 1.5 + 3 x 3) / 6 = 2.375 -> 2.38.
    assert.equal(mine.overallCgpa, 2.38);
    assert.equal(mine.totalCreditsCompleted, 4.5);
    assert.equal(mine.cgpaBlockedReason, null);
    // Another student sees none of it.
    const other = await getMyResultsImpl("stu-b", { db });
    assert.equal(other.semesters.length, 0);
    assert.equal(other.overallCgpa, null);
    // Both publications are audited.
    const audit = await t.sql.query<{ n: string }>(
      `select count(*)::text as n from audit_logs where action = 'results.published'`,
    );
    assert.equal(audit[0]?.n, "2");
    await t.pg.close();
  });
});

// ── SB-05: admin Control Center — every tab, real data, real actions ──────

describe("SB-05 admin Control Center (every tab implementation, real backend)", () => {
  let t: TestPglite;
  let db: DbPort;
  let tx: ReturnType<typeof txRunnerFor>;

  beforeEach(async () => {
    t = await createTestPglite();
    db = { query: async (text, params = []) => t.sql.query(text, params) };
    tx = txRunnerFor(t.pg);
    await t.pg.exec(`
      insert into "user"(id, name, email, "emailVerified") values
        ('admin-1','Admin One','admin@e2e-test.example', true),
        ('student-1','Test One','one@e2e-test.example', true),
        ('student-2','Test Two','two@e2e-test.example', true),
        ('fac-1','Faculty One','fac@e2e-test.example', true);
      insert into admin_roles(user_id, role, university) values ('admin-1','platform_admin', null);
      insert into student_profiles(user_id, full_name, phone, personal_email, university, department, batch, student_id, status)
        values ('student-1','Test One','01000000001','one@e2e-test.example','Metropolitan University','CSE','60','232-115-001','active'),
               ('student-2','Test Two','01000000002','two@e2e-test.example','Metropolitan University','CSE','60','232-115-002','pending_review');
      insert into verification_requests(id, user_id, status) values ('vr-1','student-2','pending_review');
      insert into departments(id, name, code) values ('d1','Computer Science & Engineering','CSE');
      insert into programs(id, department_id, name, code) values ('p1','d1','BSc CSE','BSC-CSE');
      insert into batches(id, program_id, batch_no, name) values ('b60','p1',60,'60th');
      insert into sections(id, batch_id, name) values ('s60a','b60','A');
      insert into academic_sessions(id, name, term, year, status) values ('as1','Autumn 2026','Autumn',2026,'active');
      insert into semesters(id, academic_session_id, name, year_no, term_no) values ('sem1','as1','3rd year 1st term',3,1);
      insert into courses(id, code, title, short_form, credit) values
        ('c-134','CSE-134','Data Structure Lab','DSP',1.5),
        ('c-238','CSE-238','Microprocessor and Interfacing Lab','MPL',1.5);
      insert into course_offerings(id, course_id, academic_session_id, batch_id, section_id)
        values ('o-134','c-134','as1','b60','s60a');
      insert into enrollments(id, student_user_id, course_offering_id, batch_id, section_id, status)
        values ('e-1','student-1','o-134','b60','s60a','enrolled');
      insert into faculty_profiles(id, user_id, short_form, approval_status) values ('fp1','fac-1','SAS','PENDING');
      insert into audit_logs(actor_user_id, action, target_user_id, target_type, target_id, created_at)
        values ('admin-1','APPLICATION_APPROVED','student-2','verification_request','vr-1', now());
    `);
  });

  it("overview, students, academic, policies, approvals and activity all read real rows; actions write real rows; publish audit reaches the activity log", async () => {
    // Overview tab: real counts, never invented figures.
    const before = await getOverviewImpl("admin-1", { db });
    assert.equal(before.counts.studentsTotal, 2);
    assert.equal(before.counts.studentsActive, 1);
    assert.equal(before.counts.studentsPending, 1);
    assert.equal(before.counts.facultyPending, 1);
    assert.equal(before.counts.pendingApprovals, 2);
    assert.equal(before.policiesMissing.length, 3);
    assert.ok(before.warnings.some((w) => w.includes("No routine is currently published")));
    // Students tab: search / filter / detail hit the real backend.
    assert.equal((await listStudentsImpl("admin-1", {}, { db })).total, 2);
    assert.equal((await listStudentsImpl("admin-1", { q: "232-115-002" }, { db })).total, 1);
    const detail = await getStudentDetailImpl("admin-1", "student-2", { db });
    assert.equal(detail.requests.length, 1);
    assert.equal(detail.publishedResultCount, 0);
    // Academic tab: create, list, delete; session delete refused.
    const created = await saveAcademicImpl("admin-1", { kind: "department", fields: { name: "EEE", code: "EEE" } }, { db });
    assert.equal((await listAcademicImpl("admin-1", { kind: "department" }, { db })).total, 2);
    await assert.rejects(deleteAcademicImpl("admin-1", { kind: "session", id: "as1" }, { db }), /DELETE_REFUSED/);
    assert.deepEqual(await deleteAcademicImpl("admin-1", { kind: "department", id: created.id }, { db }), { id: created.id });
    assert.equal((await listAcademicImpl("admin-1", { kind: "department" }, { db })).total, 1);
    // Policies tab: malformed scale refused; complete set accepted.
    await assert.rejects(
      setPolicyImpl("admin-1", { key: "grading_scale", value: { scale: [] } }, { db }),
      /INVALID_POLICY/,
    );
    await setResultPolicies(db);
    const policies = await getPoliciesImpl("admin-1", { db });
    assert.equal(policies.missing.length, 0);
    assert.equal(policies.policies.length, 3);
    // Approvals tab: aggregates the real pending workflows only.
    const approvals = await listApprovalsImpl("admin-1", { db });
    assert.ok(approvals.items.some((i) => i.kind === "registration" && i.status === "pending_review"));
    assert.ok(approvals.items.some((i) => i.kind === "faculty_approval"));
    // Student status action: suspend writes a real row, reactivate restores it.
    assert.equal((await setStudentStatusImpl("admin-1", { userId: "student-1", action: "suspend", reason: "E2E probe" }, { db })).status, "suspended");
    assert.equal((await getStudentDetailImpl("admin-1", "student-1", { db })).status, "suspended");
    assert.equal((await setStudentStatusImpl("admin-1", { userId: "student-1", action: "reactivate", reason: "appeal upheld" }, { db })).status, "active");
    // Real publish flows write audit rows the activity tab surfaces.
    const pdf = Buffer.from("%PDF-1.4 fake");
    const ru = await createRoutineUploadImpl(
      "admin-1",
      { filename: "r.pdf", base64: pdf.toString("base64") },
      { db, storage: fakeRoutineStorage(pdf) },
    );
    // The upload's session is set by extraction; this test bypasses it, so it links as1 directly.
    await t.pg.exec(`update routine_uploads set academic_session_id = 'as1' where id = '${ru.uploadId}'`);
    await t.pg.exec(`
      insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, course_short_form_raw, faculty_short_form_raw, match_status)
        values ('re-1','${ru.uploadId}','o-134',0,'09:00','10:30','503','b60','s60a','DSP','SAS','matched');
    `);
    assert.equal((await publishRoutineImpl("admin-1", ru.uploadId, { db, tx })).versionNo, 1);
    const res = await createResultUploadImpl(
      "admin-1",
      { filename: "r.pdf", base64: pdf.toString("base64") },
      { db, storage: fakeResultStorage(pdf) },
    );
    // The upload's session + semester are set by extraction; this test bypasses it, so it links as1/sem1 directly.
    await t.pg.exec(`update result_uploads set academic_session_id = 'as1', semester_id = 'sem1' where id = '${res.uploadId}'`);
    await t.pg.exec(`
      insert into result_records(id, result_upload_id, student_user_id, student_id_raw, course_id, course_code_raw, course_title_raw, credit, letter_grade, grade_point, status, semester_id, academic_session_id, attempt_no, match_status)
        values ('rr-1','${res.uploadId}','student-1','232-115-001','c-134','CSE-134','Data Structure Lab',1.5,'A-','3.5','regular','sem1','as1',1,'matched');
    `);
    assert.deepEqual(await publishResultsImpl("admin-1", res.uploadId, { db, tx }), { published: 1 });
    const activity = await listActivityImpl("admin-1", {}, { db });
    const actions = activity.items.map((i) => i.action);
    assert.ok(actions.includes("routine.published"), `activity must include routine.published, got ${actions.join(",")}`);
    assert.ok(actions.includes("results.published"), `activity must include results.published, got ${actions.join(",")}`);
    assert.ok(actions.includes("student.suspended"));
    // Overview reflects the publish: the no-routine warning is gone.
    const after = await getOverviewImpl("admin-1", { db });
    assert.ok(!after.warnings.some((w) => w.includes("No routine is currently published")));
    // A non-admin is refused everywhere.
    await assert.rejects(getOverviewImpl("student-1", { db }), /Forbidden/);
    await t.pg.close();
  });
});
