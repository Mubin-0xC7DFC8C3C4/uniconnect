import { createFileRoute, redirect } from "@tanstack/react-router";
import { FacultySettingsPage } from "@/pages/faculty/faculty-settings-page";
import { FacultyShell } from "@/components/faculty/faculty-shell";
import { getFacultyGate } from "@/lib/faculty/route-gate.functions";
import { facultyAreaRedirect } from "@/lib/auth/gate-redirects";

/**
 * Route-level faculty guard (server-side, not component-only) — same
 * rule as `/faculty/dashboard` and the other faculty pages: a signed-in
 * faculty user (any approval state; the page itself renders by state —
 * a SUSPENDED requester must still see their pending deletion request,
 * so the page does NOT use `FacultyGate`). Signed-out visitors go to
 * `/login`; signed-in admins with no faculty profile go to the landing page `/`;
 * signed-in wrong-role users with no faculty profile go to the plain landing page `/`, never sign-up.
 *
 * No faculty shell exists (Phase 1 §1.5; Phases 2A–2F built none): the
 * page is a bare top-level route like the other faculty pages, with
 * its own small link row back to Dashboard / Attendance / Routine /
 * Result, and the dashboard links here — the minimal coherent thing,
 * not a whole new shell.
 */
export const Route = createFileRoute("/faculty/settings")({
  beforeLoad: async () => {
    const gate = await getFacultyGate();
    const href = facultyAreaRedirect(gate.decision, gate.gate);
    if (href) throw redirect({ href });
  },
  head: () => ({ meta: [{ title: "Settings · Faculty · UniConnect" }] }),
  component: FacultySettingsRoutePage,
});

function FacultySettingsRoutePage() {
  return (
    <FacultyShell>
      <FacultySettingsPage />
    </FacultyShell>
  );
}
