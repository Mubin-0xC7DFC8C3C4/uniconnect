import {
  SESSION_EXPIRED_ADMIN_LOGIN_HREF,
  SESSION_EXPIRED_LOGIN_HREF,
} from "./session-expired.ts";
import {
  classifyGate,
  type GateDecision,
  type SessionGate,
} from "./session-gate.ts";
import type { FacultyGateDecision } from "../faculty/route-gate.server.ts";

/**
 * Pure mapping from a gate decision to the redirect a route guard
 * throws — the single place where the authorization matrix turns into
 * destinations, so the whole matrix is unit-testable without a
 * session, a database, or the router (see `./gate-redirects.test.ts`).
 *
 * Every function returns the redirect href, or `null` when the
 * decision admits the visitor (the route renders). The route guards
 * (`src/routes/admin/*`, `src/routes/_app.tsx`,
 * `src/routes/faculty/*`) all go through here, so the ten admin
 * routes cannot drift apart again. The Back/Forward-cache
 * revalidation (`./provider.tsx`) uses the same mapping via
 * `bfcacheRedirectForPath`, so a restored page lands exactly where
 * a fresh navigation would.
 *
 * Rules:
 * - Admin area (`/admin/*`): a signed-in non-admin goes to the plain
 *   `/admin/login` — the admin sign-in page detects the live student
 *   session and explains the account has no admin access, with a
 *   sign-out button. A signed-in user is NEVER bounced to the student
 *   `/login` page, and never via `/dashboard` (owner report
 *   2026-12-11: a student hitting /admin was auto-sent to the student
 *   login page). A signed-out visitor goes to the plain `/admin/login`
 *   — the `?session=expired` notice is reserved for a genuinely
 *   expired session (owner directive 2026-12-12).
 * - Student area (`/_app/*`): a signed-in non-active student goes to
 *   the plain `/login`, where the login page signs the stale session
 *   out and shows the specific denial; a signed-in wrong-role user
 *   with no student profile (for example, a faculty session in the
 *   browser's single session cookie) goes to the plain landing page
 *   `/`, never sign-up (owner report 2026-12-16); an admin (who is
 *   not also an
 *   active student) goes to the landing page `/` — admins are never
 *   admitted to a student portal, and a wrong-role session on a
 *   protected page lands on `/`, never on another area's dashboard
 *   (owner directive 2026-12-13).
 * - Faculty area (`/faculty/*`): a signed-in admin with no faculty
 *   profile goes to the landing page `/` (2026-12-13 — refreshing a
 *   faculty page while the browser holds an admin session must not
 *   land in the admin area); a signed-in wrong-role user with no
 *   faculty profile (for example, a student session) likewise goes
 *   to the plain landing page `/`, never sign-up; anyone else
 *   unauthenticated goes to the plain `/login`.
 * - The `?session=expired` notice appears ONLY when the visitor's
 *   session genuinely expired (`sessionExpired` — the session row
 *   survives, only its expiry passed). A visitor who never signed
 *   in, or who deliberately signed out (which clears the session
 *   cookie), gets the plain login page with no notice (owner
 *   directive 2026-12-12).
 * - A presented credential whose session row is gone
 *   (`sessionGone` — the account was deleted/anonymised or the
 *   session revoked) sends every protected area to the plain
 *   landing page `/`, with no notice revealing account state
 *   (owner directive 2026-12-13: refresh or Back after deletion
 *   goes straight to the landing page).
 * - Fail closed: a decision an area never produces still redirects
 *   to that area's login page instead of admitting the visitor.
 */

/** Session-notice flags the redirect mappers read off the gate. */
export interface SessionNoticeFlags {
  sessionExpired?: boolean;
  sessionGone?: boolean;
}

/** Admin area (`/admin/*`): `classifyGate(gate, "admin")` -> href. */
export function adminAreaRedirect(
  decision: GateDecision,
  flags: SessionNoticeFlags = {},
): string | null {
  if (decision === "allow") return null;
  if (decision === "admin-login") return "/admin/login";
  if (flags.sessionGone) return "/";
  return flags.sessionExpired ? SESSION_EXPIRED_ADMIN_LOGIN_HREF : "/admin/login";
}

/** Student area (`/_app/*`): `classifyGate(gate, "student")` -> href. */
export function studentAreaRedirect(
  decision: GateDecision,
  flags: SessionNoticeFlags = {},
): string | null {
  if (decision === "allow") return null;
  if (decision === "wrong-role") return "/";
  if (decision === "admin") return "/";
  if (flags.sessionGone) return "/";
  return flags.sessionExpired ? SESSION_EXPIRED_LOGIN_HREF : "/login";
}

/** Faculty area (`/faculty/*`): `classifyFacultyGate(...)` -> href. */
export function facultyAreaRedirect(
  decision: FacultyGateDecision,
  flags: SessionNoticeFlags = {},
): string | null {
  if (decision === "allow") return null;
  if (decision === "admin") return "/";
  if (decision === "wrong-role") return "/";
  if (flags.sessionGone) return "/";
  return flags.sessionExpired ? SESSION_EXPIRED_LOGIN_HREF : "/login";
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

/** Student-area route paths (`src/routes/_app/*`). */
const STUDENT_PATHS = new Set([
  "/dashboard",
  "/routine",
  "/results",
  "/courses",
  "/academics",
  "/attendance",
  "/events",
  "/notices",
  "/notifications",
  "/profile",
  "/settings",
]);

/**
 * Where a page restored from the Back/Forward cache must go, given
 * the freshly resolved gate — the SAME destinations the route
 * guards throw on a fresh navigation, so Back behaves like
 * refresh (owner directive 2026-12-13):
 * - public page → stay (null);
 * - admin area → `adminAreaRedirect` (a signed-in non-admin still
 *   gets the no-admin-access explanation on `/admin/login`);
 * - faculty area → `facultyAreaRedirect` (needs the faculty
 *   decision; an admin session restored onto a faculty page goes
 *   to the landing page, not the admin dashboard);
 * - student area → `studentAreaRedirect`;
 * - any other (unknown) path fails closed to the login mapping
 *   for a signed-out restore — a restored 404 is never trusted —
 *   with a gone session still landing on `/` and only genuine
 *   expiry showing the notice; a signed-in restore stays (the
 *   guards re-check on the next navigation).
 * A live session admitted by the area's guard means the restore
 * is legitimate: stay, authenticated Back navigation keeps
 * working exactly as before.
 */
export function bfcacheRedirectForPath(
  pathname: string,
  gate: SessionGate,
  facultyDecision?: FacultyGateDecision,
): string | null {
  if (PUBLIC_PATHS.has(pathname)) return null;
  if (pathname === "/admin" || pathname.startsWith("/admin/")) {
    return adminAreaRedirect(classifyGate(gate, "admin"), gate);
  }
  if (pathname === "/faculty" || pathname.startsWith("/faculty/")) {
    // Without a faculty decision we cannot admit the restore:
    // fail closed through the faculty mapping's login outcome.
    return facultyAreaRedirect(facultyDecision ?? "login", gate);
  }
  if (STUDENT_PATHS.has(pathname)) {
    return studentAreaRedirect(classifyGate(gate, "student"), gate);
  }
  if (gate.signedIn) return null;
  if (gate.sessionGone) return "/";
  return gate.sessionExpired ? SESSION_EXPIRED_LOGIN_HREF : "/login";
}
