import { createFileRoute, redirect } from "@tanstack/react-router";
import { getSessionGate } from "@/lib/auth/session.functions";
import { classifyGate } from "@/lib/auth/session-gate";
import { adminAreaRedirect } from "@/lib/auth/gate-redirects";
import { AdminHeader } from "@/components/admin/admin-header";
import { AdminDeletionRequestsPage } from "@/pages/admin/admin-deletion-requests-page";

/**
 * Route-level admin guard (server-side, not component-only) — same
 * rule as `/admin` and `/admin/faculty`: requires a verified session
 * AND an `admin_roles` row. Signed-out visitors go to `/admin/login`;
 * a signed-in non-admin goes to `/admin/login`.
 * The decision itself additionally requires `platform_admin`
 * (enforced in `src/lib/admin/deletion-requests.server.ts`).
 *
 * Layout (Part 4, owner directive 2026-12-12 ~01:11 +06): this page
 * used to render bare — no header, no `<main>`, no max-width — so its
 * content stretched to the page border, unlike every other admin
 * page. It now uses the standard admin shell (`AdminHeader` +
 * `max-w-7xl` main + footer), exactly like `/admin/routine`.
 */
export const Route = createFileRoute("/admin/deletion-requests")({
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
  head: () => ({ meta: [{ title: "Deletion requests · Admin · UniConnect" }] }),
  component: AdminDeletionRequestsRoutePage,
});

function AdminDeletionRequestsRoutePage() {
  return (
    <div className="min-h-screen bg-bg text-fg flex flex-col">
      <AdminHeader
        currentTab="overview"
        activeRoute="/admin/deletion-requests"
        onTabChange={(tab) => window.location.assign(`/admin?tab=${tab}`)}
        pendingReviewCount={0}
      />
      <main className="flex-1 mx-auto w-full max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
        <AdminDeletionRequestsPage />
      </main>
      <footer className="border-t border-line bg-surface/50 py-6 text-center text-xs text-muted">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
          UniConnect Registrar &amp; Academic Administration Control Center · Metropolitan University
        </div>
      </footer>
    </div>
  );
}
