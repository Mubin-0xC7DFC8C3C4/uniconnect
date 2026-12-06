/**
 * Activation link + session tokens (server-only).
 *
 * RESTORED 2026-11-30 (owner brief): the student activation
 * implementation in this file was restored, superseding the 2026-11-30
 * 12:11 owner correction that deleted it and left only the two TTL
 * constants below.
 *
 * Registration-workflow redesign (owner brief 2026-11-29, decisions D1-D4
 * + activation-link resilience requirement): after an admin approves an
 * application, the student receives a single-use, time-limited activation
 * LINK by email. Opening the link creates a short-lived activation SESSION;
 * the OTP page uses the session token (kept in the browser's localStorage)
 * for OTP verify/resend, so a refresh, tab close, or network failure does
 * not strand the student.
 *
 * TWO TOKENS (never one):
 * - LINK token (7 days): the credential in the email link. Stored hashed
 *   (SHA-256) in `activation_tokens`. Consumed when it creates a session,
 *   so one link can never create a second independent session.
 * - SESSION token (60 minutes): created once per link token. Stored hashed
 *   in `activation_sessions`. The OTP page uses it for verify/resend.
 *   Consumed when the OTP activates the account.
 *
 * RESUME (why a re-opened link ROTATES the session): only the SHA-256 hash
 * of a session token is stored, so the plaintext of an existing session
 * can never be recovered from the database. When a student re-opens a
 * consumed link while its session is still live (e.g. the first open's
 * response was lost to a network failure, so the browser never received
 * the session token), the server cannot return the original plaintext.
 * Instead it ROTATES the session: the old session is consumed and a fresh
 * 60-minute session is created for the same request, returning the new
 * plaintext. At most ONE live session ever exists per request (enforced
 * by the partial unique index + consume-before-insert in one
 * transaction), so rotation is a replacement, never a second independent
 * session. The primary resume path is the session token already in the
 * browser's localStorage — the page uses it directly and never re-opens
 * the link.
 *
 * ANTI-ENUMERATION: an unknown, expired, or fully-used link returns the
 * SAME generic 404 `ACTIVATION_LINK_INVALID` as any other — the caller
 * cannot tell whether the token ever existed. The only exception is an
 * already-activated account, which returns a distinct `alreadyActive`
 * result (the student is presenting a valid link for their own account,
 * and the honest next step is "log in").
 *
 * Plaintext tokens are returned once and never stored or logged. Only
 * their SHA-256 hashes are persisted, so a database read alone cannot
 * impersonate a student or re-open a link.
 */
import { createHash, randomBytes } from "node:crypto";
import { withTransaction, type DbPort } from "./register.server.ts";

export type { DbPort } from "./register.server.ts";

/** Activation LINK lifetime: 7 days from issue (owner decision D3). */
export const ACTIVATION_LINK_TTL_DAYS = 7;
/** Activation SESSION lifetime: 60 minutes from creation. */
export const ACTIVATION_SESSION_TTL_MINUTES = 60;

/** Generic code for unknown / expired / fully-used links (no oracle). */
export const ACTIVATION_LINK_INVALID = "ACTIVATION_LINK_INVALID";
export const ACTIVATION_SESSION_INVALID = "ACTIVATION_SESSION_INVALID";

export class ActivationError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(code: string, status: number, message: string) {
    super(message);
    this.name = "ActivationError";
    this.code = code;
    this.status = status;
  }
}

function invalidLink(): ActivationError {
  return new ActivationError(
    ACTIVATION_LINK_INVALID,
    404,
    "This activation link is invalid or has expired.",
  );
}

/** Mint a token: 32 random bytes, base64url (43 chars, no padding). */
export function generateActivationToken(): string {
  return randomBytes(32).toString("base64url");
}

/** Mint a session token: same shape as a link token. */
export function generateActivationSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

/** SHA-256 hex of a token — the only form ever stored or queried. */
export function hashActivationToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** SHA-256 hex of a session token — the only form ever stored or queried. */
export function hashActivationSessionToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export type ActivationTokenRow = {
  token_hash: string;
  verification_request_id: string;
  user_id: string;
  expires_at: Date | string;
  consumed_at: Date | string | null;
};

export type ActivationSessionRow = {
  session_token_hash: string;
  verification_request_id: string;
  user_id: string;
  activation_token_hash: string;
  expires_at: Date | string;
  consumed_at: Date | string | null;
};

