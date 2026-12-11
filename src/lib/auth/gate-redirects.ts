import {
  SESSION_EXPIRED_ADMIN_LOGIN_HREF,
  SESSION_EXPIRED_LOGIN_HREF,
} from "./session-expired.ts";
import type { GateDecision } from "./session-gate.ts";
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
 * routes cannot drift apart again.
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
 *   out and shows the specific denial; a signed-in user with no
 *   student profile goes to `/register`; an admin (who is not also an
 *   active student) goes back to `/admin` — admins are never admitted
 *   to a student portal.
 * - Faculty area (`/faculty/*`): a signed-in admin with no faculty
 *   profile goes to `/admin`; a signed-in user with no faculty
 *   profile goes to `/faculty/register` (where they apply); anyone
 *   else unauthenticated goes to the plain `/login`.
 * - The `?session=expired` notice appears ONLY when the visitor's
 *   session genuinely expired (`sessionExpired` — the gate reports
 *   it when a session credential was presented but no longer
 *   resolves). A visitor who never signed in, or who deliberately
 *   signed out (which clears the session cookie), gets the plain
 *   login page with no notice (owner directive 2026-12-12).
 * - Fail closed: a decision an area never produces still redirects
 *   to that area's login page instead of admitting the visitor.
 */

/** Admin area (`/admin/*`): `classifyGate(gate, "admin")` -> href. */
export function adminAreaRedirect(
  decision: GateDecision,
  sessionExpired = false,
): string | null {
  if (decision === "allow") return null;
  if (decision === "admin-login") return "/admin/login";
  return sessionExpired ? SESSION_EXPIRED_ADMIN_LOGIN_HREF : "/admin/login";
}

/** Student area (`/_app/*`): `classifyGate(gate, "student")` -> href. */
export function studentAreaRedirect(
  decision: GateDecision,
  sessionExpired = false,
): string | null {
  if (decision === "allow") return null;
  if (decision === "register") return "/register";
  if (decision === "admin") return "/admin";
  return sessionExpired ? SESSION_EXPIRED_LOGIN_HREF : "/login";
}

/** Faculty area (`/faculty/*`): `classifyFacultyGate(...)` -> href. */
export function facultyAreaRedirect(
  decision: FacultyGateDecision,
  sessionExpired = false,
): string | null {
  if (decision === "allow") return null;
  if (decision === "admin") return "/admin";
  if (decision === "register") return "/faculty/register";
  return sessionExpired ? SESSION_EXPIRED_LOGIN_HREF : "/login";
}
