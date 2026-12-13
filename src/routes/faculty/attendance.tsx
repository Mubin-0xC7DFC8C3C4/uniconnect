import { createFileRoute, redirect } from "@tanstack/react-router";
import { FacultyAttendancePage } from "@/pages/faculty/faculty-attendance-page";
import { FacultyShell } from "@/components/faculty/faculty-shell";
import { getFacultyGate } from "@/lib/faculty/route-gate.functions";
import { facultyAreaRedirect } from "@/lib/auth/gate-redirects";

/**
 * Route-level faculty guard (server-side, not component-only) — same
 * rule as `/faculty/dashboard`: a signed-in faculty user (any approval
 * state; `FacultyGate` shows the state). Signed-out visitors go to
 * `/login`; signed-in admins with no faculty profile go to `/admin`;
 * signed-in users with no faculty profile go to `/faculty/register`.
 * Section ownership itself is enforced by the API (`/api/faculty`
 * returns 403/404 for another faculty member's section).
 */
export const Route = createFileRoute("/faculty/attendance")({
  beforeLoad: async () => {
    const gate = await getFacultyGate();
    const href = facultyAreaRedirect(gate.decision, gate.gate.sessionExpired ?? false);
    if (href) throw redirect({ href });
  },
  head: () => ({ meta: [{ title: "Attendance · Faculty · UniConnect" }] }),
  component: FacultyAttendanceRoutePage,
});

function FacultyAttendanceRoutePage() {
  return (
    <FacultyShell>
      <FacultyAttendancePage />
    </FacultyShell>
  );
}
