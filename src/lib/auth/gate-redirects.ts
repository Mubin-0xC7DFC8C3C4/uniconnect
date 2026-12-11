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
 *   login page). A signed-out visitor (or dev mode without the
 *   opt-in, or auth misconfigured) goes to `/admin/login` with the
 *   session-expired notice — the established behaviour for an
 *   unauthenticated visitor.
 * - Student area (`/_app/*`): a signed-in non-active student goes to
 *   `/login` with the session-expired notice, where the login page
 *   signs the stale session out and shows the specific denial; a
 *   signed-in user with no student profile goes to `/register`; an
 *   admin (who is not also an active student) goes back to `/admin` —
 *   admins are never admitted to a student portal.
 * - Faculty area (`/faculty/*`): a signed-in admin with no faculty
 *   profile goes to `/admin`; a signed-in user with no faculty
 *   profile goes to `/faculty/register` (where they apply); anyone
 *   else unauthenticated goes to `/login` with the session-expired
 *   notice.
 * - Fail closed: a decision an area never produces still redirects
 *   to that area's login page instead of admitting the visitor.
 */

/** Admin area (`/admin/*`): `classifyGate(gate, "admin")` -> href. */
export function adminAreaRedirect(decision: GateDecision): string | null {
  if (decision === "allow") return null;
  if (decision === "admin-login") return "/admin/login";
  return SESSION_EXPIRED_ADMIN_LOGIN_HREF;
}

/** Student area (`/_app/*`): `classifyGate(gate, "student")` -> href. */
export function studentAreaRedirect(decision: GateDecision): string | null {
  if (decision === "allow") return null;
  if (decision === "register") return "/register";
  if (decision === "admin") return "/admin";
  return SESSION_EXPIRED_LOGIN_HREF;
}

/** Faculty area (`/faculty/*`): `classifyFacultyGate(...)` -> href. */
export function facultyAreaRedirect(decision: FacultyGateDecision): string | null {
  if (decision === "allow") return null;
  if (decision === "admin") return "/admin";
  if (decision === "register") return "/faculty/register";
  return SESSION_EXPIRED_LOGIN_HREF;
}
