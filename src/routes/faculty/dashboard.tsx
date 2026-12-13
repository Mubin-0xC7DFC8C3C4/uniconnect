import { createFileRoute, redirect } from "@tanstack/react-router";
import { FacultyDashboardPage } from "@/pages/faculty/faculty-dashboard-page";
import { FacultyShell } from "@/components/faculty/faculty-shell";
import { getFacultyGate } from "@/lib/faculty/route-gate.functions";
import { facultyAreaRedirect } from "@/lib/auth/gate-redirects";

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
    const href = facultyAreaRedirect(gate.decision, gate.gate.sessionExpired ?? false);
    if (href) throw redirect({ href });
  },
  head: () => ({ meta: [{ title: "My week · Faculty · UniConnect" }] }),
  component: FacultyDashboardRoutePage,
});

function FacultyDashboardRoutePage() {
  return (
    <FacultyShell>
      <FacultyDashboardPage />
    </FacultyShell>
  );
}
