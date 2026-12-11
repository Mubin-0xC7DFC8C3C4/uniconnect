/**
 * UniConnect host adapters for the Faculty module (Phase 2 Stage A).
 *
 * Implements the module's adapter interfaces (src/lib/faculty/adapters/
 * interfaces.ts) against UniConnect: PostgreSQL via `getSql()`/PGLite
 * (Db), Better Auth sessions (Auth), the host `"user"`/`"account"` tables
 * with host scrypt hashing (Identity), `enrollments` + `student_profiles`
 * (Directory), Brevo via `getEmail()` (Email), `audit_logs` (AuditSink),
 * and the module's AES-GCM cipher keyed by `TOKEN_ENCRYPTION_KEY`.
 *
 * Server-only. Never import from client code.
 *
 * Google Classroom is DISABLED unless the owner supplies Google OAuth
 * credentials + TOKEN_ENCRYPTION_KEY (see createFacultyDeps): the OAuth
 * client then throws GOOGLE_NOT_CONNECTED with a clear message instead
 * of silently generating a key or faking a connection. Live Google is
 * UNPROVEN — no credentials have been supplied.
 */
import { randomUUID } from "node:crypto";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import type {
  AuditEvent,
  AuditSink,
  AuthAdapter,
  Db,
  DirectoryAdapter,
  EmailAdapter,
  EnrolledStudent,
  IdentityAdapter,
  Principal,
  RawRequest,
  TokenCipher,
} from "./adapters/interfaces.ts";
import { AesGcmTokenCipher, InMemoryRateLimiter, systemClock } from "./adapters/defaults.ts";
import { createFacultyApi } from "./api/router.ts";
import type { Deps, ModuleConfig } from "./services/context.ts";
import { GoogleOAuthClient } from "./google/oauth.ts";
import { HttpClassroomClient } from "./google/classroomClient.ts";
import { AppError } from "./domain/errors.ts";
import { loadFacultyActivationSecret } from "./activation-tokens.ts";
import { getEmail } from "../email.server.ts";
import { getSql } from "../db.ts";

// ── SQL value normalization ──────────────────────────────────────────────
// The module was written against SQLite TEXT columns: timestamps are ISO
// strings and JSON columns are JSON strings, and it calls JSON.parse on
// them. PostgreSQL returns timestamptz as Date and JSONB as parsed
// objects, so the PgDb normalizes rows back to the shapes the module
// expects: Date -> ISO string, object/array -> JSON string. DECIMAL stays
// a string (the module's fromDb handles strings).

function normalizeValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (value !== null && typeof value === "object") return JSON.stringify(value);
  return value;
}

function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[k] = normalizeValue(v);
  return out;
}

/** `?` placeholders -> `$1..$n` (PostgreSQL). */
export function toPostgresParams(sql: string): string {
  let i = 0;
  return sql.replace(/\?/g, () => `$${(i += 1)}`);
}

// ── Query backends ───────────────────────────────────────────────────────

export interface QueryClient {
  query<T = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: T[]; rowCount: number | null }>;
}

export interface QueryBackend {
  client: QueryClient;
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
}

