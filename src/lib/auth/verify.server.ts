import { getRequest } from "@tanstack/react-start/server";
import { gateIdentityEnabled } from "./gate-identity.server";
import { auth, authConfigured, SESSION_TOKEN_COOKIE } from "./server";
import {
  classifySessionRow,
  sessionTokenFromCookieValue,
  type PresentedSessionState,
} from "./session-expired.ts";

/**
 * Server-side session resolution (server-only).
 *
 * Because this app runs its OWN Better Auth at same-origin `/api/auth/*`, the
 * session cookie is sent with every request to this app — server functions AND
 * SSR loaders included. So we resolve the user straight from the request cookies
 * via `auth.api.getSession` (no client-minted JWT needed). Never trust a
 * client-supplied user id — only the result of this verification.
 */

/** True when a real database is configured server-side. */
const databaseConfigured = Boolean(process.env.DATABASE_URL?.trim());

/** Re-export so callers can branch on it without importing `server.ts`. */
export { authConfigured };

if (databaseConfigured && !authConfigured) {
  console.error(
    "[auth] DATABASE_URL is set but auth is disabled (VITE_AUTH_ENABLED=false) " +
      "— requireUserId() will reject every request (fail closed) rather than " +
      "share one dev user on a real database.",
  );
}

/** Dev fallback user id, used only when auth is disabled (VITE_AUTH_ENABLED=false). */
export const DEV_USER_ID = "dev-user";

/**
 * Thrown by `requireUserId` when the caller has no valid session. Carries
 * `status: 401`; the message is a stable contract — match
 * `err.message === "Unauthorized"` client-side to send the visitor to sign-in.
 */
export class UnauthorizedError extends Error {
  readonly status = 401;
  constructor() {
    super("Unauthorized");
    this.name = "UnauthorizedError";
  }
}

export type VerifiedUser = { id: string; email: string | null };

/**
 * Resolve the signed-in user from the current request, or `null` when auth isn't
 * configured / nobody is signed in. Safe to call from server functions and SSR
 * loaders.
 *
 * `bearerToken` is for the LIVE PREVIEW: the app runs in a partitioned iframe
 * whose cookies don't reach the server, so `authMiddleware` forwards the session
 * as a bearer token, which we present as `Authorization: Bearer …` (the `bearer`
 * plugin resolves it). When deployed no token is passed and the cookie is used.
 */
export async function getSessionUser(
  bearerToken?: string,
): Promise<VerifiedUser | null> {
  if (!authConfigured && !gateIdentityEnabled()) return null;
  const request = getRequest();
  if (!request) return null;
  let headers = request.headers;
  if (bearerToken) {
    headers = new Headers(request.headers);
    headers.set("Authorization", `Bearer ${bearerToken}`);
  }
  const session = await auth.api.getSession({ headers });
  if (!session?.user) return null;
  return { id: session.user.id, email: session.user.email ?? null };
}

/**
 * True when the current request presented a session credential — the
 * Better Auth session-token cookie (non-empty value) or a bearer token
 * (live preview) — regardless of whether it still resolves to a user.
 *
 * This is how the session gate tells a genuinely expired session
 * (credential presented but invalid: the browser still sends the
 * cookie after the 7-day session lapsed, or after the session row was
 * revoked) from "never signed in / deliberately signed out" (no
 * credential at all — a logout clears the cookie server-side, so a
 * logged-out visitor presents nothing). Only the former may show the
 * "session expired" notice (owner directive 2026-12-12); the latter
 * goes to the plain login page. The `session_data` cache cookie is
 * deliberately NOT consulted: it is only a cache, and its presence
 * says nothing about a live session.
 */
export function presentedSessionCredential(bearerToken?: string): boolean {
  return presentedSessionToken(bearerToken) !== null;
}

/**
 * The raw session token the current request presented, or null when
 * it presented none. The cookie value is Better Auth's signed
 * `token.signature` pair — only the token part names the session
 * row. A bearer token (live preview) is the raw token already.
 */
export function presentedSessionToken(bearerToken?: string): string | null {
  const raw =
    bearerToken && bearerToken.trim() !== ""
      ? bearerToken.trim()
      : (() => {
          const request = getRequest();
          if (!request) return null;
          const cookieHeader = request.headers.get("cookie") ?? "";
          for (const pair of cookieHeader.split(";")) {
            const trimmed = pair.trim();
            if (!trimmed.startsWith(`${SESSION_TOKEN_COOKIE}=`)) continue;
            const value = trimmed.slice(SESSION_TOKEN_COOKIE.length + 1).trim();
            if (value !== "") return value;
          }
          return null;
        })();
  return sessionTokenFromCookieValue(raw);
}

/**
 * Classify a presented session credential by its session row
 * (owner directive 2026-12-13):
 * - no credential presented → `none` (never signed in, or a
 *   deliberate logout cleared the cookie — plain login page);
 * - the session row still exists but its expiry passed → `expired`
 *   (the account exists; the "session expired" notice is shown);
 * - no session row → `gone` (the account was deleted/anonymised —
 *   deletion revokes every session row — or the session was
 *   revoked; protected pages go to the plain landing page, with no
 *   notice revealing account state).
 *
 * Must run BEFORE `auth.api.getSession`: resolving an expired
 * session may clean its row up, which would erase the evidence
 * that distinguishes expiry from deletion. A lookup failure falls
 * back to `expired` — the pre-2026-12-13 behaviour for any
 * presented-but-unresolved credential.
 */
export async function classifyPresentedSession(
  bearerToken: string | undefined,
  query: (
    text: string,
    params: unknown[],
  ) => Promise<Record<string, unknown>[]>,
  now: Date = new Date(),
): Promise<PresentedSessionState> {
  const token = presentedSessionToken(bearerToken);
  if (!token) return "none";
  try {
    const rows = await query(
      `select "expiresAt" from "session" where "token" = $1 limit 1`,
      [token],
    );
    return classifySessionRow(rows[0] ? { expiresAt: rows[0].expiresAt } : null, now);
  } catch {
    return "expired";
  }
}

/**
 * Resolve the current user id for a server function, or throw when unauthorized.
 * Prefer `authMiddleware` (`./middleware`), which calls this for you.
 * - Auth enabled -> the verified session user id; throws
 *   `UnauthorizedError` when signed out. Works in the sandbox preview too
 *   (real email/password sign-in; the Grok broker client was removed
 *   2026-11-28 — see `docs/GROK_REMOVAL.md`).
 * - Auth disabled (`VITE_AUTH_ENABLED=false`) + `DATABASE_URL` set -> throw (fail
 *   closed): one shared dev user on a real database would let every visitor
 *   read/write everyone's rows.
 * - Auth disabled + no database -> the shared dev user id.
 */
export async function requireUserId(bearerToken?: string): Promise<string> {
  if (!authConfigured && !gateIdentityEnabled()) {
    if (databaseConfigured) {
      throw new Error(
        "Auth is disabled (VITE_AUTH_ENABLED=false) but DATABASE_URL is set — " +
          "refusing to fall back to the shared dev user against a real database.",
      );
    }
    return DEV_USER_ID;
  }
  const user = await getSessionUser(bearerToken);
  if (!user) throw new UnauthorizedError();
  return user.id;
}
