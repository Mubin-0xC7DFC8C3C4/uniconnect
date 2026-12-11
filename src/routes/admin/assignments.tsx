import { createFileRoute, redirect } from "@tanstack/react-router";
import { getSessionGate } from "@/lib/auth/session.functions";
import { classifyGate } from "@/lib/auth/session-gate";
import { adminAreaRedirect } from "@/lib/auth/gate-redirects";
import { AdminHeader } from "@/components/admin/admin-header";
import { AdminAssignmentsPage } from "@/pages/faculty/admin-assignments-page";

/**
 * Route-level admin guard (server-side, not component-only) — same
 * rule as `/admin`: requires a verified session AND an `admin_roles`
 * row. Signed-out visitors go to `/admin/login` (the dedicated admin
 * sign-in page); a signed-in non-admin goes to `/admin/login` (which
 * re-gates them).
 *
 * Layout (Part 4, owner directive 2026-12-12 ~01:11 +06): this page
 * used to render bare — no header, no `<main>`, no max-width — so its
 * content stretched to the page border, unlike every other admin
 * page. It now uses the standard admin shell (`AdminHeader` +
 * `max-w-7xl` main + footer), exactly like `/admin/routine`.
 */
export const Route = createFileRoute("/admin/assignments")({
  beforeLoad: async () => {
    let gate;
    try {
      gate = await getSessionGate();
    } catch {
      throw redirect({ to: "/admin/login" });
    }
    const href = adminAreaRedirect(classifyGate(gate, "admin"), gate.sessionExpired ?? false);
    if (href) throw redirect({ href });
  },
  head: () => ({ meta: [{ title: "Course assignments · Admin · UniConnect" }] }),
  component: AdminAssignmentsRoutePage,
});

function AdminAssignmentsRoutePage() {
  return (
    <div className="min-h-screen bg-bg text-fg flex flex-col">
      <AdminHeader
        currentTab="overview"
        activeRoute="/admin/assignments"
        onTabChange={(tab) => window.location.assign(`/admin?tab=${tab}`)}
        pendingReviewCount={0}
      />
      <main className="flex-1 mx-auto w-full max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
        <AdminAssignmentsPage />
      </main>
      <footer className="border-t border-line bg-surface/50 py-6 text-center text-xs text-muted">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
          UniConnect Registrar &amp; Academic Administration Control Center · Metropolitan University
        </div>
      </footer>
    </div>
  );
}
