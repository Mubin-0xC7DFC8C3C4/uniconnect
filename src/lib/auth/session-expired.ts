/**
 * "Session expired / logged out" notice (BUG 2, 2026-12-07).
 *
 * After logout — or when a route guard finds a visitor unauthenticated —
 * the app redirects to the login page with `?session=expired`, and the
 * login page shows this message. The query flag is the only signal the
 * login page has: a plain visit to `/login` must NOT show it.
 *
 * Pure helpers only (no router import), so they are unit-testable under
 * plain `node --test`. The guards use the href constants with TanStack
 * Router's `redirect({ href })` — `redirect({ to, search })` would need
 * a `validateSearch` schema on the login routes, which the codebase
 * deliberately avoids (see the `?tab=` precedent in
 * `src/routes/admin/index.tsx`, read from `window.location` instead).
 */

/** Shown on the login page after a logout or an unauthenticated redirect. */
export const SESSION_EXPIRED_MESSAGE =
  "Your session has expired or you have been logged out. Please log in again.";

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
 * go: the appropriate login page with the session-expired notice — or
 * null when the restored page is public and needs no redirect. Fail
 * closed: any path that is not explicitly public is treated as
 * protected (a restored 404 is sent to login rather than trusted).
 */
export function loginRedirectForPath(pathname: string): string | null {
  if (PUBLIC_PATHS.has(pathname)) return null;
  if (pathname === "/admin" || pathname.startsWith("/admin/")) {
    return SESSION_EXPIRED_ADMIN_LOGIN_HREF;
  }
  return SESSION_EXPIRED_LOGIN_HREF;
}
