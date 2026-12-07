import { createFileRoute, redirect } from "@tanstack/react-router";
import { FacultyDashboardPage } from "@/pages/faculty/faculty-dashboard-page";
import { getFacultyGate } from "@/lib/faculty/route-gate.functions";
import { SESSION_EXPIRED_LOGIN_HREF } from "@/lib/auth/session-expired";

/**
 * Route-level faculty guard (server-side, not component-only):
 * `/faculty/dashboard` requires a signed-in faculty user. Signed-out
 * visitors go to `/login`; signed-in admins with no faculty profile go
 * to `/admin`; signed-in users with no faculty profile go to
 * `/faculty/register` (where they apply). A faculty profile in any
 * state is admitted — `FacultyGate` inside the page shows the exact
 * state ("Awaiting approval", "Account suspended") instead of a
 * redirect loop.
 */
export const Route = createFileRoute("/faculty/dashboard")({
  beforeLoad: async () => {
    const gate = await getFacultyGate();
    if (gate.decision === "login") throw redirect({ href: SESSION_EXPIRED_LOGIN_HREF });
    if (gate.decision === "admin") throw redirect({ to: "/admin" });
    if (gate.decision === "register") throw redirect({ to: "/faculty/register" });
  },
  head: () => ({ meta: [{ title: "My week · Faculty · UniConnect" }] }),
  component: FacultyDashboardPage,
});
