/**
 * Server-side session + role/status check (server-only).
 *
 * `getSessionGateImpl()` resolves the current visitor to a `SessionGate`
 * (see `./session-gate.ts` for the decision rules): the verified Better
 * Auth session user (never a client-supplied id), their
 * `student_profiles.status`, and whether they hold an `admin_roles` row.
 *
 * Modes:
 * - Auth disabled (`VITE_AUTH_ENABLED=false`) + no `DATABASE_URL`: dev
 *   mode — the shared dev user, `studentStatus: "active"`, gates allow.
 *   This is what keeps the demo pages rendering with auth off. The admin
 *   area is NOT opened by dev mode alone: it additionally requires the
 *   explicit opt-in `VITE_DEV_ADMIN=true` (default off — see
 *   `devAdminAllowed` below). Any deployment with `DATABASE_URL` unset
 *   must not be public: dev mode serves the shared dev user with no
 *   authentication at all, so it is for local development only.
 * - Auth disabled + `DATABASE_URL` set: fail closed — signed out, so no
 *   route ever shares one dev user on a real database (mirrors
 *   `verify.server.ts`).
 * - Auth on: the real session. A signed-in user with no student profile
 *   gets `studentStatus: null` (the student-route gate treats that as
 *   wrong-role and sends them to the plain landing page, never
 *   sign-up); an admin without a student profile is still an admin
 *   on `/admin` and may look around `/_app` (admins are not students).
 */
import { getSql } from "../db";
import { env } from "../env.server";
import { gateIdentityEnabled } from "./gate-identity.server";
import {
  authConfigured,
  classifyPresentedSession,
  getSessionUser,
  presentedSessionCredential,
} from "./verify.server";
import type { SessionGate } from "./session-gate";

export type { SessionGate } from "./session-gate";

/** Dev fallback user id — the same id `verify.server.ts` uses server-side. */
export const DEV_USER_ID = "dev-user";

export async function getSessionGateImpl(
  bearerToken?: string,
): Promise<SessionGate> {
  const authOn = authConfigured || gateIdentityEnabled();
  const databaseConfigured = Boolean(process.env.DATABASE_URL?.trim());

  if (!authOn) {
    if (databaseConfigured) {
      console.error(
        "[auth] DATABASE_URL is set but auth is disabled (VITE_AUTH_ENABLED=false) " +
          "— session gate denies every request (fail closed).",
      );
      return {
        mode: "live",
        devMode: false,
        signedIn: false,
        userId: null,
        studentStatus: null,
        isAdmin: false,
        authMisconfigured: true,
      };
    }
    // Dev mode. The admin area is NOT opened by devMode alone — it
    // additionally requires the explicit opt-in `VITE_DEV_ADMIN=true`
    // (default off). Without the flag, `classifyGate` redirects dev-mode
    // admin requests to /login. Any deployment with DATABASE_URL unset
    // must not be public: dev mode serves the shared dev user with no
    // authentication at all, so it is for local development only.
    return {
      mode: "dev",
      devMode: true,
      devAdminAllowed: env("VITE_DEV_ADMIN") === "true",
      signedIn: true,
      userId: DEV_USER_ID,
      studentStatus: "active",
      isAdmin: false,
    };
  }

  // Classify the presented credential BEFORE resolving the session:
  // resolving an expired session may clean its row up, erasing the
  // evidence that distinguishes genuine expiry (row survives, expiry
  // passed → expired notice) from a deleted/revoked account (row
  // gone → plain landing page, owner directive 2026-12-13). The
  // gate-identity preview materialises its own session, so its
  // credential is never a session row — skip classification there.
  const presentedState =
    !gateIdentityEnabled() && presentedSessionCredential(bearerToken)
      ? await classifyPresentedSession(bearerToken, async (text, params) => {
          const sql = await getSql();
          return sql.query(text, params);
        })
      : null;

  const user = await getSessionUser(bearerToken);
  if (!user) {
    return {
      mode: "live",
      devMode: false,
      signedIn: false,
      userId: null,
      studentStatus: null,
      isAdmin: false,
      // Genuine expiry only: the session row still exists but its
      // expiry passed. No credential at all means never signed in —
      // or deliberately signed out, which clears the cookie — so
      // the "session expired" notice must NOT be shown (owner
      // directive 2026-12-12). A presented credential whose row is
      // gone means the account was deleted or the session revoked:
      // `sessionGone` sends protected pages to the plain landing
      // page with no account-state notice (2026-12-13). The
      // redirect mappers choose the destination from these flags.
      sessionExpired:
        presentedState === "expired" ||
        // Preview gate identity: no session row to classify, keep
        // the historical presented-credential behaviour.
        (presentedState === null &&
          gateIdentityEnabled() &&
          presentedSessionCredential(bearerToken)),
      sessionGone: presentedState === "gone",
    };
  }

  const sql = await getSql();
  const [profileRows, adminRows, requestRows] = await Promise.all([
    sql.query<{ status: string }>(
      `select status from student_profiles where user_id = $1 limit 1`,
      [user.id],
    ),
    sql.query<{ user_id: string }>(
      `select user_id from admin_roles where user_id = $1 and role = 'platform_admin' limit 1`,
      [user.id],
    ),
    sql.query<{ status: string }>(
      `select status from verification_requests
        where user_id = $1 order by submitted_at desc limit 1`,
      [user.id],
    ),
  ]);
  return {
    mode: "live",
    devMode: false,
    signedIn: true,
    userId: user.id,
    studentStatus: profileRows[0] ? String(profileRows[0].status) : null,
    requestStatus: requestRows[0] ? String(requestRows[0].status) : null,
    isAdmin: adminRows.length > 0,
  };
}