function isRowLive(
  row: { expires_at: Date | string; consumed_at: Date | string | null },
  now: Date = new Date(),
): boolean {
  if (row.consumed_at !== null) return false;
  const expires = row.expires_at instanceof Date ? row.expires_at : new Date(row.expires_at);
  return expires.getTime() > now.getTime();
}

/** True when the link-token row may still be used to open the OTP page. */
export function isActivationTokenLive(row: ActivationTokenRow, now?: Date): boolean {
  return isRowLive(row, now);
}

/** True when the session row may still be used for OTP verify/resend. */
export function isActivationSessionLive(row: ActivationSessionRow, now?: Date): boolean {
  return isRowLive(row, now);
}

async function defaultDb(): Promise<DbPort> {
  const { getSql } = await import("../db.ts");
  const sql = await getSql();
  return { query: async (text, params = []) => sql.query(text, params) };
}

type TxRunner = (fn: (db: DbPort) => Promise<void>) => Promise<void>;

/**
 * Issue a fresh activation LINK token for a verification request.
 *
 * Revokes any live link token AND any live session for the request first
 * (same transaction), then inserts the new hashed token (7-day expiry).
 * At most one live link ever exists per request — a second issue never
 * mints a second live token. Returns the PLAINTEXT token once; the caller
 * must hand it to the email adapter exactly once and never store or log
 * it.
 *
 * Used by the admin decision path (inside the decision transaction via
 * `issueActivationTokenIn` — see below) and by `resendActivationLink`.
 */