function pgliteClient(pg: {
  query: (text: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
}): QueryClient {
  return {
    async query(text, params = []) {
      const res = await pg.query(text, params);
      return { rows: (res.rows as Record<string, unknown>[]).map(normalizeRow) as never[], rowCount: null };
    },
  };
}

function pgPoolClient(pool: import("pg").Pool): QueryClient {
  return {
    async query(text, params = []) {
      const res = await pool.query(text, params);
      return {
        rows: (res.rows as Record<string, unknown>[]).map(normalizeRow) as never[],
        rowCount: res.rowCount,
      };
    },
  };
}

const backendRef = globalThis as typeof globalThis & {
  __facultyPgPool__?: import("pg").Pool;
  __facultyBackend__?: Promise<QueryBackend>;
};

/**
 * Test seam: build a PgDb over an explicit PGLite instance (tests apply
 * migrations 0001–0017 to it themselves). Production code uses
 * createPgDb() below, which resolves the backend from the environment.
 */
export function createTestPgDb(pg: import("@electric-sql/pglite").PGlite): Db {
  const backend: QueryBackend = {
    client: pgliteClient(pg),
    async transaction(fn) {
      return pg.transaction(async (tx) => {
        const txBackend: QueryBackend = {
          client: pgliteClient(tx as unknown as Parameters<typeof pgliteClient>[0]),
          transaction: (inner) => inner(new PgDb(txBackend, true)),
        };
        return fn(new PgDb(txBackend, true));
      });
    },
  };
  return new PgDb(backend, false);
}

async function defaultBackend(): Promise<QueryBackend> {
  backendRef.__facultyBackend__ ??= (async (): Promise<QueryBackend> => {
    if (process.env.DATABASE_URL?.trim()) {
      // Postgres (Supabase Session Pooler): a small dedicated pool, the
      // same bounds as the registration transaction pool (max 2, 5 s
      // timeouts) so one instance stays inside the free-tier limits.
      const { Pool } = await import("pg");
      const { pgConnectionOptions } = await import("../db.ts");
      backendRef.__facultyPgPool__ ??= new Pool({
        ...pgConnectionOptions(process.env.DATABASE_URL as string),
        max: 2,
        connectionTimeoutMillis: 5_000,
        idleTimeoutMillis: 10_000,
        statement_timeout: 5_000,
      });
      const pool = backendRef.__facultyPgPool__;
      return {
        client: pgPoolClient(pool),
        async transaction(fn) {
          const client = await pool.connect();
          try {
            await client.query("BEGIN");
            const txBackend: QueryBackend = {
              client: {
                async query(text, params = []) {
                  const res = await client.query(text, params);
                  return {
                    rows: (res.rows as Record<string, unknown>[]).map(normalizeRow) as never[],
                    rowCount: res.rowCount,
                  };
                },
              },
              transaction: (inner) => inner(new PgDb(txBackend, true)),
            };
            const out = await fn(new PgDb(txBackend, true));
            await client.query("COMMIT");
            return out;
          } catch (err) {
            await client.query("ROLLBACK").catch(() => undefined);
            throw err;
          } finally {
            client.release();
          }
        },
      };
    }
    // No DATABASE_URL: the local PGLite fallback (same instance the host
    // uses — getPglite() applies migrations/*.sql on first use).
    const { getPglite } = await import("../db.ts");
    const pg = await getPglite();
    return {
      client: pgliteClient(pg),
      async transaction(fn) {
        return pg.transaction(async (tx) => {
          const txBackend: QueryBackend = {
            client: pgliteClient(tx as unknown as Parameters<typeof pgliteClient>[0]),
            transaction: (inner) => inner(new PgDb(txBackend, true)),
          };
          return fn(new PgDb(txBackend, true));
        });
      },
    };
  })().catch((err) => {
    backendRef.__facultyBackend__ = undefined;
    throw err;
  });
  return backendRef.__facultyBackend__;
}

// ── Db ───────────────────────────────────────────────────────────────────

/**
 * The module's Db interface on top of PostgreSQL. Real atomicity:
 * transaction() runs fn on one client inside BEGIN/COMMIT (nested calls
 * join the outer transaction). `run()` reports affected rows: UPDATE /
 * DELETE statements get `RETURNING 1` appended so the count is exact
 * even on drivers that do not surface rowCount.
 */
export class PgDb implements Db {
  private readonly backend: QueryBackend | null;
  private readonly inTx: boolean;
  private backendPromise: Promise<QueryBackend> | null = null;

  constructor(backend?: QueryBackend | null, inTx = false) {
    this.backend = backend ?? null;
    this.inTx = inTx;
  }

  private async resolveBackend(): Promise<QueryBackend> {
    if (this.backend) return this.backend;
    this.backendPromise ??= defaultBackend();
    return this.backendPromise;
  }

  private async queryRows<T>(sql: string, params: unknown[]): Promise<T[]> {
    const backend = await this.resolveBackend();
    const res = await backend.client.query<T>(toPostgresParams(sql), params);
    return res.rows;
  }

  async all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.queryRows<T>(sql, params);
  }

  async get<T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T | undefined> {
    const rows = await this.queryRows<T>(sql, params);
    return rows[0];
  }

  async run(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
    const backend = await this.resolveBackend();
    const trimmed = sql.trim();
    const isMutation = /^(update|delete)\b/i.test(trimmed);
    // UPDATE/DELETE ... RETURNING 1 gives an exact affected-row count.
    const text = isMutation && !/returning\b/i.test(trimmed) ? `${trimmed} RETURNING 1` : trimmed;
    const res = await backend.client.query(toPostgresParams(text), params);
    if (res.rowCount !== null && res.rowCount !== undefined) return { changes: res.rowCount };
    return { changes: isMutation ? res.rows.length : 1 };
  }

  async transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
    if (this.inTx) return fn(this);
    const backend = await this.resolveBackend();
    return backend.transaction(fn);
  }
}

