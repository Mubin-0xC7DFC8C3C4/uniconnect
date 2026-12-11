import { createFileRoute, redirect } from "@tanstack/react-router";
import { getSessionGate } from "@/lib/auth/session.functions";
import { classifyGate } from "@/lib/auth/session-gate";
import { adminAreaRedirect } from "@/lib/auth/gate-redirects";
import { AdminAssignmentsPage } from "@/pages/faculty/admin-assignments-page";

/**
 * Route-level admin guard (server-side, not component-only) — same
 * rule as `/admin`: requires a verified session AND an `admin_roles`
 * row. Signed-out visitors go to `/admin/login` (the dedicated admin
 * sign-in page); a signed-in non-admin goes to `/admin/login` (which
 * re-gates them).
 */
export const Route = createFileRoute("/admin/assignments")({
  beforeLoad: async () => {
    let gate;
    try {
      gate = await getSessionGate();
    } catch {
      throw redirect({ to: "/admin/login" });
    }
    const href = adminAreaRedirect(classifyGate(gate, "admin"));
    if (href) throw redirect({ href });
  },
  head: () => ({ meta: [{ title: "Course assignments · Admin · UniConnect" }] }),
  component: AdminAssignmentsPage,
});
