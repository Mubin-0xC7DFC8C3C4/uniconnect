import { createFileRoute, redirect } from "@tanstack/react-router";
import { getSessionGate } from "@/lib/auth/session.functions";
import { classifyGate } from "@/lib/auth/session-gate";
import { SESSION_EXPIRED_ADMIN_LOGIN_HREF } from "@/lib/auth/session-expired";
import { AdminHeader } from "@/components/admin/admin-header";
import { AdminAttendancePage } from "@/components/admin/admin-attendance";

/**
 * Route-level admin guard (same as `/admin`): a verified session AND an
 * `admin_roles` row. Signed-out visitors go to `/admin/login`; a
 * signed-in non-admin goes to `/dashboard`.
 */
export const Route = createFileRoute("/admin/attendance")({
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
  component: AdminAttendanceRoutePage,
});

function AdminAttendanceRoutePage() {
  return (
    <div className="min-h-screen bg-bg text-fg flex flex-col">
      <AdminHeader
        currentTab="overview"
        activeRoute="/admin/attendance"
        onTabChange={(tab) => window.location.assign(`/admin?tab=${tab}`)}
        pendingReviewCount={0}
      />
      <main className="flex-1 mx-auto w-full max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
        <AdminAttendancePage />
      </main>
      <footer className="border-t border-line bg-surface/50 py-6 text-center text-xs text-muted">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
          UniConnect Registrar &amp; Academic Administration Control Center · Metropolitan University
        </div>
      </footer>
    </div>
  );
}
