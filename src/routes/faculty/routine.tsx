import { createFileRoute, redirect } from "@tanstack/react-router";
import { FacultyRoutinePage } from "@/pages/faculty/faculty-routine-page";
import { FacultyShell } from "@/components/faculty/faculty-shell";
import { getFacultyGate } from "@/lib/faculty/route-gate.functions";
import { facultyAreaRedirect } from "@/lib/auth/gate-redirects";

/**
 * Route-level faculty guard (server-side, not component-only) — same
 * rule as `/faculty/dashboard` and `/faculty/attendance`: a signed-in
 * faculty user (any approval state; `FacultyGate` shows the state).
 * Signed-out visitors go to `/login`; signed-in admins with no
 * faculty profile go to the landing page `/`; signed-in wrong-role
 * users with no faculty profile also go to `/`, never sign-up. Which classes the page shows is
 * enforced by the API (`GET /faculty/routine` returns only the
 * caller's own linked classes).
 */
export const Route = createFileRoute("/faculty/routine")({
  beforeLoad: async () => {
    const gate = await getFacultyGate();
    const href = facultyAreaRedirect(gate.decision, gate.gate);
    if (href) throw redirect({ href });
  },
  head: () => ({ meta: [{ title: "Routine · Faculty · UniConnect" }] }),
  component: FacultyRoutineRoutePage,
});

function FacultyRoutineRoutePage() {
  return (
    <FacultyShell>
      <FacultyRoutinePage />
    </FacultyShell>
  );
}
