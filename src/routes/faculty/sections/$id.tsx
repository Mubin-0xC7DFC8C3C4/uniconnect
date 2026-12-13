import { createFileRoute, redirect } from "@tanstack/react-router";
import { FacultyWorkspacePage } from "@/pages/faculty/faculty-workspace-page";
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
export const Route = createFileRoute("/faculty/sections/$id")({
  beforeLoad: async () => {
    const gate = await getFacultyGate();
    const href = facultyAreaRedirect(gate.decision, gate.gate.sessionExpired ?? false);
    if (href) throw redirect({ href });
  },
  head: () => ({ meta: [{ title: "Section workspace · Faculty · UniConnect" }] }),
  component: FacultyWorkspaceRoute,
});

function FacultyWorkspaceRoute() {
  const { id } = Route.useParams();
  return (
    <FacultyShell>
      <FacultyWorkspacePage sectionId={id} />
    </FacultyShell>
  );
}
