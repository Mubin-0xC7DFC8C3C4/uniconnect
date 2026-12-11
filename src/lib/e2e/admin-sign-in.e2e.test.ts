/**
 * Admin sign-in separation — REAL behaviour tests (G4 fix, 2026-12-02).
 *
 * Drives a REAL Better Auth instance — the same config shape as
 * `src/lib/auth/server.ts` (disableSignUp, requireEmailVerification,
 * 7-day sessions, cookieCache disabled, bearer plugin) PLUS the real
 * `databaseHooks` session block and the real `adminSignInPlugin` —
 * over a REAL, isolated, in-memory PGLite database with the REAL
 * migration files (`migrations/0001_auth.sql`, `0002_registration.sql`,
 * `0035_admin_totp.sql`) applied. No fake DbPort, no remote/production
 * database, no secret.
 *
 * WHAT IS REAL HERE:
 * - The hook: `databaseHooks.session.create.before` refusing an admin
 *   on the shared endpoint, after password verification, with no
 *   session row, no Set-Cookie and no token in the body.
 * - The admin endpoint: credential verification, then the admin-role
 *   check, then session creation + Set-Cookie, via both `auth.api`
 *   and the real HTTP `auth.handler`.
 * - The TOTP second step (Q-006): an enrolled admin signs in only
 *   with a valid code or recovery code — missing code returns
 *   `TOTP_REQUIRED`, a wrong code returns the generic
 *   invalid-credentials error, and no session is created before the
 *   second factor passes. An unenrolled admin signs in password-only.
 * - The audit rows (`ADMIN_SIGN_IN_BLOCKED` / `ADMIN_SIGN_IN_DENIED`)
 *   in the real `audit_logs` table.
 * - Wrong-password behaviour on both endpoints (generic error, no
 *   admin-status leak, no audit row).
 *
 * WHAT THIS FILE DELIBERATELY DOES NOT PROVE:
 * - The auth MOUNT (`src/routes/api/auth/$.ts`) 401 -> 403 translation:
 *   the route file cannot be imported under plain `node --test`
 *   (top-level `@tanstack/react-router` import). The translation
 *   function itself is unit-tested in
 *   `src/lib/auth/admin-sign-in.server.test.ts`, the mount wiring is
 *   pinned by source in `src/lib/auth/auth-mount.test.ts`, and the
 *   input it translates (the 401 `FAILED_TO_CREATE_SESSION` from
 *   `auth.handler`, with no session) is proven here over HTTP. The
 *   full mount is proven over HTTP by the script harness instead.
 * - The React pages (`/login`, `/admin/login`): proven over HTTP by
 *   the script harness.
 *
 * SYNTHETIC DATA ONLY: every identity, email and password is invented
 * for this test (`@e2e-test.example`). No real student image,
 * credential or personal data is used or read.
 */
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { betterAuth } from "better-auth";
import { bearer } from "better-auth/plugins";
import type { PGlite } from "@electric-sql/pglite";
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
import {
  ADMIN_SIGN_IN_BLOCKED_ACTION,
  ADMIN_SIGN_IN_DENIED_ACTION,
  adminSignInPlugin,
  createAdminSessionBlockHook,
} from "../auth/admin-sign-in.server.ts";
import { beginTotpEnrollment, confirmTotpEnrollment } from "../auth/totp.server.ts";
import { TotpAesGcmCipher } from "../auth/totp-crypto.ts";
import { base32Decode, totpCode } from "../auth/totp.ts";

// TOTP test key (synthetic, test-only — never a production key).
// The admin sign-in plugin resolves its cipher from this env var
// at call time, so it must be set before any TOTP sign-in runs.
process.env.TOTP_ENCRYPTION_KEY =
  process.env.TOTP_ENCRYPTION_KEY ?? Buffer.from("e2e-totp-test-key-0123456789abcd").toString("base64");
const TEST_TOTP_CIPHER = new TotpAesGcmCipher(process.env.TOTP_ENCRYPTION_KEY);

const pg = await getPglite();

