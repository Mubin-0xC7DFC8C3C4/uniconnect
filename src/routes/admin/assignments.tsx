import { createFileRoute, redirect } from "@tanstack/react-router";
import { getSessionGate } from "@/lib/auth/session.functions";
import { classifyGate } from "@/lib/auth/session-gate";
import { SESSION_EXPIRED_ADMIN_LOGIN_HREF } from "@/lib/auth/session-expired";
import { AdminAssignmentsPage } from "@/pages/faculty/admin-assignments-page";

/**
 * Route-level admin guard (server-side, not component-only) — same
 * rule as `/admin`: requires a verified session AND an `admin_roles`
 * row. Signed-out visitors go to `/admin/login` (the dedicated admin
 * sign-in page); a signed-in non-admin goes to `/dashboard` (which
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
    const decision = classifyGate(gate, "admin");
    if (decision === "login") throw redirect({ href: SESSION_EXPIRED_ADMIN_LOGIN_HREF });
    if (decision === "dashboard") throw redirect({ to: "/dashboard" });
  },
  head: () => ({ meta: [{ title: "Course assignments · Admin · UniConnect" }] }),
  component: AdminAssignmentsPage,
});
