import { createFileRoute, redirect } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { getSessionGate } from "@/lib/auth/session.functions";
import { classifyGate } from "@/lib/auth/session-gate";
import { SESSION_EXPIRED_ADMIN_LOGIN_HREF } from "@/lib/auth/session-expired";
import { AdminHeader, type AdminTab } from "@/components/admin/admin-header";
import { AdminOverview } from "@/components/admin/admin-overview";
import { AdminReview } from "@/components/admin/admin-review";
import { AdminStudents } from "@/components/admin/admin-students";
import { AdminAcademic } from "@/components/admin/admin-academic";
import { AdminApprovals } from "@/components/admin/admin-approvals";
import { AdminActivity } from "@/components/admin/admin-activity";

/**
 * Route-level admin guard (server-side, not component-only): `/admin`
 * requires a verified session AND an `admin_roles` row. Signed-out
 * visitors go to `/admin/login` (the dedicated admin sign-in page);
 * a signed-in non-admin goes to `/dashboard` (which re-gates them).
 * The component-level access check inside `AdminReview` remains as
 * defence in depth for the review tab itself.
 *
 * Tabs (Phase 2 Stage B): Overview, Applications (Review), Students,
 * Academic, Approvals, Activity — every one backed by real database
 * records. Routine and Results live on their own admin routes
 * (/admin/routine, /admin/results), linked from the header, as do
 * Faculty, Assignments and Marks Sheets. The nine demo-only CRUD tabs
 * removed 2026-11-28 stay removed.
 */
const VALID_TABS: AdminTab[] = [
  "overview",
  "review",
  "students",
  "academic",
  "approvals",
  "activity",
];

export const Route = createFileRoute("/admin/")({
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
  component: AdminControlCenterPage,
});

function AdminControlCenterPage() {
  // The tab is read from `?tab=` in the URL (set by the Routine /
  // Results admin pages when they link back here). It is read from
  // `window.location` rather than a router `validateSearch`, so adding
  // it never changes the route's search type for other callers.
  const initialTab = (): AdminTab => {
    if (typeof window === "undefined") return "overview";
    const tab = new URLSearchParams(window.location.search).get("tab");
    return tab !== null && (VALID_TABS as string[]).includes(tab)
      ? (tab as AdminTab)
      : "overview";
  };
  const [currentTab, setCurrentTab] = useState<AdminTab>(initialTab);
  // Live count of pending applications, fed by the review queue itself.
  // 0 until the queue loads (or the viewer is not an admin, in which case
  // the review tab shows the access-denied state and the badge stays hidden).
  const [pendingReviewCount, setPendingReviewCount] = useState(0);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPopState = () => setCurrentTab(initialTab());
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  return (
    <div className="min-h-screen bg-bg text-fg flex flex-col">
      {/* Top Registrar Admin Navigation & Header */}
      <AdminHeader
        currentTab={currentTab}
        onTabChange={setCurrentTab}
        pendingReviewCount={pendingReviewCount}
      />

      {/* Main Administrative Control Workspace */}
      <main className="flex-1 mx-auto w-full max-w-7xl px-4 py-8 sm:px-6 lg:px-8">
        {currentTab === "overview" && <AdminOverview onNavigateTab={setCurrentTab} />}

        {currentTab === "review" && (
          <AdminReview onPendingCountChange={setPendingReviewCount} />
        )}

        {currentTab === "students" && <AdminStudents />}

        {currentTab === "academic" && <AdminAcademic />}

        {currentTab === "approvals" && (
          <AdminApprovals onNavigateTab={setCurrentTab} />
        )}

        {currentTab === "activity" && <AdminActivity />}
      </main>

      {/* Admin Footer */}
      <footer className="border-t border-line bg-surface/50 py-6 text-center text-xs text-muted">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 flex flex-col sm:flex-row items-center justify-between gap-2">
          <p>
            UniConnect Registrar &amp; Academic Administration Control Center · Metropolitan University
          </p>
          <p className="type-xs text-muted">
            Every figure and queue on this page comes from the university database
          </p>
        </div>
      </footer>
    </div>
  );
}