export async function issueActivationToken(
  verificationRequestId: string,
  userId: string,
  deps: {
    db?: DbPort;
    tx?: TxRunner;
  } = {},
): Promise<string> {
  const token = generateActivationToken();
  const tokenHash = hashActivationToken(token);
  const expiresAt = new Date(
    Date.now() + ACTIVATION_LINK_TTL_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
  const runTx = deps.tx ?? withTransaction;
  await runTx(async (db) => {
    await revokeActivationLinkAndSession(verificationRequestId, { db });
    await db.query(
      `insert into activation_tokens
         (token_hash, verification_request_id, user_id, expires_at)
       values ($1, $2, $3, $4)`,
      [tokenHash, verificationRequestId, userId, expiresAt],
    );
  });
  return token;
}

/**
 * Insert one activation LINK token row inside an already-open transaction
 * (the admin decision CTE's transaction). The caller supplies the
 * plaintext token (generated before the decision statement) and this
 * inserts only its hash. The decision statement itself guards the insert
 * (`select ... from decided where $2 = 'approved'`), so the row lands
 * only when the decision commits as APPROVED. No revoke is needed here:
 * a request being decided from pending_review/manual_review can never
 * already hold a live token (tokens are only issued on approve/resend,
 * and resend requires status 'approved').
 */
export async function insertActivationTokenHash(
  db: DbPort,
  input: { tokenHash: string; verificationRequestId: string; userId: string },
): Promise<void> {
  const expiresAt = new Date(
    Date.now() + ACTIVATION_LINK_TTL_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();
  await db.query(
    `insert into activation_tokens
       (token_hash, verification_request_id, user_id, expires_at)
     values ($1, $2, $3, $4)`,
    [input.tokenHash, input.verificationRequestId, input.userId, expiresAt],
  );
}

/**
 * Revoke the live link token AND the live session for a verification
 * request (set consumed_at). Used by `issueActivationToken` and by
 * `resendActivationLink` before a fresh token is minted. Best-effort
 * when called standalone (a missing table must not fail a decision);
 * throws when called inside a transaction the caller owns.
 */
export async function revokeActivationLinkAndSession(
  verificationRequestId: string,
  deps: { db?: DbPort } = {},
): Promise<void> {
  const db = deps.db ?? (await defaultDb());
  await db.query(
    `update activation_tokens set consumed_at = now()
      where verification_request_id = $1 and consumed_at is null`,
    [verificationRequestId],
  );
  await db.query(
    `update activation_sessions set consumed_at = now()
      where verification_request_id = $1 and consumed_at is null`,
    [verificationRequestId],
  );
}

export type OpenActivationLinkResult = {
  /** Plaintext SESSION token (once) — the OTP page stores it in localStorage. */
  sessionToken: string;
  userId: string;
  /** The student's registered email (the OTP is issued to it). */
  email: string;
  verificationRequestId: string;
  /** True when the session was resumed (rotated) rather than freshly created. */
  resumed: boolean;
};

/**
 * Open an activation LINK (the `?token=` from the approval email).
 *
 * (a) Link token LIVE + request status `approved` (or already
 *     `pending_email_verification` — a FRESH link re-issued by the
 *     admin resend for a stranded application, whose first link was
 *     consumed and whose session lapsed): atomically consume the
 *     link token, create a 60-minute session, transition the request
 *     to `pending_email_verification` (guarded UPDATE), and return
 *     the plaintext SESSION token. The OTP itself is issued by the
 *     caller (`openActivationLink` in `./activation.functions.ts`)
 *     after this returns, so a mail failure never rolls back the
 *     session.
 * (b) Link token already CONSUMED: find the session created from it. If a
 *     LIVE session exists, ROTATE it (consume the old session, create a
 *     fresh 60-minute one for the same request, return the NEW plaintext
 *     — see the module header for why the original cannot be recovered)
 *     and return it with `resumed: true`. If no live session exists, the
 *     link is used up -> generic invalid error.
 * (c) Link token expired / unknown -> the SAME generic invalid error.
 *
 * The request must be `approved` for a fresh open and
 * `pending_email_verification` for a resume; an already-`active` request
 * throws `ACTIVATION_ALREADY_ACTIVE` (the student should log in). A
 * concurrent second open of the same link loses the atomic consume and
 * falls into path (b) (resume), so exactly one live session ever exists.
 */
export const ACTIVATION_ALREADY_ACTIVE = "ACTIVATION_ALREADY_ACTIVE";

export async function openActivationLink(
  linkToken: string,
  deps: {
    db?: DbPort;
    tx?: (fn: (db: DbPort) => Promise<OpenActivationLinkResult>) => Promise<OpenActivationLinkResult>;
  } = {},
): Promise<OpenActivationLinkResult> {
  const db = deps.db ?? (await defaultDb());
  const tokenHash = hashActivationToken(linkToken);
  const tokenRows = (await db.query(
    `select token_hash, verification_request_id, user_id, expires_at, consumed_at
       from activation_tokens where token_hash = $1 limit 1`,
    [tokenHash],
  )) as unknown as ActivationTokenRow[];
  const tokenRow = tokenRows[0] ?? null;
  if (!tokenRow) throw invalidLink();
  const now = new Date();
  const expired =
    new Date(
      tokenRow.expires_at instanceof Date ? tokenRow.expires_at : tokenRow.expires_at,
    ).getTime() <= now.getTime();
  if (expired) throw invalidLink();

  // (b) Consumed link: resume via the session created from it.
  if (tokenRow.consumed_at !== null) {
    return resumeActivationSession(tokenRow, { db, tx: deps.tx });
  }

  // (a) Live link: consume + session + transition, atomically.
  const runTx = deps.tx ?? withTransaction;
  return runTx(async (tx) => {
    // Atomic consume: exactly one concurrent open wins; the loser gets
    // 0 rows and falls through to the resume path on its retry.
    const consumed = await tx.query(
      `update activation_tokens set consumed_at = now()
        where token_hash = $1 and consumed_at is null and expires_at > now()
        returning token_hash`,
      [tokenHash],
    );
    if (consumed.length === 0) {
      // Lost the race (or the token expired mid-call): re-read and
      // resume if a live session now exists, else the generic error.
      const fresh = (await tx.query(
        `select token_hash, verification_request_id, user_id, expires_at, consumed_at
           from activation_tokens where token_hash = $1 limit 1`,
        [tokenHash],
      )) as unknown as ActivationTokenRow[];
      const freshRow = fresh[0] ?? null;
      if (!freshRow || freshRow.consumed_at === null) throw invalidLink();
      return resumeActivationSessionInTx(freshRow, tx);
    }
    // Guarded transition: an APPROVED request enters email
    // verification; a request ALREADY in `pending_email_verification`
    // may re-enter it via a FRESH link — the admin resend for a
    // stranded application (link consumed, session lapsed) mints
    // exactly such a link, and without this the fresh link could
    // never open. A 0-row update rolls the whole transaction back
    // (including the consume above), so the link stays usable.
    const moved = await tx.query(
      `update verification_requests set status = 'pending_email_verification'
        where id = $1 and status in ('approved', 'pending_email_verification') returning id`,
      [String(tokenRow.verification_request_id)],
    );
    if (moved.length === 0) {
      const statusRows = await tx.query(
        `select status from verification_requests where id = $1 limit 1`,
        [String(tokenRow.verification_request_id)],
      );
      const status = String(
        (statusRows[0] as Record<string, unknown> | undefined)?.status ?? "",
      );
      if (status === "active") {
        throw new ActivationError(
          ACTIVATION_ALREADY_ACTIVE,
          409,
          "Your account is already activated. Please log in.",
        );
      }
      throw invalidLink();
    }
    const sessionToken = generateActivationSessionToken();
    const sessionHash = hashActivationSessionToken(sessionToken);
    const sessionExpiresAt = new Date(
      Date.now() + ACTIVATION_SESSION_TTL_MINUTES * 60 * 1000,
    ).toISOString();
    // A re-opened (resent) link may find a live session from the
    // earlier open still standing — consume it first, so the
    // one-live-session index can never fail the insert below (same
    // consume-before-insert discipline as the resume path).
    await tx.query(
      `update activation_sessions set consumed_at = now()
        where verification_request_id = $1 and consumed_at is null`,
      [String(tokenRow.verification_request_id)],
    );
    await tx.query(
      `insert into activation_sessions
         (session_token_hash, verification_request_id, user_id,
          activation_token_hash, expires_at)
       values ($1, $2, $3, $4, $5)`,
      [
        sessionHash,
        String(tokenRow.verification_request_id),
        String(tokenRow.user_id),
        tokenHash,
        sessionExpiresAt,
      ],
    );
    const emailRows = await tx.query(
      `select email from "user" where id = $1 limit 1`,
      [String(tokenRow.user_id)],
    );
    const email = String(
      (emailRows[0] as Record<string, unknown> | undefined)?.email ?? "",
    );
    return {
      sessionToken,
      userId: String(tokenRow.user_id),
      email,
      verificationRequestId: String(tokenRow.verification_request_id),
      resumed: false,
    };
  });
}

/**
 * Resume path (b): the link token is consumed. Find the session created
 * from it; if a LIVE session exists, rotate it (consume old, create
 * fresh) and return the NEW plaintext session token. If no live session
 * exists (expired / already consumed at activation), the link is used up.
 */
async function resumeActivationSession(
  tokenRow: ActivationTokenRow,
  deps: {
    db: DbPort;
    tx?: (fn: (db: DbPort) => Promise<OpenActivationLinkResult>) => Promise<OpenActivationLinkResult>;
  },
): Promise<OpenActivationLinkResult> {
  const db = deps.db;
  const sessions = (await db.query(
    `select session_token_hash, verification_request_id, user_id,
            activation_token_hash, expires_at, consumed_at
       from activation_sessions
      where activation_token_hash = $1
      order by created_at desc limit 1`,
    [tokenRow.token_hash],
  )) as unknown as ActivationSessionRow[];
  const session = sessions[0] ?? null;
  if (!session || !isActivationSessionLive(session)) throw invalidLink();
  // The request must still be awaiting email verification; an already
  // active account means the link is spent.
  const statusRows = await db.query(
    `select status from verification_requests where id = $1 limit 1`,
    [String(tokenRow.verification_request_id)],
  );
  const status = String(
    (statusRows[0] as Record<string, unknown> | undefined)?.status ?? "",
  );
  if (status === "active") {
    throw new ActivationError(
      ACTIVATION_ALREADY_ACTIVE,
      409,
      "Your account is already activated. Please log in.",
    );
  }
  if (status !== "pending_email_verification") throw invalidLink();
  const runTx = deps.tx ?? withTransaction;
  return runTx(async (tx) => resumeActivationSessionInTx(tokenRow, tx));
}

async function resumeActivationSessionInTx(
  tokenRow: ActivationTokenRow,
  tx: DbPort,
): Promise<OpenActivationLinkResult> {
  // Consume the old live session first (partial unique index: at most
  // one live session per request), then insert the fresh one — one
  // transaction, so there is never a moment with two live sessions.
  await tx.query(
    `update activation_sessions set consumed_at = now()
      where verification_request_id = $1 and consumed_at is null`,
    [String(tokenRow.verification_request_id)],
  );
  const sessionToken = generateActivationSessionToken();
  const sessionHash = hashActivationSessionToken(sessionToken);
  const sessionExpiresAt = new Date(
    Date.now() + ACTIVATION_SESSION_TTL_MINUTES * 60 * 1000,
  ).toISOString();
  await tx.query(
    `insert into activation_sessions
       (session_token_hash, verification_request_id, user_id,
        activation_token_hash, expires_at)
     values ($1, $2, $3, $4, $5)`,
    [
      sessionHash,
      String(tokenRow.verification_request_id),
      String(tokenRow.user_id),
      String(tokenRow.token_hash),
      sessionExpiresAt,
    ],
  );
  const emailRows = await tx.query(
    `select email from "user" where id = $1 limit 1`,
    [String(tokenRow.user_id)],
  );
  const email = String(
    (emailRows[0] as Record<string, unknown> | undefined)?.email ?? "",
  );
  return {
    sessionToken,
    userId: String(tokenRow.user_id),
    email,
    verificationRequestId: String(tokenRow.verification_request_id),
    resumed: true,
  };
}

export type ResolvedActivationSession = {
  userId: string;
  email: string;
  verificationRequestId: string;
  sessionRow: ActivationSessionRow;
};

/**
 * Resolve an activation SESSION token (the OTP page's credential) to its
 * student. The session must be live and the request must be
 * `pending_email_verification`. Unknown / expired / consumed sessions
 * (and any other state) return the SAME generic 404 as an unknown
 * application — no oracle for guessing.
 */
export async function resolveActivationSession(
  sessionToken: string,
  deps: { db?: DbPort } = {},
): Promise<ResolvedActivationSession> {
  const db = deps.db ?? (await defaultDb());
  const sessionHash = hashActivationSessionToken(sessionToken);
  const rows = (await db.query(
    `select session_token_hash, verification_request_id, user_id,
            activation_token_hash, expires_at, consumed_at
       from activation_sessions where session_token_hash = $1 limit 1`,
    [sessionHash],
  )) as unknown as ActivationSessionRow[];
  const session = rows[0] ?? null;
  if (!session || !isActivationSessionLive(session)) {
    throw new ActivationError(
      ACTIVATION_SESSION_INVALID,
      404,
      "This activation session is invalid or has expired.",
    );
  }
  const statusRows = await db.query(
    `select vr.status as status, u.email as email
       from verification_requests vr
       left join "user" u on u.id = vr.user_id
      where vr.id = $1 limit 1`,
    [String(session.verification_request_id)],
  );
  const statusRow = statusRows[0] as Record<string, unknown> | undefined;
  if (!statusRow || String(statusRow.status) !== "pending_email_verification") {
    throw new ActivationError(
      ACTIVATION_SESSION_INVALID,
      404,
      "This activation session is invalid or has expired.",
    );
  }
  return {
    userId: String(session.user_id),
    email: String(statusRow.email ?? ""),
    verificationRequestId: String(session.verification_request_id),
    sessionRow: session,
  };
}

/**
 * Consume an activation session (called when the OTP activates the
 * account). Best-effort when the caller already holds the transaction;
 * the activation transaction itself guards on the request status, so a
 * failed consume here cannot re-open the session.
 */
export async function consumeActivationSession(
  db: DbPort,
  sessionTokenHash: string,
): Promise<void> {
  await db.query(
    `update activation_sessions set consumed_at = now()
      where session_token_hash = $1 and consumed_at is null`,
    [sessionTokenHash],
  );
}

/**
 * Whether a live activation link exists for a verification request
 * (admin panel display). Never returns a token, only a boolean.
 */
export async function hasLiveActivationLink(
  verificationRequestId: string,
  deps: { db?: DbPort } = {},
): Promise<boolean> {
  const db = deps.db ?? (await defaultDb());
  const rows = await db.query(
    `select token_hash from activation_tokens
      where verification_request_id = $1 and consumed_at is null
        and expires_at > now() limit 1`,
    [verificationRequestId],
  );
  return rows.length > 0;
}

/**
 * Whether a live activation SESSION exists for a verification request
 * (admin panel display). A session is live while unconsumed and
 * unexpired — the exact predicate the resend guard in
 * `resendActivationLinkImpl` (`@/lib/admin/review.server`) uses, so
 * the admin panel's Resend button mirrors the server rule. Never
 * returns a token, only a boolean.
 *
 * Deliberately NOT `hasLiveActivationLink`: opening a link consumes
 * the link token and creates the session, so a student sitting on
 * the OTP page has NO live link but a LIVE session. The resend guard
 * refuses while a session is live, so the stranded-application
 * Resend button must use THIS signal — the link signal would show
 * Resend for a student who still has a working OTP page.
 */
export async function hasLiveActivationSession(
  verificationRequestId: string,
  deps: { db?: DbPort } = {},
): Promise<boolean> {
  const db = deps.db ?? (await defaultDb());
  const rows = await db.query(
    `select session_token_hash from activation_sessions
      where verification_request_id = $1 and consumed_at is null
        and expires_at > now() limit 1`,
    [verificationRequestId],
  );
  return rows.length > 0;
}
