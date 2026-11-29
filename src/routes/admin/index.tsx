import { createFileRoute, redirect } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { getSessionGate } from "@/lib/auth/session.functions";
import { classifyGate } from "@/lib/auth/session-gate";
import {
  INITIAL_STUDENTS,
  courses,
  events,
  notices,
  saveStudents,
  sessions,
  students,
} from "@/data/demo";
import { useAppStore } from "@/lib/store";
import { AdminHeader, type AdminTab } from "@/components/admin/admin-header";
import { AdminOverview } from "@/components/admin/admin-overview";
import { AdminReview } from "@/components/admin/admin-review";

/**
 * Route-level admin guard (server-side, not component-only): `/admin`
 * requires a verified session AND an `admin_roles` row. Signed-out
 * visitors go to `/admin/login` (the dedicated admin sign-in page);
 * a signed-in non-admin goes to `/dashboard` (which re-gates them).
 * The component-level access check inside `AdminReview` remains as
 * defence in depth for the review tab itself.
 *
 * Dev behaviour: with auth disabled and no DATABASE_URL the gate runs in
 * dev mode and allows, so the demo admin pages render exactly as before.
 * With a DATABASE_URL set but auth disabled it fails closed.
 *
 * Tabs, 2026-11-28: only Overview and Applications (Review) remain.
 * The nine demo-only CRUD tabs (Courses, Notices, Students, Routines,
 * Results, Events, Complaints, Broadcasts, Data & System) were removed:
 * their edits only ever touched sample data in this browser and could
 * never reach a real registrar record, while their copy claimed real
 * operations ("Register New Student", "updated successfully",
 * "Database restored successfully"). The Review tab + outbox drain are
 * untouched.
 */
export const Route = createFileRoute("/admin/")({
  beforeLoad: async () => {
    let gate;
    try {
      gate = await getSessionGate();
    } catch {
      throw redirect({ to: "/admin/login" });
    }
    const decision = classifyGate(gate, "admin");
    if (decision === "login") throw redirect({ to: "/admin/login" });
    if (decision === "dashboard") throw redirect({ to: "/dashboard" });
  },
  component: AdminControlCenterPage,
});

function AdminControlCenterPage() {
  const [currentTab, setCurrentTab] = useState<AdminTab>("overview");
  // Live count of pending applications, fed by the review queue itself.
  // 0 until the queue loads (or the viewer is not an admin, in which case
  // the review tab shows the access-denied state and the badge stays hidden).
  const [pendingReviewCount, setPendingReviewCount] = useState(0);

  const complaints = useAppStore((state) => state.complaints);

  useEffect(() => {
    // Automatically migrate legacy cached student records to Mubin's updated record
    if (students.some((s) => s.studentId === "DEMO-2022-0148" || s.name === "Rahim Ahmed")) {
      saveStudents(INITIAL_STUDENTS);
    }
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
        {currentTab === "overview" && (
          <AdminOverview
            onNavigateTab={setCurrentTab}
            coursesCount={courses.length}
            noticesCount={notices.length}
            studentsCount={students.length}
            sessionsCount={sessions.length}
            eventsCount={events.length}
            complaintsCount={complaints.length}
          />
        )}

        {currentTab === "review" && (
          <AdminReview onPendingCountChange={setPendingReviewCount} />
        )}
      </main>

      {/* Admin Footer */}
      <footer className="border-t border-line bg-surface/50 py-6 text-center text-xs text-muted">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8 flex flex-col sm:flex-row items-center justify-between gap-2">
          <p>
            UniConnect Registrar &amp; Academic Administration Control Center · Metropolitan University
          </p>
          <p className="type-xs text-muted">
            Sample data in this browser only — except the Applications queue
          </p>
        </div>
      </footer>
    </div>
  );
}
