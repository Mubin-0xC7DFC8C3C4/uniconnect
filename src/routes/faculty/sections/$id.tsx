import { createFileRoute, redirect } from "@tanstack/react-router";
import { FacultyWorkspacePage } from "@/pages/faculty/faculty-workspace-page";
import { getFacultyGate } from "@/lib/faculty/route-gate.functions";
import { SESSION_EXPIRED_LOGIN_HREF } from "@/lib/auth/session-expired";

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
    if (gate.decision === "login") throw redirect({ href: SESSION_EXPIRED_LOGIN_HREF });
    if (gate.decision === "admin") throw redirect({ to: "/admin" });
    if (gate.decision === "register") throw redirect({ to: "/faculty/register" });
  },
  head: () => ({ meta: [{ title: "Section workspace · Faculty · UniConnect" }] }),
  component: FacultyWorkspaceRoute,
});

function FacultyWorkspaceRoute() {
  const { id } = Route.useParams();
  return <FacultyWorkspacePage sectionId={id} />;
}