/** The production Db (lazy backend resolution). */
export function createPgDb(): Db {
  return new PgDb(null, false);
}

// ── Auth ─────────────────────────────────────────────────────────────────

/**
 * Resolve the principal from the host's verified Better Auth session —
 * never from body/query/headers. Faculty role = an APPROVED
 * faculty_profiles (0014) or fac_faculty_profiles (0015) row; Admin =
 * a `platform_admin` row in `admin_roles` — exactly one Platform Admin
 * (Master Specification v1.1.2; the `university_moderator` role was
 * removed by migration 0034, and the query below predicates on the role
 * value so no other row can ever yield ADMIN). Anything else is a plain
 * student.
 */
/**
 * Resolve a host user id to ADMIN / FACULTY / STUDENT from the DB role
 * rows (exported for tests — the Better Auth session part of
 * `authenticate` is not loadable under plain `node --test`).
 *
 * NOTE (Stage B fix): the faculty lookup is a `UNION ALL` of two
 * `LIMIT 1` selects, which MUST be parenthesised —
 * `SELECT ... LIMIT 1 UNION ALL SELECT ...` is a Postgres syntax
 * error (the Stage A form threw on every authenticated faculty
 * request). The parenthesised form is proven by
 * `./route-gate.test.ts` (same pattern) and by the test below.
 */
export async function resolveHostPrincipalRole(
  sql: import("../db.ts").Sql,
  userId: string,
): Promise<"ADMIN" | "FACULTY" | "STUDENT"> {
  const admin = await sql.query<{ user_id: string }>(
    `select user_id from admin_roles where user_id = $1 and role = 'platform_admin' limit 1`,
    [userId],
  );
  if (admin.length > 0) return "ADMIN";
  const faculty = await sql.query<{ id: string }>(
    `(select id from faculty_profiles where user_id = $1 and approval_status = 'APPROVED' limit 1)
     union all
     (select id from fac_faculty_profiles where user_id = $1 and approval_status = 'APPROVED' limit 1)`,
    [userId],
  );
  if (faculty.length > 0) return "FACULTY";
  return "STUDENT";
}

export class UniConnectAuthAdapter implements AuthAdapter {
  async authenticate(req: RawRequest): Promise<Principal | null> {
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v !== undefined) headers.set(k, v);
    }
    // NOTE: `auth` is loaded lazily (dynamic import) because
    // `../auth/server.ts` has an extensionless import graph (`../db`,
    // `./pglite-dialect`, …) that Vite resolves but plain `node --test`
    // does not — the same pre-existing limitation documented in
    // `src/lib/auth/server.test.ts`. Importing it at the top of this
    // module would make the whole faculty module unimportable under
    // `node --experimental-strip-types --test`. The dynamic import runs
    // only when a real request is authenticated (never in tests, which
    // inject a stub AuthAdapter), and resolves normally under Vite.
    const { auth } = await import("../auth/server.ts");
    const session = await auth.api.getSession({ headers });
    if (!session?.user) return null;
    const userId = session.user.id;
    const email = session.user.email ?? undefined;
    const sql = await getSql();
    const role = await resolveHostPrincipalRole(sql, userId);
    return { userId, role, email };
  }
}

// ── Identity ─────────────────────────────────────────────────────────────

