/**
 * Faculty route gate (server-only, Phase 2 Stage B).
 *
 * Faculty pages (`/faculty/*`) need a server-side guard — the
 * `FacultyGate` component inside the pages is defence in depth, not
 * the gate. The host `classifyGate` (`../auth/session-gate`) only
 * knows the `student` / `admin` areas, and a faculty member has no
 * `student_profiles` row, so a faculty-aware decision is needed here.
 *
 * The pure `classifyFacultyGate` is unit-testable without a session
 * or a database (see `./route-gate.test.ts`). `getFacultyGateImpl`
 * resolves the live session via `getSessionGateImpl` (dynamically
 * imported — its extensionless import graph is not loadable under
 * plain `node --test`, the same pre-existing limitation as
 * `../auth/server.ts`) and reads the faculty status from both profile
 * tables (`fac_faculty_profiles` + `faculty_profiles`, like
 * `UniConnectAuthAdapter`).
 *
 * Rules:
 * - dev mode (auth off + no DATABASE_URL): allow, like the student
 *   area — the pages + `FacultyGate` handle the states. The admin
 *   area is never opened this way (that rule lives in `classifyGate`).
 * - auth misconfigured / signed out -> `login` (`/login`).
 * - APPROVED faculty -> `allow` (even when the user is also an admin).
 * - faculty profile in any other state (PENDING / REJECTED /
 *   SUSPENDED) -> `allow` — `FacultyGate` shows the exact state
 *   ("Awaiting approval", "Account suspended"). A suspended faculty
 *   member can sign in (email already verified) and must see why
 *   their tools are locked, not a redirect loop.
 * - signed-in admin with no faculty profile -> `admin` (the
 *   redirect mapper sends them to the landing page `/` — admins
 *   must not enter faculty tools as faculty, and a wrong-role
 *   session never lands on another area's dashboard).
 * - signed-in, no faculty profile, not admin -> `wrong-role`
 *   (the redirect mapper sends them to the plain landing page `/`,
 *   never sign-up — owner report 2026-12-16).
 */
import type { SessionGate } from "../auth/session-gate.ts";

export type FacultyStatus = "PENDING" | "APPROVED" | "REJECTED" | "SUSPENDED";

export type FacultyGateDecision = "allow" | "login" | "admin" | "wrong-role";

export type FacultyGateInput = {
  devMode: boolean;
  signedIn: boolean;
  isAdmin: boolean;
  authMisconfigured?: boolean;
  /** `fac_faculty_profiles` / `faculty_profiles` approval status, or null when the user has no faculty profile. */
  facultyStatus: FacultyStatus | null;
};

/** Pure faculty gate decision — the whole guard, minus session + DB resolution. */
export function classifyFacultyGate(input: FacultyGateInput): FacultyGateDecision {
  if (input.devMode) return "allow";
  if (input.authMisconfigured) return "login";
  if (!input.signedIn) return "login";
  if (input.facultyStatus !== null) return "allow";
  if (input.isAdmin) return "admin";
  return "wrong-role";
}

/**
 * Resolve a visitor's faculty status from both profile tables
 * (APPROVED in either counts, like `UniConnectAuthAdapter`). The
 * `fac_` table wins when both exist (it is the registration table).
 * Testable with an injected SQL provider; production passes `getSql()`.
 */
export async function resolveFacultyStatus(
  userId: string,
  sqlProvider: () => Promise<import("../db.ts").Sql>,
): Promise<FacultyStatus | null> {
  const sql = await sqlProvider();
  // Live-row rule (P-10 / 0029): prefer the live row
  // (PENDING/APPROVED/SUSPENDED) over a REJECTED historical row; when
  // no live row exists, the newest row still reports its status.
  const rows = await sql.query<{ approval_status: string }>(
    `(select approval_status from fac_faculty_profiles where user_id = $1
       order by (approval_status in ('PENDING', 'APPROVED', 'SUSPENDED')) desc,
                created_at desc, id desc limit 1)
     union all
     (select approval_status from faculty_profiles where user_id = $1 limit 1)`,
    [userId],
  );
  const statuses = rows
    .map((r) => r.approval_status)
    .filter(
      (s): s is FacultyStatus =>
        s === "APPROVED" || s === "PENDING" || s === "REJECTED" || s === "SUSPENDED",
    );
  // APPROVED in EITHER table counts (same rule as UniConnectAuthAdapter).
  if (statuses.includes("APPROVED")) return "APPROVED";
  return statuses[0] ?? null;
}

export type FacultyGateResult = {
  decision: FacultyGateDecision;
  /** The resolved session gate (for debugging / logging only). */
  gate: SessionGate;
  facultyStatus: FacultyStatus | null;
};

/** Resolve the current visitor to a faculty gate decision (live session + DB). */
export async function getFacultyGateImpl(bearerToken?: string): Promise<FacultyGateResult> {
  // Dynamic imports: `../auth/session.server` has an extensionless
  // import graph that plain `node --test` cannot load (same
  // pre-existing limitation documented in `./adapters.ts` for
  // `../auth/server.ts`). The dynamic import runs only when a real
  // route guard executes, and resolves normally under Vite.
  const { getSessionGateImpl } = await import("../auth/session.server.ts");
  const gate = await getSessionGateImpl(bearerToken);
  let facultyStatus: FacultyStatus | null = null;
  if (gate.signedIn && gate.userId) {
    const { getSql } = await import("../db.ts");
    facultyStatus = await resolveFacultyStatus(gate.userId, async () => getSql());
  }
  return {
    decision: classifyFacultyGate({
      devMode: gate.devMode,
      signedIn: gate.signedIn,
      isAdmin: gate.isAdmin,
      authMisconfigured: gate.authMisconfigured,
      facultyStatus,
    }),
    gate,
    facultyStatus,
  };
}