// DIALECT NOTE: test-local transcription of the app's own
// `src/lib/auth/pglite-dialect.ts` — same lazy client, same
// single-connection queueing, same query path — transcribed only
// because the app file uses TypeScript parameter properties
// (`constructor(private readonly …)`), which `node
// --experimental-strip-types` cannot parse
// (`ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX`). The transcription differs
// from the app file ONLY in that the constructors assign their fields
// explicitly. (Same note as in
// `src/lib/e2e/registration-auth.e2e.test.ts`.)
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

/** Plain query helper against the isolated PGLite (DB oracle). */
async function dbq(
  text: string,
  params: unknown[] = [],
): Promise<Record<string, unknown>[]> {
  return (await pg.query(text, params)).rows as Record<string, unknown>[];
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
  databaseHooks: createAdminSessionBlockHook(),
  plugins: [bearer(), adminSignInPlugin()],
});

type Account = {
  userId: string;
  email: string;
  password: string;
};

const ADMIN: Account = {
  userId: randomUUID(),
  email: "admin-g4@e2e-test.example",
  password: "AdminPass123!",
};
const UNVERIFIED_ADMIN: Account = {
  userId: randomUUID(),
  email: "admin-unverified-g4@e2e-test.example",
  password: "AdminPass123!",
};
const STUDENT: Account = {
  userId: randomUUID(),
  email: "student-g4@e2e-test.example",
  password: "StudentPass123!",
};
const FACULTY: Account = {
  userId: randomUUID(),
  email: "faculty-g4@e2e-test.example",
  password: "FacultyPass123!",
};

/** Create a credential user directly in the auth tables (real scrypt hash). */
async function createCredentialUser(
  account: Account,
  opts: { emailVerified: boolean; admin?: boolean; studentProfile?: boolean },
): Promise<void> {
  const ctx = await testAuth.$context;
  const hash = await ctx.password.hash(account.password);
  await dbq(
    `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
     values ($1, $2, $3, $4, now(), now())`,
    [account.userId, account.email.split("@")[0], account.email, opts.emailVerified],
  );
  await dbq(
    `insert into "account" (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
     values ($1, $2, 'credential', $3, $4, now(), now())`,
    [randomUUID(), account.userId, account.userId, hash],
  );
  if (opts.admin) {
    await dbq(
      `insert into admin_roles (user_id, role) values ($1, 'platform_admin')`,
      [account.userId],
    );
  }
  if (opts.studentProfile) {
    await dbq(
      `insert into student_profiles (user_id, full_name, phone, personal_email, student_id, status)
       values ($1, $2, $3, $4, $5, 'active')`,
      [
        account.userId,
        "G4 Test Student",
        "+8801711000099",
        account.email,
        "E2E-G4-001",
      ],
    );
  }
}

async function sessionCount(userId: string): Promise<number> {
  const rows = await dbq(
    `select count(*)::int as n from "session" where "userId" = $1`,
    [userId],
  );
  return Number(rows[0]?.n ?? 0);
}

async function auditCount(action: string, userId: string): Promise<number> {
  const rows = await dbq(
    `select count(*)::int as n from audit_logs where action = $1 and actor_user_id = $2`,
    [action, userId],
  );
  return Number(rows[0]?.n ?? 0);
}

function errorCode(err: unknown): string | null {
  const e = err as { code?: unknown; body?: { code?: unknown }; message?: unknown };
  if (typeof e?.code === "string") return e.code;
  if (typeof e?.body?.code === "string") return e.body.code;
  return null;
}

/** Attempt a shared-endpoint sign-in via `auth.api` (the direct-API path). */
async function attemptSharedSignIn(
  account: Account,
  password = account.password,
): Promise<{ ok: boolean; token: string | null; code: string | null }> {
  try {
    const res = (await testAuth.api.signInEmail({
      body: { email: account.email, password },
    })) as unknown as { token?: string; session?: { token?: string } };
    return { ok: true, token: res.session?.token ?? res.token ?? null, code: null };
  } catch (err) {
    return { ok: false, token: null, code: errorCode(err) };
  }
}

