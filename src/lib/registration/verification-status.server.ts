/**
 * Verification status lookup (server-only).
 *
 * `getVerificationStatus(userId)` reads the latest `verification_requests`
 * row for the user (joined to `student_profiles` for the student status) and
 * returns what the frontend `/pending` / status screen needs. No decision
 * logic lives here — see `verify-id.server.ts`.
 *
 * SCHEMA (verified against `migrations/0002_registration.sql`):
 * - verification_requests(id, user_id, status, decision_reason, submitted_at,
 *   decided_at, created_at) — NO created_at column; order by submitted_at.
 *   status CHECK: pending_review | manual_review | auto_verified |
 *   verification_failed | rejected | approved.
 * - student_profiles(user_id, status, ...); status CHECK: pending_review |
 *   active | rejected | suspended (verified students are 'active').
 */
import type { DbPort } from "./register.server.ts";
export type { DbPort } from "./register.server.ts";
import { createHash, randomBytes } from "node:crypto";

export type VerificationStatus = {
  /** Request status as stored (pending_review | manual_review | auto_verified | …). */
  status: string;
  /** Student profile status: pending_review | active | rejected | suspended. */
  studentStatus: string | null;
  /** Machine-readable reason codes, or null while undecided. */
  decisionReason: string | null;
  submittedAt: string | null;
  decidedAt: string | null;
  /**
   * Whether the applicant's email has been verified with a signup OTP
   * (G1). False until a correct code is proven — the verification page
   * shows the email-verification card while this is false.
   */
  emailVerified: boolean;
};

export class VerificationStatusNotFoundError extends Error {
  readonly status = 404;
  readonly code = "VERIFICATION_NOT_FOUND";
  constructor() {
    super("No verification request found for this user");
    this.name = "VerificationStatusNotFoundError";
  }
}

/**
 * Return the user's latest verification status, or throw 404
 * `VERIFICATION_NOT_FOUND` when they have never submitted.
 * `userId` must come from the verified session — never from client input.
 */
export async function getVerificationStatus(
  userId: string,
  deps: { db?: DbPort } = {},
): Promise<VerificationStatus> {
  const db =
    deps.db ??
    (await (async (): Promise<DbPort> => {
      const { getSql } = await import("../db.ts");
      const sql = await getSql();
      return {
        query: async (text, params = []) => sql.query(text, params),
      };
    })());
  const rows = await db.query(
    `select vr.status as status,
            sp.status as student_status,
            vr.decision_reason as decision_reason,
            vr.submitted_at as submitted_at,
            vr.decided_at as decided_at,
            u."emailVerified" as email_verified
       from verification_requests vr
       left join student_profiles sp on sp.user_id = vr.user_id
       left join "user" u on u.id = vr.user_id
      where vr.user_id = $1
      order by vr.submitted_at desc
      limit 1`,
    [userId],
  );
  if (rows.length === 0) throw new VerificationStatusNotFoundError();
  return rowToStatus(rows[0]);
}

function rowToStatus(row: Record<string, unknown>): VerificationStatus {
  const toIso = (v: unknown): string | null =>
    v instanceof Date ? v.toISOString() : typeof v === "string" ? v : null;
  return {
    status: String(row.status),
    studentStatus: row.student_status == null ? null : String(row.student_status),
    decisionReason: row.decision_reason == null ? null : String(row.decision_reason),
    submittedAt: toIso(row.submitted_at),
    decidedAt: toIso(row.decided_at),
    // G1: only an explicit true counts as verified; a missing user row
    // (NULL from the left join) reads as unverified.
    emailVerified: row.email_verified === true,
  };
}

// ── Status tokens (pending applicants have no session) ──────────────────────
//
// DESIGN CHOICE — DB-stored status token, NOT a pending Better Auth session:
// Better Auth has no "pending" session concept to mint before a user exists
// (registration creates the user, but a session at that point would let a
// still-unverified applicant call every session-gated endpoint as if
// signed in; the route guards would then have to re-check profile status
// on every call, and sign-in before approval would become a real session
// an applicant could keep). A narrow token is strictly less powerful: it
// authorises exactly one read (this request's status), nothing else, and
// it dies on first terminal delivery or after 7 days. The session path
// (`getVerificationStatus` above, via `getMyVerificationStatus`) remains
// the lookup for anyone who IS signed in — e.g. an applicant who signed
// in after registering, or who lost the token from this browser.
//
// The plaintext token is returned once, at registration, and stored in the
// applicant's browser (localStorage). Only its SHA-256 hash is stored, so a
// DB read cannot impersonate an applicant, and the token is unguessable
// (256 bits of entropy) — guessing another applicationId yields nothing,
// because lookup is by token hash, never by applicationId.

/** Status-token lifetime: 7 days from issue (admin review may take days). */
export const STATUS_TOKEN_TTL_DAYS = 7;

/** Request statuses after which the token is consumed on first delivery. */
export const TERMINAL_REQUEST_STATUSES: readonly string[] = [
  "approved",
  "rejected",
  "auto_verified",
  "verification_failed",
];

/** True when the request status is terminal (token is consumed on delivery). */
export function isTerminalRequestStatus(status: string): boolean {
  return (TERMINAL_REQUEST_STATUSES as readonly string[]).includes(status);
}

/** Mint a fresh token: 32 random bytes, base64url (43 chars, no padding). */
export function generateStatusToken(): string {
  return randomBytes(32).toString("base64url");
}

/** SHA-256 hex of a token — the only form ever stored or queried. */
export function hashStatusToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export type StatusTokenRow = {
  token_hash: string;
  verification_request_id: string;
  expires_at: Date | string;
  consumed_at: Date | string | null;
};

