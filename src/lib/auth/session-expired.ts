/**
 * "Session expired" notice (BUG 2, 2026-12-07; notice scope narrowed
 * 2026-12-12).
 *
 * The `?session=expired` flag is shown ONLY when the visitor's session
 * genuinely expired. A deliberate logout redirects to the plain login
 * page (no flag, no notice), and a signed-out visitor who never had a
 * session goes to the plain login page too. The guards and the
 * Back/Forward-cache revalidation choose via `sessionExpired` on the
 * session gate — set when a session credential was presented but no
 * longer resolves to a user (see `verify.server.ts`
 * `presentedSessionCredential`). The query flag is the only signal the
 * login page has: a plain visit to `/login` must NOT show it.
 *
 * Pure helpers only (no router import), so they are unit-testable under
 * plain `node --test`. The guards use the href constants with TanStack
 * Router's `redirect({ href })` — `redirect({ to, search })` would need
 * a `validateSearch` schema on the login routes, which the codebase
 * deliberately avoids (see the `?tab=` precedent in
 * `src/routes/admin/index.tsx`, read from `window.location` instead).
 */

/** Shown on the login page ONLY when the visitor's session genuinely expired. */
export const SESSION_EXPIRED_MESSAGE =
  "Your session has expired. Please log in again.";

const SESSION_EXPIRED_PARAM = "session";
const SESSION_EXPIRED_VALUE = "expired";

/** Student/faculty login with the session-expired notice flag. */
export const SESSION_EXPIRED_LOGIN_HREF = `/login?${SESSION_EXPIRED_PARAM}=${SESSION_EXPIRED_VALUE}`;

/** Admin login with the session-expired notice flag. */
export const SESSION_EXPIRED_ADMIN_LOGIN_HREF = `/admin/login?${SESSION_EXPIRED_PARAM}=${SESSION_EXPIRED_VALUE}`;

/** True when a URL search string carries `?session=expired`. */
export function hasSessionExpiredNotice(search: string): boolean {
  try {
    return (
      new URLSearchParams(search).get(SESSION_EXPIRED_PARAM) === SESSION_EXPIRED_VALUE
    );
  } catch {
    return false;
  }
}

// NOTE (owner directive 2026-12-12): there is deliberately NO
// account-deleted notice. After self-deletion the student lands on
// the plain /login with no message — the login page must never
// reveal account state. A later sign-in attempt with the deleted
// credentials gets only the generic incorrect-credentials error.

/** How a presented-but-unresolved session credential classifies. */
export type PresentedSessionState = "none" | "expired" | "gone";

/**
 * Classify by the session row the presented credential names
 * (owner directive 2026-12-13): no row → `gone` (account
 * deleted/anonymised — deletion revokes every session row — or
 * session revoked); row survives but expiry passed → `expired`
 * (genuine expiry, notice shown); row still live but the session
 * did not resolve (e.g. a tampered signature) → `gone`, the
 * no-disclosure outcome.
 */
export function classifySessionRow(
  row: { expiresAt: unknown } | null,
  now: Date = new Date(),
): Exclude<PresentedSessionState, "none"> {
  if (!row) return "gone";
  const expiry =
    row.expiresAt instanceof Date
      ? row.expiresAt
      : new Date(String(row.expiresAt));
  return expiry.getTime() <= now.getTime() ? "expired" : "gone";
}

/**
 * The raw session token inside a Better Auth session-token cookie
 * value (`token.signature`, possibly URL-encoded), or null when
 * the value names no token.
 */
export function sessionTokenFromCookieValue(
  value: string | null | undefined,
): string | null {
  if (!value || value.trim() === "") return null;
  let decoded = value.trim();
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // Keep the raw value — a malformed encoding simply will not
    // match any session row and classifies as gone.
  }
  const token = decoded.split(".")[0]?.trim();
  return token ? token : null;
}

/** Paths anyone may visit without a session (landing, auth, registration). */
const PUBLIC_PATHS = new Set([
  "/",
  "/login",
  "/admin/login",
  "/register",
  "/faculty/register",
  "/forgot-password",
  "/activate",
  "/verification-success",
  "/registration-submitted",
]);

/**
 * Where a signed-out visitor restored from the Back/Forward cache must
 * go: the appropriate login page — with the session-expired notice ONLY
 * when the session genuinely expired (`sessionExpired`), otherwise the
 * plain login page with no notice (a deliberate logout clears the
 * session cookie, so a restore after logout is never "expired") — or
 * null when the restored page is public and needs no redirect. A
 * presented credential whose session row is gone (`sessionGone` —
 * account deleted/revoked) goes to the plain landing page instead,
 * with no account-state notice (owner directive 2026-12-13). Fail
 * closed: any path that is not explicitly public is treated as
 * protected (a restored 404 is sent to login rather than trusted).
 *
 * The provider's revalidation uses `bfcacheRedirectForPath`
 * (`./gate-redirects.ts`), which also covers signed-in wrong-role
 * restores; this helper remains the signed-out mapping it shares.
 */
export function loginRedirectForPath(
  pathname: string,
  flags: { sessionExpired?: boolean; sessionGone?: boolean } = {},
): string | null {
  if (PUBLIC_PATHS.has(pathname)) return null;
  if (flags.sessionGone) return "/";
  if (pathname === "/admin" || pathname.startsWith("/admin/")) {
    return flags.sessionExpired ? SESSION_EXPIRED_ADMIN_LOGIN_HREF : "/admin/login";
  }
  return flags.sessionExpired ? SESSION_EXPIRED_LOGIN_HREF : "/login";
}