/** Attempt an admin-endpoint sign-in via `auth.api`. */
async function attemptAdminSignIn(
  account: Account,
  password = account.password,
  secondFactor: { totpCode?: string; recoveryCode?: string } = {},
): Promise<{ ok: boolean; token: string | null; code: string | null }> {
  const api = testAuth.api as unknown as {
    adminSignIn: (input: {
      body: { email: string; password: string; totpCode?: string; recoveryCode?: string };
    }) => Promise<{ token?: string; session?: { token?: string } }>;
  };
  try {
    const res = await api.adminSignIn({
      body: { email: account.email, password, ...secondFactor },
    });
    return { ok: true, token: res.session?.token ?? res.token ?? null, code: null };
  } catch (err) {
    return { ok: false, token: null, code: errorCode(err) };
  }
}

/** POST to the real HTTP handler; returns status, parsed body and Set-Cookie values. */
async function postViaHandler(
  path: string,
  account: Account,
  password = account.password,
  extraHeaders: Record<string, string> = {},
): Promise<{
  status: number;
  body: Record<string, unknown>;
  setCookies: string[];
}> {
  const res = await testAuth.handler(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...extraHeaders },
      body: JSON.stringify({ email: account.email, password }),
    }),
  );
  let body: Record<string, unknown> = {};
  try {
    body = (await res.clone().json()) as Record<string, unknown>;
  } catch {
    body = {};
  }
  return {
    status: res.status,
    body,
    setCookies: res.headers.getSetCookie(),
  };
}

/** Resolve a bearer token through the real API (null = no usable session). */
async function getSessionUserId(token: string): Promise<string | null> {
  const res = (await testAuth.api.getSession({
    headers: new Headers({ authorization: `Bearer ${token}` }),
  })) as unknown as { user?: { id?: string }; session?: unknown } | null;
  if (!res || !res.user?.id || !res.session) return null;
  return res.user.id;
}

