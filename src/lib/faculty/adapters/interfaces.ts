/**
 * INTEGRATION BOUNDARY. Everything the module needs from the host UniConnect app is declared here.
 * Muse implements these against the real repository; the module never reads host tables directly.
 */
export type Role = 'FACULTY' | 'ADMIN' | 'STUDENT' | string;

/** Identity established by the HOST's authentication middleware. Never built from request body/headers the browser controls. */
export interface Principal { userId: string; role: Role; email?: string }

export interface AuthAdapter {
  /** Resolve the authenticated principal from the raw request (session cookie / JWT verified by the host). Null = anonymous. */
  authenticate(req: RawRequest): Promise<Principal | null>;
}

export interface RawRequest { method: string; path: string; query: Record<string, string>; headers: Record<string, string | undefined>; body?: unknown; ip?: string }

export interface IdentityAdapter {
  /** Existing-account check (email is compared case-insensitively). */
  emailExists(email: string): Promise<boolean>;
  /**
   * Create a user in the HOST user table with role FACULTY. The host hashes the password with its existing
   * mechanism; the module never sees or stores a password hash.
   */
  createFacultyUser(input: { fullName: string; email: string; password: string }): Promise<{ userId: string }>;
  getUserSummary(userId: string): Promise<{ userId: string; fullName: string; email: string } | null>;
  /**
   * Re-authentication check (Phase 2g, faculty account-deletion
   * request): true only when `password` matches the credential the
   * host stored for this user. The host hashes the password with its
   * existing mechanism; the module never sees or stores a password
   * hash, and a missing credential (or unknown user) is `false`, never
   * an error — the caller must not learn which case applied. Optional
   * so existing adapters keep working; a host that does not implement
   * it cannot offer password re-authentication (the deletion service
   * fails closed in that case).
   */
  verifyPassword?(userId: string, password: string): Promise<boolean>;
  /** Optional compensation if the module's own insert fails after the host user was created. */
  deleteUser?(userId: string): Promise<void>;
}

export interface EnrolledStudent { studentRef: string; studentNumber: string; name: string; email: string | null }

export interface DirectoryAdapter {
  /** Existing enrollment data. The module never creates enrollment rows. */
  listEnrolledStudents(batchRef: string, sectionRef: string): Promise<EnrolledStudent[]>;
  /** True if the host knows this batch+section pair (used when an admin creates an assignment). */
  sectionExists(batchRef: string, sectionRef: string): Promise<boolean>;
}

export interface EmailAdapter {
  send(msg: { to: string; subject: string; html: string; text: string }): Promise<void>;
}

/** Authenticated encryption for OAuth tokens. Host may supply its own; a default AES-256-GCM impl is provided. */
export interface TokenCipher { encrypt(plain: string): string; decrypt(cipher: string): string }

export interface RateLimiter { /** true = allowed */ take(key: string, limit: number, windowMs: number): boolean }

export interface Clock { now(): Date }

export interface AuditSink { write(e: AuditEvent): Promise<void> }
export interface AuditEvent { actorUserId: string | null; actorRole: string | null; action: string; entityType: string; entityId?: string | null; metadata?: Record<string, unknown> }

/** Minimal async SQL surface. `?` placeholders. Host adapter converts to its driver (e.g. PostgreSQL $1..$n). */
export interface Db {
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined>;
  run(sql: string, params?: unknown[]): Promise<{ changes: number }>;
  /** Run fn inside ONE transaction; commit on resolve, rollback on throw. Nested calls join the outer transaction. */
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
}