/**
 * Faculty users are Better Auth users: the host's scrypt hashing
 * (`better-auth/crypto`, same as student registration) and the same
 * `"user"` + credential `"account"` rows. No second auth system.
 *
 * NOTE (open item for Stage B): the user is created with
 * emailVerified=false, so Better Auth's requireEmailVerification gate
 * denies sign-in until the faculty email is verified. Faculty
 * registration therefore needs a verification/activation step wired in
 * Stage B (reuse the activation-token flow) before an approved faculty
 * member can sign in. Do NOT "fix" this by setting emailVerified=true
 * here — that would mark an unverified address as verified.
 */
export class UniConnectIdentityAdapter implements IdentityAdapter {
  /** Test seam: override the SQL provider (tests point it at their PGLite). */
  private readonly sqlProvider: () => Promise<import("../db.ts").Sql>;
  constructor(sqlProvider: () => Promise<import("../db.ts").Sql> = getSql) {
    this.sqlProvider = sqlProvider;
  }
  private sql() {
    return this.sqlProvider();
  }

  async emailExists(email: string): Promise<boolean> {
    const sql = await this.sql();
    const rows = await sql.query<{ id: string }>(
      `select id from "user" where lower(email) = $1 limit 1`,
      [email.toLowerCase()],
    );
    return rows.length > 0;
  }

  async createFacultyUser(input: {
    fullName: string;
    email: string;
    password: string;
  }): Promise<{ userId: string }> {
    const passwordHash = await hashPassword(input.password);
    const userId = randomUUID();
    const now = new Date().toISOString();
    const sql = await this.sql();
    await sql.query(
      `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       values ($1, $2, $3, false, $4, $4)`,
      [userId, input.fullName, input.email.toLowerCase(), now],
    );
    await sql.query(
      `insert into "account" (id, "accountId", "providerId", "userId", password, "createdAt", "updatedAt")
       values ($1, $2, 'credential', $3, $4, $5, $5)`,
      [randomUUID(), userId, userId, passwordHash, now],
    );
    return { userId };
  }

  async getUserSummary(
    userId: string,
  ): Promise<{ userId: string; fullName: string; email: string } | null> {
    const sql = await this.sql();
    const rows = await sql.query<{ id: string; name: string; email: string }>(
      `select id, name, email from "user" where id = $1 limit 1`,
      [userId],
    );
    const row = rows[0];
    if (!row) return null;
    return { userId: row.id, fullName: row.name, email: row.email };
  }

  /**
   * Password re-authentication (Phase 2g): verify `password` against
   * the scrypt hash Better Auth stored on the user's `credential`
   * account row (`better-auth/crypto` `verifyPassword` — the same
   * primitive the sign-in route uses). A user with no credential
   * account, or a wrong password, is `false` — never an error, so the
   * caller learns nothing about which case applied. No session is
   * created and no password (or hash) leaves this method.
   */
  async verifyPassword(userId: string, password: string): Promise<boolean> {
    const sql = await this.sql();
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

  async deleteUser(userId: string): Promise<void> {
    const sql = await this.sql();
    await sql.query(`delete from "user" where id = $1`, [userId]);
  }
}

// ── Directory ────────────────────────────────────────────────────────────

/**
 * Reads enrollments + student_profiles. batchRef/sectionRef are the host
 * batches.id / sections.id values. studentRef is the student's Better
 * Auth user id (the same id the faculty tables reference).
 */
export class UniConnectDirectoryAdapter implements DirectoryAdapter {
  /** Test seam: override the SQL provider (tests point it at their PGLite). */
  private readonly sqlProvider: () => Promise<import("../db.ts").Sql>;
  constructor(sqlProvider: () => Promise<import("../db.ts").Sql> = getSql) {
    this.sqlProvider = sqlProvider;
  }

