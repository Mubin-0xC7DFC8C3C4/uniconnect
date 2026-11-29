import { LayoutDashboard, LogOut, ShieldCheck, UserCheck } from "lucide-react";
import { signOut } from "@/lib/auth/client";
import { Button } from "@/components/ui/button";

// Admin tabs, 2026-11-28: only Overview and Applications (Review)
// remain. The nine demo-only CRUD tabs (Courses, Notices, Students,
// Routines, Results, Events, Complaints, Broadcasts, Data & System)
// were removed — their edits only ever touched sample data in this
// browser and could never reach a real registrar record, while their
// copy ("Register New Student", "updated successfully", "Database
// restored successfully") claimed real operations. The Review tab and
// its outbox drain are untouched.
export type AdminTab = "overview" | "review";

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
}

export function AdminHeader({ currentTab, onTabChange, pendingReviewCount }: AdminHeaderProps) {
  const tabs: TabItem[] = [
    { id: "overview", label: "Overview", icon: LayoutDashboard },
    {
      id: "review",
      label: "Applications",
      icon: UserCheck,
      badge: pendingReviewCount > 0 ? pendingReviewCount : undefined,
    },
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
                Demo admin
              </span>
            </div>
            <p className="type-xs text-muted">
              Applications are real. Everything else here is sample data in this browser — no
              admin change here reaches a real registrar record.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2.5">
          {/* No "Student Portal" link here: admins must not open or
              navigate to any student's personal portal/dashboard, and
              must not impersonate students. The route gate enforces the
              same rule server-side (see `src/lib/auth/session-gate.ts`):
              an admin hitting a student route is sent back to /admin. */}
          {/* Admin log out (2026-11-29): revokes the session server-side
              (Better Auth sign-out deletes the session row; the session
              cache is disabled, so the next request already fails) and
              returns to the dedicated admin sign-in page. */}
          <Button
            type="button"
            variant="secondary"
            className="h-9 gap-1.5 px-3.5 text-xs font-medium"
            onClick={() => void signOut("/admin/login")}
          >
            <LogOut size={14} className="text-muted" />
            <span>Log out</span>
          </Button>
        </div>
      </div>

      {/* Navigation Tabs */}
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <nav
          className="flex space-x-1 overflow-x-auto pb-px"
          aria-label="Admin Navigation Tabs"
        >
          {tabs.map((tab) => {
            const Icon = tab.icon;
            const isActive = currentTab === tab.id;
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
        </nav>
      </div>
    </header>
  );
}
