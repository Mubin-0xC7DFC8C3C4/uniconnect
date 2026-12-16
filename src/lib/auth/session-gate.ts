/**
 * Pure route-gate decisions (dependency-free).
 *
 * `SessionGate` is what the server resolves for the current visitor (see
 * `./session.server.ts`); `classifyGate` turns it into the single decision
 * a route's `beforeLoad` acts on. Pure so the matrix is unit-testable
 * without a session, a database, or the router.
 *
 * Rules:
 * - dev mode (auth disabled AND no DATABASE_URL): the student/demo pages
 *   render exactly as before, with the shared dev user — but the admin
 *   area is NEVER opened on devMode alone. It additionally requires the
 *   explicit opt-in `VITE_DEV_ADMIN=true` (default off, resolved
 *   server-side in `./session.server.ts` into `devAdminAllowed`); without
 *   it a dev-mode admin request redirects to `/login`. A deployment with
 *   DATABASE_URL unset must not be public: dev mode serves the shared dev
 *   user with no authentication at all, so it is for local development
 *   only.
 * - auth misconfigured (auth disabled BUT a DATABASE_URL is set): deny —
 *   fail closed, never share one dev user on a real database.
 * - signed out -> `/login`.
 * - student routes (`/_app/*`): a student needs profile status
 *   `active`. `pending_review` / `rejected` / `suspended` -> `/login`
 *   (registration-workflow redesign, 2026-11-29: the `/verification`
 *   page was removed; a signed-in non-active student is sent back to
 *   sign in, and sign-in itself is denied for any user whose email is
 *   not verified — `requireEmailVerification: true` — so a stale
 *   session is the only way to reach this branch, and the login page
 *   signs it out with a specific message); signed in but no student
 *   profile at all (for example, the browser's one session cookie now
 *   holds a faculty login) -> `wrong-role`, which the redirect mapper
 *   sends to the plain landing page `/`, never sign-up (owner report
 *   2026-12-16). An admin
 *   is NOT admitted to the student area at all: admins must not open or
 *   navigate to any student's personal portal/dashboard, and must not
 *   impersonate students. An admin hitting a student route gets the
 *   "admin" decision, which the redirect mapper sends to the landing
 *   page `/` (owner directive 2026-12-13: a wrong-role session on a
 *   protected page lands on `/`, never on another area's dashboard). The one exception is an admin who is ALSO an
 *   active student (impossible through registration — it has no role
 *   field — and the bootstrap refuses to promote an existing student);
 *   such a user is admitted as a student.
 * - admin route (`/admin`): needs a verified session AND an `admin_roles`
 *   row. A signed-in non-admin goes to `/admin/login` — the dedicated
 *   admin sign-in page, which detects the live student session and
 *   explains that the account has no admin access, with a sign-out
 *   button — and NEVER to the student `/login` page (a signed-in user
 *   must not be bounced to a sign-in page; the old `"dashboard"`
 *   decision did exactly that, via `/dashboard` re-gating them to
 *   `/login`). A signed-out visitor goes to `/admin/login` too (with
 *   the session-expired notice).
 */
export type SessionGate = {
  /** `dev` = auth off + no database (demo); `live` = everything else. */
  mode: "dev" | "live";
  /** True only in dev mode — the one case where the gate allows without a session. */
  devMode: boolean;
  /**
   * True only when the deployer explicitly opted the dev-mode admin shell
   * in with `VITE_DEV_ADMIN=true` (server-resolved, default off). The
   * admin area requires this AND `devMode`; devMode alone never opens it.
   */
  devAdminAllowed?: boolean;
  signedIn: boolean;
  userId: string | null;
  /** `student_profiles.status`, or null when the user has no student profile. */
  studentStatus: string | null;
  /**
   * The latest `verification_requests.status` for the user, or null when
   * there is no request. The login page uses it to show the precise
   * denial for an authenticated (stale-session) user — a signed-out
   * visitor is never told the specific state (status oracle, SEC-29).
   */
  requestStatus?: string | null;
  /** True when the user holds an `admin_roles` row. */
  isAdmin: boolean;
  /**
   * True when auth is on, the visitor is NOT signed in, but a session
   * credential was still presented (the session-token cookie was sent
   * with a non-empty value, or a bearer token was forwarded) and the
   * session row it names still exists but has expired — the session
   * genuinely expired while the account exists. False/absent when no
   * credential was presented at all: never signed in, or deliberately
   * signed out (logout clears the cookie), so the "session expired"
   * notice must NOT be shown (owner directive 2026-12-12). The
   * redirect mappers use it to choose between the plain login page
   * and the `?session=expired` notice.
   */
  sessionExpired?: boolean;
  /**
   * True when a session credential was presented but the session row
   * it names no longer exists — the account was deleted/anonymised
   * (deletion revokes every session row) or the session was revoked.
   * A protected page refreshed or restored in this state goes
   * straight to the landing page, plain, with no notice that could
   * reveal account state (owner directive 2026-12-13). Distinct
   * from `sessionExpired`: there the row survives, only its expiry
   * passed, and the expired notice is shown.
   */
  sessionGone?: boolean;
  /** True when auth is disabled while a real database is configured. */
  authMisconfigured?: boolean;
};

export type GateArea = "student" | "admin";

export type GateDecision =
  | "allow"
  | "login"
  | "wrong-role"
  | "admin-login"
  | "admin";

export function classifyGate(gate: SessionGate, area: GateArea): GateDecision {
  if (gate.devMode) {
    // Dev mode alone never opens the admin area: the demo admin shell
    // would otherwise be reachable by anyone on any deployment running
    // with auth off and no DATABASE_URL. It additionally requires the
    // explicit opt-in `VITE_DEV_ADMIN=true` (default off). Without the
    // flag a dev-mode admin request redirects to /login, like a
    // signed-out visitor. (Any deployment with DATABASE_URL unset must
    // not be public — dev mode serves the shared dev user with no
    // authentication, so it is for local development only.)
    if (area === "admin") return gate.devAdminAllowed ? "allow" : "login";
    return "allow";
  }
  if (gate.authMisconfigured) return "login";
  if (!gate.signedIn) return "login";
  if (area === "admin") {
    // A signed-in non-admin goes to `/admin/login` (the "admin-login"
    // decision), where the admin sign-in page detects the live session
    // and explains the account has no admin access — never to the
    // student `/login` page, and never via `/dashboard`: a signed-in
    // user must not be bounced to a sign-in page (owner report
    // 2026-12-11: a student hitting /admin was auto-sent to the
    // student login page).
    return gate.isAdmin ? "allow" : "admin-login";
  }
  // Student area: an admin is NOT admitted. Admins must not open or
  // navigate to any student's personal portal/dashboard, and must not
  // impersonate students — the redirect mapper sends the admin to
  // the landing page. (An admin who
  // is also an active student is admitted as a student; that combination
  // cannot arise through registration or bootstrap.)
  if (gate.isAdmin && gate.studentStatus !== "active") return "admin";
  if (gate.studentStatus === "active") return "allow";
  if (gate.studentStatus === null) return "wrong-role";
  // A signed-in non-active student: there is no verification page any
  // more (removed 2026-11-29), and sign-in itself is denied for
  // unverified users — so this branch is only reachable with a stale
  // session. The route sends them to `/login`, where the login page
  // signs the stale session out and shows the specific denial.
  return "login";
}
