import {
  BookOpenCheck,
  CalendarCheck,
  CalendarDays,
  ClipboardCheck,
  GraduationCap,
  LayoutDashboard,
  ListChecks,
  LogOut,
  Megaphone,
  ScrollText,
  ShieldCheck,
  UserCheck,
  UserX,
  Users,
} from "lucide-react";
import { signOut } from "@/lib/auth/client";
import { SESSION_EXPIRED_ADMIN_LOGIN_HREF } from "@/lib/auth/session-expired";
import { Button } from "@/components/ui/button";

// Admin tabs (2026-11-30, Phase 2 Stage B): Overview and Applications
// (Review) remain, joined by real, DB-backed Students, Academic,
// Approvals and Activity tabs. The nine demo-only CRUD tabs removed
// 2026-11-28 stay removed — their edits only ever touched sample data
// in this browser. Routine and Results are separate admin routes
// (/admin/routine, /admin/results), as are Faculty, Assignments and
// Marks Sheets (built by the parallel faculty agent); they appear here
// as navigation links, not tabs.
export type AdminTab =
  | "overview"
  | "review"
  | "students"
  | "academic"
  | "approvals"
  | "activity";

export interface TabItem {
  id: AdminTab;
  label: string;
  icon: typeof LayoutDashboard;
  badge?: number | string;
}

interface AdminHeaderProps {
  currentTab: AdminTab;
  onTabChange: (tab: AdminTab) => void;
  pendingReviewCount: number;
  /** e.g. "/admin/routine" — highlights the matching route link. */
  activeRoute?: string;
}

const ROUTE_LINKS: { href: string; label: string; icon: typeof LayoutDashboard }[] = [
  { href: "/admin/faculty", label: "Faculty", icon: GraduationCap },
  { href: "/admin/assignments", label: "Assignments", icon: BookOpenCheck },
  { href: "/admin/pending-placements", label: "Pending placements", icon: Users },
  { href: "/admin/marks-sheets", label: "Marks Sheets", icon: ClipboardCheck },
  { href: "/admin/routine", label: "Routine", icon: CalendarDays },
  { href: "/admin/results", label: "Results", icon: ListChecks },
  { href: "/admin/attendance", label: "Attendance", icon: CalendarCheck },
  { href: "/admin/events", label: "Events & notices", icon: Megaphone },
  { href: "/admin/deletion-requests", label: "Deletion requests", icon: UserX },
];

export function AdminHeader({ currentTab, onTabChange, pendingReviewCount, activeRoute }: AdminHeaderProps) {
  const tabs: TabItem[] = [
    { id: "overview", label: "Overview", icon: LayoutDashboard },
    {
      id: "review",
      label: "Applications",
      icon: UserCheck,
      badge: pendingReviewCount > 0 ? pendingReviewCount : undefined,
    },
    { id: "students", label: "Students", icon: Users },
    { id: "academic", label: "Academic", icon: BookOpenCheck },
    { id: "approvals", label: "Approvals", icon: ClipboardCheck },
    { id: "activity", label: "Activity", icon: ScrollText },
  ];

  return (
    <header className="border-b border-line bg-surface">
      {/* Top Banner */}
      <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-4 py-4 sm:px-6 lg:px-8">
        <div className="flex items-center gap-3.5">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-fg text-bg">
            <ShieldCheck size={22} strokeWidth={2} />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="type-base font-semibold tracking-tight text-fg">
                UniConnect Control Center
              </h1>
              <span className="inline-flex items-center rounded-full border border-line bg-sunken px-2 py-0.5 text-[11px] font-medium text-muted">
                Registrar admin
              </span>
            </div>
            <p className="type-xs text-muted">
              Real registrar records from the university database — every
              count, queue and action here reads from and writes to real
              tables.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2.5">
          {/* No "Student Portal" link here: admins must not open or
              navigate to any student's personal portal/dashboard, and
              must not impersonate students. The route gate enforces the
              same rule server-side (see `src/lib/auth/session-gate.ts`):
              an admin hitting a student route is sent back to /admin. */}
          <Button
            type="button"
            variant="secondary"
            className="h-9 gap-1.5 px-3.5 text-xs font-medium"
            onClick={() => void signOut(SESSION_EXPIRED_ADMIN_LOGIN_HREF)}
          >
            <LogOut size={14} className="text-muted" />
            <span>Log out</span>
          </Button>
        </div>
      </div>

      {/* Navigation Tabs + route links */}
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <nav
          className="flex space-x-1 overflow-x-auto pb-px"
          aria-label="Admin Navigation Tabs"
        >
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const isActive = currentTab === tab.id && !activeRoute;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => onTabChange(tab.id)}
                className={`group flex shrink-0 items-center gap-2 border-b-2 px-3.5 py-3 type-sm font-medium transition-ui ${
                  isActive
                    ? "border-fg text-fg"
                    : "border-transparent text-muted hover:border-line hover:text-fg"
                }`}
              >
                <Icon
                  size={16}
                  className={isActive ? "text-fg" : "text-muted group-hover:text-fg"}
                />
                <span>{tab.label}</span>
                {tab.badge !== undefined ? (
                  <span
                    className={`ml-1 rounded-full px-1.5 py-0.2 text-[10px] tabular-nums font-semibold ${
                      isActive
                        ? "bg-fg text-bg"
                        : "bg-sunken text-muted group-hover:text-fg"
                    }`}
                  >
                    {tab.badge}
                  </span>
                ) : null}
              </button>
            );
          })}
          <span className="mx-1 hidden shrink-0 self-center border-l border-line py-1 sm:block" aria-hidden="true" />
          {ROUTE_LINKS.map((link) => {
            const Icon = link.icon;
            const isActive = activeRoute === link.href;
            return (
              <a
                key={link.href}
                href={link.href}
                className={`group flex shrink-0 items-center gap-2 border-b-2 px-3.5 py-3 type-sm font-medium transition-ui ${
                  isActive
                    ? "border-fg text-fg"
                    : "border-transparent text-muted hover:border-line hover:text-fg"
                }`}
              >
                <Icon
                  size={16}
                  className={isActive ? "text-fg" : "text-muted group-hover:text-fg"}
                />
                <span>{link.label}</span>
              </a>
            );
          })}
        </nav>
      </div>
    </header>
  );
}
