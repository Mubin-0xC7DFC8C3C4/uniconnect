import { createFileRoute, redirect } from "@tanstack/react-router";
import { FacultyRoutinePage } from "@/pages/faculty/faculty-routine-page";
import { getFacultyGate } from "@/lib/faculty/route-gate.functions";
import { SESSION_EXPIRED_LOGIN_HREF } from "@/lib/auth/session-expired";

/**
 * Route-level faculty guard (server-side, not component-only) — same
 * rule as `/faculty/dashboard` and `/faculty/attendance`: a signed-in
 * faculty user (any approval state; `FacultyGate` shows the state).
 * Signed-out visitors go to `/login`; signed-in admins with no
 * faculty profile go to `/admin`; signed-in users with no faculty
 * profile go to `/faculty/register`. Which classes the page shows is
 * enforced by the API (`GET /faculty/routine` returns only the
 * caller's own linked classes).
 */
export const Route = createFileRoute("/faculty/routine")({
  beforeLoad: async () => {
    const gate = await getFacultyGate();
    if (gate.decision === "login") throw redirect({ href: SESSION_EXPIRED_LOGIN_HREF });
    if (gate.decision === "admin") throw redirect({ to: "/admin" });
    if (gate.decision === "register") throw redirect({ to: "/faculty/register" });
  },
  head: () => ({ meta: [{ title: "Routine · Faculty · UniConnect" }] }),
  component: FacultyRoutinePage,
});
