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

/** Shown on the login page ONLY after a student deleted their own account. */
export const ACCOUNT_DELETED_MESSAGE =
  "Your account has been deleted. You can sign up again with the same email and student ID.";

const ACCOUNT_DELETED_PARAM = "deleted";
const ACCOUNT_DELETED_VALUE = "1";

/** Student login with the account-deleted notice flag (after self-deletion). */
export const ACCOUNT_DELETED_LOGIN_HREF = `/login?${ACCOUNT_DELETED_PARAM}=${ACCOUNT_DELETED_VALUE}`;

/** True when a URL search string carries `?deleted=1`. */
export function hasAccountDeletedNotice(search: string): boolean {
  try {
    return new URLSearchParams(search).get(ACCOUNT_DELETED_PARAM) === ACCOUNT_DELETED_VALUE;
  } catch {
    return false;
  }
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
 * null when the restored page is public and needs no redirect. Fail
 * closed: any path that is not explicitly public is treated as
 * protected (a restored 404 is sent to login rather than trusted).
 */
export function loginRedirectForPath(
  pathname: string,
  sessionExpired = false,
): string | null {
  if (PUBLIC_PATHS.has(pathname)) return null;
  if (pathname === "/admin" || pathname.startsWith("/admin/")) {
    return sessionExpired ? SESSION_EXPIRED_ADMIN_LOGIN_HREF : "/admin/login";
  }
  return sessionExpired ? SESSION_EXPIRED_LOGIN_HREF : "/login";
}