describe("admin sign-in separation (real Better Auth + real PGLite)", () => {
  before(async () => {
    const root = fileURLToPath(new URL("../../..", import.meta.url));
    // 0035 is required too: the admin sign-in plugin reads
    // `admin_totp_secrets` on every admin sign-in (an enrolled admin
    // must pass the second factor; an unenrolled one is unaffected).
    for (const name of ["0001_auth.sql", "0002_registration.sql", "0035_admin_totp.sql"]) {
      await pg.exec(readFileSync(join(root, "migrations", name), "utf8"));
    }
    await createCredentialUser(ADMIN, { emailVerified: true, admin: true });
    await createCredentialUser(UNVERIFIED_ADMIN, {
      emailVerified: false,
      admin: true,
    });
    await createCredentialUser(STUDENT, {
      emailVerified: true,
      studentProfile: true,
    });
    await createCredentialUser(FACULTY, { emailVerified: true });
  });

  after(async () => {
    await pg.close();
  });

  it("G4-01 admin via the shared endpoint fails with NO session created (auth.api)", async () => {
    const before = await auditCount(ADMIN_SIGN_IN_BLOCKED_ACTION, ADMIN.userId);
    const attempt = await attemptSharedSignIn(ADMIN);
    assert.equal(attempt.ok, false, "admin sign-in must fail");
    assert.equal(attempt.code, "FAILED_TO_CREATE_SESSION");
    assert.equal(attempt.token, null, "no token may be returned");
    assert.equal(
      await sessionCount(ADMIN.userId),
      0,
      "no session row may exist for the admin",
    );
    assert.equal(
      await auditCount(ADMIN_SIGN_IN_BLOCKED_ACTION, ADMIN.userId),
      before + 1,
      "the blocked attempt must be audited once",
    );
  });

  it("G4-02 admin via the shared endpoint fails over HTTP with no cookie and no token", async () => {
    const res = await postViaHandler("/api/auth/sign-in/email", ADMIN);
    assert.equal(res.status, 401);
    assert.equal(res.body.code, "FAILED_TO_CREATE_SESSION");
    assert.equal(res.body.token, undefined, "no token in the body");
    assert.ok(
      !res.setCookies.some((c) => c.includes("session_token")),
      `no session cookie may be set, got: ${res.setCookies.join("; ")}`,
    );
    assert.equal(await sessionCount(ADMIN.userId), 0);
  });

  it("G4-03 admin with a WRONG password gets the generic error — no leak, no audit row", async () => {
    const before = await auditCount(ADMIN_SIGN_IN_BLOCKED_ACTION, ADMIN.userId);
    const attempt = await attemptSharedSignIn(ADMIN, "WrongPassword123!");
    assert.equal(attempt.ok, false);
    assert.equal(attempt.code, "INVALID_EMAIL_OR_PASSWORD");
    assert.equal(attempt.token, null);
    assert.equal(await sessionCount(ADMIN.userId), 0);
    assert.equal(
      await auditCount(ADMIN_SIGN_IN_BLOCKED_ACTION, ADMIN.userId),
      before,
      "a wrong-password probe must not be audited as a blocked admin sign-in",
    );
  });

  it("G4-04 student via the shared endpoint is unaffected (sign-in succeeds, session created)", async () => {
    const attempt = await attemptSharedSignIn(STUDENT);
    assert.equal(attempt.ok, true, `student sign-in must succeed, code=${attempt.code}`);
    assert.ok(attempt.token, "a session token must be returned");
    assert.equal(await sessionCount(STUDENT.userId), 1);
    assert.equal(await getSessionUserId(attempt.token!), STUDENT.userId);
  });

  it("G4-05 faculty (non-admin, no student profile) via the shared endpoint is unaffected", async () => {
    const attempt = await attemptSharedSignIn(FACULTY);
    assert.equal(attempt.ok, true, `faculty sign-in must succeed, code=${attempt.code}`);
    assert.ok(attempt.token, "a session token must be returned");
    assert.equal(await sessionCount(FACULTY.userId), 1);
    assert.equal(await getSessionUserId(attempt.token!), FACULTY.userId);
  });

  it("G4-06 admin via the admin endpoint succeeds (auth.api)", async () => {
    const attempt = await attemptAdminSignIn(ADMIN);
    assert.equal(attempt.ok, true, `admin sign-in must succeed, code=${attempt.code}`);
    assert.ok(attempt.token, "a session token must be returned");
    assert.equal(await sessionCount(ADMIN.userId), 1);
    assert.equal(await getSessionUserId(attempt.token!), ADMIN.userId);
  });

  it("G4-07 admin via the admin endpoint succeeds over HTTP with a session cookie", async () => {
    const res = await postViaHandler("/api/auth/admin/sign-in", ADMIN);
    assert.equal(res.status, 200);
    assert.equal(typeof res.body.token, "string");
    assert.ok(
      res.setCookies.some((c) => c.includes("session_token")),
      `a session cookie must be set, got: ${res.setCookies.join("; ")}`,
    );
    assert.equal(
      await getSessionUserId(String(res.body.token)),
      ADMIN.userId,
    );
  });

  it("G4-08 non-admin via the admin endpoint fails generically with no usable session", async () => {
    const before = await auditCount(ADMIN_SIGN_IN_DENIED_ACTION, STUDENT.userId);
    const attempt = await attemptAdminSignIn(STUDENT);
    assert.equal(attempt.ok, false);
    assert.equal(attempt.code, "INVALID_EMAIL_OR_PASSWORD");
    assert.equal(attempt.token, null);
    // The student already holds ONE session from G4-04; the denied
    // admin-endpoint attempt must not have created another.
    assert.equal(await sessionCount(STUDENT.userId), 1);
    assert.equal(
      await auditCount(ADMIN_SIGN_IN_DENIED_ACTION, STUDENT.userId),
      before + 1,
      "the denied attempt must be audited once",
    );
  });

  it("G4-09 non-admin with a WRONG password on the admin endpoint: generic error, no denial audit", async () => {
    const before = await auditCount(ADMIN_SIGN_IN_DENIED_ACTION, STUDENT.userId);
    const attempt = await attemptAdminSignIn(STUDENT, "WrongPassword123!");
    assert.equal(attempt.ok, false);
    assert.equal(attempt.code, "INVALID_EMAIL_OR_PASSWORD");
    assert.equal(await sessionCount(STUDENT.userId), 1);
    assert.equal(
      await auditCount(ADMIN_SIGN_IN_DENIED_ACTION, STUDENT.userId),
      before,
      "a wrong-password probe must not be audited as a denied admin sign-in",
    );
  });

  it("G4-10 unverified admin via the admin endpoint fails (no session)", async () => {
    const attempt = await attemptAdminSignIn(UNVERIFIED_ADMIN);
    assert.equal(attempt.ok, false);
    assert.equal(attempt.code, "EMAIL_NOT_VERIFIED");
    assert.equal(await sessionCount(UNVERIFIED_ADMIN.userId), 0);
  });

  it("G4-12 overlong password on the admin endpoint is refused before any scrypt work (stock parity)", async () => {
    // L4 (security review): the admin plugin must mirror the stock
    // sign-in route's assertPasswordNotTooLong guard.
    const before = await sessionCount(ADMIN.userId);
    const attempt = await attemptAdminSignIn(ADMIN, "x".repeat(129));
    assert.equal(attempt.ok, false);
    assert.equal(attempt.code, "PASSWORD_TOO_LONG");
    assert.equal(attempt.token, null);
    assert.equal(
      await sessionCount(ADMIN.userId),
      before,
      "the refused attempt must not create a session",
    );
  });

  it("G4-13 cross-site navigation POST to the admin endpoint is blocked (CSRF parity)", async () => {
    // Final verification pass, 2026-12-02: the admin endpoint must carry
    // the same formCsrfMiddleware as the stock sign-in route, so a
    // cross-site navigation login attempt is refused before any
    // credential work, with no session created.
    const before = await sessionCount(ADMIN.userId);
    const res = await postViaHandler("/api/auth/admin/sign-in", ADMIN, ADMIN.password, {
      "sec-fetch-site": "cross-site",
      "sec-fetch-mode": "navigate",
      "sec-fetch-dest": "document",
    });
    assert.equal(res.status, 403);
    assert.equal(res.body.code, "CROSS_SITE_NAVIGATION_LOGIN_BLOCKED");
    assert.deepEqual(res.setCookies, []);
    assert.equal(
      await sessionCount(ADMIN.userId),
      before,
      "the blocked attempt must not create a session",
    );
  });

  it("G4-11 direct-API bypass: repeated admin shared-endpoint attempts never yield a usable session", async () => {
    // The admin already holds sessions minted via the admin endpoint
    // (G4-06 via auth.api, G4-07 over HTTP). Repeated shared-endpoint
    // attempts must add none.
    const before = await sessionCount(ADMIN.userId);
    assert.ok(before >= 1, "precondition: admin holds an admin-endpoint session");
    for (let i = 0; i < 3; i++) {
      const attempt = await attemptSharedSignIn(ADMIN);
      assert.equal(attempt.ok, false);
      assert.equal(attempt.token, null);
    }
    assert.equal(
      await sessionCount(ADMIN.userId),
      before,
      "shared-endpoint attempts must not create any session",
    );
  });

  /**
   * TOTP second step on the real admin endpoint (Q-006).
   *
   * Nested inside this describe ON PURPOSE: the `after` hook above
   * closes the shared PGLite, so a second top-level describe would
   * run against a closed database. A SEPARATE admin account
   * (TOTP_ADMIN) is enrolled here so the G4 tests above — which
   * sign in as the unenrolled ADMIN — are unaffected. Enrollment
   * uses the real `beginTotpEnrollment` / `confirmTotpEnrollment`
   * (real QR, real AES-GCM secret at rest); the current code is
   * computed from the stored secret decrypted with the test key,
   * exactly as an authenticator app would.
   */
  describe("TOTP second step (Q-006)", () => {
    let recoveryCodes: string[] = [];

    before(async () => {
      await createCredentialUser(TOTP_ADMIN, { emailVerified: true, admin: true });
      await beginTotpEnrollment(TOTP_ADMIN.userId);
      // Confirm with the code for the pending secret, read back from
      // the row just written (the raw secret never leaves the server).
      const pending = await dbq(
        `select encrypted_secret from admin_totp_secrets where user_id = $1 and state = 'pending_enrollment' limit 1`,
        [TOTP_ADMIN.userId],
      );
      assert.equal(pending.length, 1);
      const secret = TEST_TOTP_CIPHER.decrypt(String(pending[0].encrypted_secret));
      const code = totpCode(base32Decode(secret)!, Date.now());
      const confirmed = await confirmTotpEnrollment(TOTP_ADMIN.userId, code);
      recoveryCodes = confirmed.recoveryCodes;
      assert.equal(recoveryCodes.length, 10);
    });

    it("an enrolled admin without a code gets TOTP_REQUIRED and no session", async () => {
      const before = await sessionCount(TOTP_ADMIN.userId);
      const attempt = await attemptAdminSignIn(TOTP_ADMIN);
      assert.equal(attempt.ok, false);
      assert.equal(attempt.code, "TOTP_REQUIRED");
      assert.equal(attempt.token, null);
      assert.equal(await sessionCount(TOTP_ADMIN.userId), before);
    });

    it("a wrong code gets the generic error — never distinguishing password from code", async () => {
      const before = await sessionCount(TOTP_ADMIN.userId);
      const attempt = await attemptAdminSignIn(TOTP_ADMIN, TOTP_ADMIN.password, { totpCode: "000000" });
      assert.equal(attempt.ok, false);
      assert.equal(attempt.code, "INVALID_EMAIL_OR_PASSWORD");
      assert.equal(await sessionCount(TOTP_ADMIN.userId), before);
    });

    it("a correct code signs in and creates a session", async () => {
      // The enrollment confirmation consumed a code in the CURRENT
      // 30 s step (replay protection), so sign-in must use the NEXT
      // step's code — wait for the step boundary, exactly as a real
      // user would after enrolling.
      const step = Math.floor(Date.now() / 30_000);
      while (Math.floor(Date.now() / 30_000) === step) {
        await new Promise((r) => setTimeout(r, 250));
      }
      const code = await currentTotpCode(TOTP_ADMIN.userId);
      const attempt = await attemptAdminSignIn(TOTP_ADMIN, TOTP_ADMIN.password, { totpCode: code });
      assert.equal(attempt.ok, true, `code sign-in must succeed, code=${attempt.code}`);
      assert.ok(attempt.token);
      assert.equal(await getSessionUserId(attempt.token!), TOTP_ADMIN.userId);
    });

    it("a recovery code signs in exactly once", async () => {
      const code = recoveryCodes[0];
      const first = await attemptAdminSignIn(TOTP_ADMIN, TOTP_ADMIN.password, { recoveryCode: code });
      assert.equal(first.ok, true, `recovery sign-in must succeed, code=${first.code}`);
      assert.ok(first.token);
      const second = await attemptAdminSignIn(TOTP_ADMIN, TOTP_ADMIN.password, { recoveryCode: code });
      assert.equal(second.ok, false);
      assert.equal(second.code, "INVALID_EMAIL_OR_PASSWORD");
    });
  });
});

const TOTP_ADMIN: Account = {
  userId: randomUUID(),
  email: "admin-totp-g4@e2e-test.example",
  password: "TotpAdminPass123!",
};

async function currentTotpCode(userId: string): Promise<string> {
  const rows = await dbq(
    `select encrypted_secret from admin_totp_secrets where user_id = $1 and state = 'enrolled' limit 1`,
    [userId],
  );
  assert.equal(rows.length, 1, "expected an enrolled TOTP secret");
  const secret = TEST_TOTP_CIPHER.decrypt(String(rows[0].encrypted_secret));
  const bytes = base32Decode(secret);
  assert.ok(bytes, "stored secret must be valid base32");
  return totpCode(bytes!, Date.now());
}