  async listEnrolledStudents(batchRef: string, sectionRef: string): Promise<EnrolledStudent[]> {
    const sql = await this.sqlProvider();
    const rows = await sql.query<{
      student_user_id: string;
      student_id: string;
      full_name: string;
      personal_email: string;
    }>(
      `select e.student_user_id, sp.student_id, sp.full_name, sp.personal_email
         from enrollments e
         join student_profiles sp on sp.user_id = e.student_user_id
        where e.batch_id = $1 and e.section_id = $2 and e.status = 'enrolled'
        order by sp.student_id`,
      [batchRef, sectionRef],
    );
    return rows.map((r) => ({
      studentRef: r.student_user_id,
      studentNumber: r.student_id,
      name: r.full_name,
      email: r.personal_email ?? null,
    }));
  }

  async sectionExists(batchRef: string, sectionRef: string): Promise<boolean> {
    const sql = await this.sqlProvider();
    const rows = await sql.query<{ id: string }>(
      `select id from sections where id = $1 and batch_id = $2 limit 1`,
      [sectionRef, batchRef],
    );
    return rows.length > 0;
  }
}

// ── Email ────────────────────────────────────────────────────────────────

/** Sends via UniConnect's email (Brevo/Resend/log per EMAIL_PROVIDER). */
export class UniConnectEmailAdapter implements EmailAdapter {
  async send(msg: { to: string; subject: string; html: string; text: string }): Promise<void> {
    const email = getEmail();
    await email.send({ to: msg.to, subject: msg.subject, text: msg.text, html: msg.html });
  }
}

// ── Audit ────────────────────────────────────────────────────────────────

const SECRET_KEYS = /token|secret|password|authorization|code/i;

function redactMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(metadata).map(([k, v]) => [k, SECRET_KEYS.test(k) ? "[REDACTED]" : v]),
  );
}

/**
 * Writes to the host `audit_logs` table (preferred). If that insert fails
 * (e.g. the actor row is gone), falls back to the module's
 * `fac_audit_logs` so the event is not silently lost; a failure of both
 * is swallowed — audit must never break the request it records.
 */
export class UniConnectAuditSink implements AuditSink {
  /** Test seam: override the SQL provider (tests point it at their PGLite). */
  private readonly sqlProvider: () => Promise<import("../db.ts").Sql>;
  constructor(sqlProvider: () => Promise<import("../db.ts").Sql> = getSql) {
    this.sqlProvider = sqlProvider;
  }

