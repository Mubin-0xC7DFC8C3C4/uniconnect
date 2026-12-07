import type { FacultyStatus } from "@/lib/faculty/route-gate.server";

/**
 * Post-sign-in destination decision for the shared student/faculty
 * `/login` page (`src/pages/login-page.tsx` — used by both its `onSubmit`
 * and its mount effect, which previously duplicated this logic inline
 * and diverged).
 *
 * The decision is pure so it can be regression-tested without a browser:
 * - `"dashboard"` — student dashboard (`/dashboard`).
 * - `"faculty-dashboard"` — faculty portal (`/faculty/dashboard`).
 * - `"register"` — unified sign-up page (`/register`).
 * - `"sign-out-admin"` — revoke the just-minted session and tell the
 *   visitor admins sign in at `/admin/login`.
 * - `"sign-out-denial"` — revoke the session and show the specific
 *   denial for the account's standing.
 */
export type PostLoginDecision =
  | "dashboard"
  | "faculty-dashboard"
  | "register"
  | "sign-out-admin"
  | "sign-out-denial";

export function resolvePostLoginDecision(input: {
  signedIn: boolean;
  devMode: boolean;
  studentStatus: string | null;
  isAdmin: boolean;
  facultyStatus: FacultyStatus | null;
}): PostLoginDecision {
  // The mount effect never calls this with signedIn=false (it clears the
  // store flag and returns first); onSubmit keeps its historical default
  // of /dashboard for the same case.
  if (!input.signedIn) return "dashboard";
  // Dev mode serves the shared dev user with no real auth: everyone goes
  // to the student dashboard, exactly as before. Faculty routing is a
  // live-auth concern only, and the faculty gate is never consulted here.
  if (input.devMode) return "dashboard";
  // A faculty profile wins over the admin branch below — this mirrors
  // `classifyFacultyGate` (`src/lib/faculty/route-gate.server.ts`),
  // where a non-null facultyStatus returns "allow" before isAdmin is
  // considered. Without this, every activated faculty member (who by
  // design has no `student_profiles` row, so studentStatus is null)
  // fell through to the "register" branch and landed on the sign-up
  // page after a successful sign-in (BUG 1, 2026-12-07). Any faculty
  // state counts, exactly as the faculty route guard admits it: the
  // dashboard itself shows the exact state ("Awaiting approval",
  // "Account suspended") instead of a redirect loop.
  if (input.facultyStatus !== null) return "faculty-dashboard";
  if (input.studentStatus === "active") return "dashboard";
  // isAdmin && studentStatus !== "active": the active case already
  // returned above, so this is exactly the historical admin branch.
  if (input.isAdmin) return "sign-out-admin";
  if (input.studentStatus === null) return "register";
  return "sign-out-denial";
}