/** True when the token row may still be used (not consumed, not expired). */
export function isStatusTokenLive(row: StatusTokenRow, now: Date = new Date()): boolean {
  if (row.consumed_at !== null) return false;
  const expires = row.expires_at instanceof Date ? row.expires_at : new Date(row.expires_at);
  return expires.getTime() > now.getTime();
}

/**
 * Issue a status token for a verification request. Returns the PLAINTEXT
 * token — the caller must return it to the applicant exactly once and never
 * store or log it. Only the hash is inserted (with a 7-day expiry).
 *
 * @throws when the token table is missing (migration 0004 not applied) —
 *   callers treat that as "token unavailable" and fall back to the session
 *   lookup, never as a registration failure (see `registration.functions`).
 */
export async function issueVerificationStatusToken(
  verificationRequestId: string,
  deps: {
    db?: (fn: (db: DbPort) => Promise<void>) => Promise<void>;
  } = {},
): Promise<string> {
  const token = generateStatusToken();
  const tokenHash = hashStatusToken(token);
  const expiresAt = new Date(
    Date.now() + STATUS_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
  const run =
    deps.db ??
    (await (async () => {
      const { withTransaction } = await import("./register.server.ts");
      return withTransaction;
    })());
  await run(async (db) => {
    await db.query(
      `insert into verification_status_tokens
         (token_hash, verification_request_id, expires_at)
       values ($1, $2, $3)`,
      [tokenHash, verificationRequestId, expiresAt],
    );
  });
  return token;
}

/**
 * Invalidate every token for a verification request (e.g. called by the
 * admin decision path when a request is decided, so a token cannot be used
 * after the decision even before its terminal read). Best-effort: a missing
 * table must not fail a decision — expiry + consume-on-terminal-delivery
 * already bound the token, so a failure here is logged, not thrown.
 * Exported for the admin stream; this module's own lookup does not call it.
 */
export async function revokeVerificationStatusTokens(
  verificationRequestId: string,
  deps: { db?: DbPort } = {},
): Promise<void> {
  try {
    const db =
      deps.db ??
      (await (async (): Promise<DbPort> => {
        const { getSql } = await import("../db.ts");
        const sql = await getSql();
        return { query: async (text, params = []) => sql.query(text, params) };
      })());
    await db.query(
      `update verification_status_tokens set consumed_at = now()
        where verification_request_id = $1 and consumed_at is null`,
      [verificationRequestId],
    );
  } catch (err) {
    console.error(
      "[verification-status] failed to revoke status tokens for request",
      verificationRequestId,
      err,
    );
  }
}

/**
 * Look up a verification status by status token.
 *
 * - Unknown hash, expired token, or consumed token -> the SAME 404
 *   `VERIFICATION_NOT_FOUND` as an unknown application: the caller cannot
 *   tell whether the token ever existed (no oracle for guessing).
 * - Undecided request -> status, token untouched (polling keeps working).
 * - Terminal request -> status AND the token is consumed in the same call,
 *   so the outcome is delivered once; a later refresh gets 404 and the
 *   applicant must sign in (approved) or register again (rejected).
 *   SEC-30: the consume is one atomic `UPDATE … WHERE consumed_at IS NULL
 *   RETURNING`, so two concurrent terminal reads deliver exactly once —
 *   the loser gets the same 404 instead of a second delivery.
 *
 * `token` is the PLAINTEXT token from the applicant's browser; it is hashed
 * before any query and never stored or logged. No user id or application id
 * is accepted from the caller.
 */
export async function getVerificationStatusByToken(
  token: string,
  deps: { db?: DbPort } = {},
): Promise<VerificationStatus> {
  const db =
    deps.db ??
    (await (async (): Promise<DbPort> => {
      const { getSql } = await import("../db.ts");
      const sql = await getSql();
      return {
        query: async (text, params = []) => sql.query(text, params),
      };
    })());
  const tokenHash = hashStatusToken(token);
  const tokenRows = await db.query(
    `select token_hash, verification_request_id, expires_at, consumed_at
       from verification_status_tokens where token_hash = $1 limit 1`,
    [tokenHash],
  );
  const tokenRow = (tokenRows[0] as unknown as StatusTokenRow | undefined) ?? null;
  if (!tokenRow || !isStatusTokenLive(tokenRow)) {
    throw new VerificationStatusNotFoundError();
  }
  const verificationRequestId = String(tokenRow.verification_request_id);
  const rows = await db.query(
    `select vr.status as status,
            sp.status as student_status,
            vr.decision_reason as decision_reason,
            vr.submitted_at as submitted_at,
            vr.decided_at as decided_at,
            u."emailVerified" as email_verified
       from verification_requests vr
       left join student_profiles sp on sp.user_id = vr.user_id
       left join "user" u on u.id = vr.user_id
      where vr.id = $1
      limit 1`,
    [verificationRequestId],
  );
  if (rows.length === 0) throw new VerificationStatusNotFoundError();
  const status = rowToStatus(rows[0]);
  if (isTerminalRequestStatus(status.status)) {
    // SEC-30 — atomic consume: the UPDATE both consumes the token AND
    // reports whether it won, in one statement (`consumed_at IS NULL`
    // + RETURNING). The old code did a plain UPDATE here and returned
    // the status regardless, so two concurrent terminal reads could
    // both pass the live check above and both be served the decision.
    // Now exactly one caller consumes: a concurrent second call gets 0
    // rows back and the same 404 a later refresh gets — the terminal
    // decision is delivered exactly once. The status was already read,
    // but it is discarded, never returned, so nothing leaks.
    const consumed = await db.query(
      `update verification_status_tokens set consumed_at = now()
        where token_hash = $1 and consumed_at is null returning token_hash`,
      [tokenHash],
    );
    if (consumed.length === 0) {
      throw new VerificationStatusNotFoundError();
    }
  }
  return status;
}