  async write(e: AuditEvent): Promise<void> {
    const metadata = redactMetadata(e.metadata ?? {});
    const sql = await this.sqlProvider();
    try {
      await sql.query(
        `insert into audit_logs (actor_user_id, action, target_type, target_id, metadata)
         values ($1, $2, $3, $4, $5)`,
        [e.actorUserId, e.action, e.entityType, e.entityId ?? null, JSON.stringify(metadata)],
      );
      return;
    } catch {
      // Fall through to the module table.
    }
    try {
      await sql.query(
        `insert into fac_audit_logs (id, actor_user_id, actor_role, action, entity_type, entity_id, metadata, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          randomUUID(),
          e.actorUserId,
          e.actorRole,
          e.action,
          e.entityType,
          e.entityId ?? null,
          JSON.stringify(metadata),
          new Date().toISOString(),
        ],
      );
    } catch {
      // Audit is best-effort; never fail the request for it.
    }
  }
}

// ── Token cipher / Google config ─────────────────────────────────────────

export const GOOGLE_NOT_CONFIGURED_MESSAGE =
  "Google Classroom is not configured: set GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, " +
  "GOOGLE_REDIRECT_URI and TOKEN_ENCRYPTION_KEY (Render env) to enable it. Live Google is unproven.";

/** The module's AES-GCM cipher. The key comes from env only — a key is NEVER generated in code. */
export function createTokenCipher(env: Record<string, string | undefined> = process.env): TokenCipher | null {
  const key = env.TOKEN_ENCRYPTION_KEY?.trim();
  if (!key) return null;
  try {
    return new AesGcmTokenCipher(key);
  } catch {
    return null;
  }
}

function requireTokenCipher(env: Record<string, string | undefined> = process.env): TokenCipher {
  const cipher = createTokenCipher(env);
  if (cipher) return cipher;
  // Lazy failure: non-Google faculty routes must keep working when the
  // key is unset; only token encrypt/decrypt refuse, with a clear message.
  return new DisabledTokenCipher();
}

/** TokenCipher that refuses every operation until TOKEN_ENCRYPTION_KEY is set. */
export class DisabledTokenCipher implements TokenCipher {
  encrypt(): string {
    throw new AppError(
      "GOOGLE_NOT_CONNECTED",
      "Google Classroom connect is disabled: TOKEN_ENCRYPTION_KEY is not set or invalid. " +
        "Set a 32-byte base64 key (openssl rand -base64 32) in Render env — never generate one in code.",
    );
  }

  decrypt(): string {
    throw new AppError(
      "GOOGLE_NOT_CONNECTED",
      "Google Classroom connect is disabled: TOKEN_ENCRYPTION_KEY is not set or invalid.",
    );
  }
}

/** OAuth client that refuses every operation until Google is configured. */
export class DisabledGoogleOAuthClient extends GoogleOAuthClient {
  constructor() {
    super(
      { clientId: "", clientSecret: "", redirectUri: "", driveVerify: false },
      (async () => {
        throw new AppError("GOOGLE_NOT_CONNECTED", GOOGLE_NOT_CONFIGURED_MESSAGE);
      }) as never,
    );
  }

  override buildAuthUrl(): string {
    throw new AppError("GOOGLE_NOT_CONNECTED", GOOGLE_NOT_CONFIGURED_MESSAGE);
  }

  override exchangeCode(): Promise<never> {
    throw new AppError("GOOGLE_NOT_CONNECTED", GOOGLE_NOT_CONFIGURED_MESSAGE);
  }

  override refresh(): Promise<never> {
    throw new AppError("GOOGLE_NOT_CONNECTED", GOOGLE_NOT_CONFIGURED_MESSAGE);
  }

  override fetchEmail(): Promise<never> {
    throw new AppError("GOOGLE_NOT_CONNECTED", GOOGLE_NOT_CONFIGURED_MESSAGE);
  }
}

export interface FacultyEnv {
  APP_BASE_URL?: string;
  FACULTY_ALLOWED_EMAIL_DOMAINS?: string;
  FACULTY_ADMIN_ROLES?: string;
  FACULTY_REOPEN_ROLES?: string;
  FACULTY_PROJECT_KEYWORDS?: string;
  FACULTY_OTHERS_KEYWORDS?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REDIRECT_URI?: string;
  GOOGLE_DRIVE_VERIFY?: string;
  TOKEN_ENCRYPTION_KEY?: string;
}

const PUBLIC_APP_URL = "https://uniconnect.tahmidanwarmubin.workers.dev";

/**
 * Lenient config (unlike the module's strict loadConfigFromEnv, which
 * throws at boot when Google credentials are absent — Google is optional
 * here and must degrade to "disabled with a clear message").
 *
 * FACULTY_ALLOWED_EMAIL_DOMAINS is owner-supplied; when it is unset no
 * domain restriction applies and any email may register (admin approval
 * is still required). Owner decision 2026-11-30: no institutional-email
 * restriction. Do NOT invent a university domain.
 */
export function loadFacultyConfig(env: FacultyEnv = process.env): {
  module: ModuleConfig;
  googleConfigured: boolean;
  google: { clientId: string; clientSecret: string; redirectUri: string; driveVerify: boolean };
} {
  const list = (raw: string | undefined, fallback: string[] = []): string[] =>
    raw ? raw.split(",").map((s) => s.trim()).filter(Boolean) : fallback;
  const appBaseUrl = env.APP_BASE_URL?.trim() || PUBLIC_APP_URL;
  const google = {
    clientId: env.GOOGLE_CLIENT_ID?.trim() ?? "",
    clientSecret: env.GOOGLE_CLIENT_SECRET?.trim() ?? "",
    redirectUri: env.GOOGLE_REDIRECT_URI?.trim() ?? "",
    driveVerify: env.GOOGLE_DRIVE_VERIFY === "true",
  };
  const googleConfigured = Boolean(google.clientId && google.clientSecret && google.redirectUri);
  return {
    module: {
      allowedEmailDomains: list(env.FACULTY_ALLOWED_EMAIL_DOMAINS),
      adminRoles: list(env.FACULTY_ADMIN_ROLES, ["ADMIN"]),
      reopenRoles: list(env.FACULTY_REOPEN_ROLES, ["FACULTY", "ADMIN"]) as Array<"FACULTY" | "ADMIN">,
      categoryRules: {
        projectKeywords: list(env.FACULTY_PROJECT_KEYWORDS, ["project"]),
        othersKeywords: list(env.FACULTY_OTHERS_KEYWORDS, [
          "quiz",
          "presentation",
          "lab",
          "viva",
          "participation",
        ]),
      },
      appBaseUrl,
      // Demo mode is NEVER enabled in UniConnect: no demo client ships.
      demoMode: false,
      driveVerify: google.driveVerify,
    },
    googleConfigured,
    google,
  };
}

/** Build the module's Deps with the real UniConnect adapters (or test overrides). */
export function createFacultyDeps(
  overrides: Partial<Deps> & { env?: FacultyEnv } = {},
): { deps: Deps; googleConfigured: boolean } {
  const { module, googleConfigured, google } = loadFacultyConfig(overrides.env);
  const cipher = overrides.cipher ?? requireTokenCipher((overrides.env ?? process.env) as Record<string, string | undefined>);
  const db = overrides.db ?? createPgDb();
  const deps: Deps = {
    db,
    identity: overrides.identity ?? new UniConnectIdentityAdapter(),
    directory: overrides.directory ?? new UniConnectDirectoryAdapter(),
    email: overrides.email ?? new UniConnectEmailAdapter(),
    cipher,
    rateLimiter: overrides.rateLimiter ?? new InMemoryRateLimiter(),
    clock: overrides.clock ?? systemClock,
    audit: overrides.audit ?? new UniConnectAuditSink(),
    google:
      overrides.google ??
      (googleConfigured
        ? new GoogleOAuthClient(google, globalThis.fetch.bind(globalThis))
        : new DisabledGoogleOAuthClient()),
    classroom:
      overrides.classroom ?? new HttpClassroomClient(globalThis.fetch.bind(globalThis)),
    config: overrides.config ?? module,
    activationSecret:
      overrides.activationSecret ?? loadFacultyActivationSecret(overrides.env as Record<string, string | undefined> | undefined),
    notifyMarks:
      overrides.notifyMarks ?? createHostMarksNotifier(db),
  };
  return { deps, googleConfigured };
}

/**
 * Host implementation of the module's `Deps.notifyMarks` hook
 * (Notification Gap Fix, migration 0018): resolves the recipients
 * and writes the server-side `notifications` rows + `email_outbox`
 * rows for a marks event. The notification module speaks the host
 * `{ query }` port with `$n` placeholders; the module `Db` speaks
 * `?`, so the adapter translates `$n` -> `?` (positional, in order)
 * and lets `PgDb` translate back. The import is dynamic so this
 * adapter file never pulls the notification module in at load time.
 *
 * The service calls this hook only AFTER the sheet transaction has
 * committed, and wraps it best-effort — a failure here is audited
 * and swallowed, never a rollback of the academic operation.
 */
export function createHostMarksNotifier(
  db: Db,
): NonNullable<Deps["notifyMarks"]> {
  return async (event) => {
    const { notifyMarksEvent } = await import("../notifications.server.ts");
    const port: import("../email-outbox.server.ts").OutboxDb = {
      query: async (text, params = []) =>
        db.all<Record<string, unknown>>(text.replace(/\$\d+/g, "?"), params),
    };
    await notifyMarksEvent(port, event);
  };
}

/** The mounted Faculty API (handle() behind auth + CSRF in the router). */
export function createUniConnectFacultyApi(
  overrides: Partial<Deps> & { env?: FacultyEnv; auth?: AuthAdapter } = {},
): ReturnType<typeof createFacultyApi> & { googleConfigured: boolean } {
  const { deps, googleConfigured } = createFacultyDeps(overrides);
  const api = createFacultyApi(deps, overrides.auth ?? new UniConnectAuthAdapter());
  return { ...api, googleConfigured };
}
