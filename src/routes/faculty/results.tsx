import { createFileRoute, redirect } from "@tanstack/react-router";
import { FacultyResultsPage } from "@/pages/faculty/faculty-results-page";
import { FacultyShell } from "@/components/faculty/faculty-shell";
import { getFacultyGate } from "@/lib/faculty/route-gate.functions";
import { facultyAreaRedirect } from "@/lib/auth/gate-redirects";

/**
 * Route-level faculty guard (server-side, not component-only) — same
 * rule as `/faculty/routine` and `/faculty/attendance`: a signed-in
 * faculty user (any approval state; `FacultyGate` shows the state).
 * Signed-out visitors go to `/login`; signed-in admins with no
 * faculty profile go to the landing page `/`; signed-in wrong-role
 * users with no faculty profile also go to `/`, never sign-up. Which courses the page shows is
 * enforced by the API (`GET /faculty/results` returns only the
 * caller's own linked offerings).
 */
export const Route = createFileRoute("/faculty/results")({
  beforeLoad: async () => {
    const gate = await getFacultyGate();
    const href = facultyAreaRedirect(gate.decision, gate.gate);
    if (href) throw redirect({ href });
  },
  head: () => ({ meta: [{ title: "Result · Faculty · UniConnect" }] }),
  component: FacultyResultsRoutePage,
});

function FacultyResultsRoutePage() {
  return (
    <FacultyShell>
      <FacultyResultsPage />
    </FacultyShell>
  );
}
