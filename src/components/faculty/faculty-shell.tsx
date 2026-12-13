/**
 * Faculty shell (owner directive 2026-12-13).
 *
 * Faculty routes used to render bare in the root outlet — no header,
 * no navigation, no max-width, no padding — so every faculty page
 * stretched to the viewport border, unlike the student AppShell and
 * the admin shell (AdminHeader + max-w-7xl main + footer). This is
 * the faculty equivalent of that standard shell: brand header, nav
 * row with active state, centred max-w-7xl main, footer.
 *
 * `nav={false}` is for the public faculty sign-up page: brand header
 * and a Sign in link, no faculty navigation (the applicant has no
 * account yet).
 */
import { useState, type ReactNode } from "react";
import { Link, useRouterState } from "@tanstack/react-router";
import {
  CalendarCheck,
  CalendarDays,
  GraduationCap,
  LayoutDashboard,
  ListChecks,
  LogOut,
  Settings,
} from "lucide-react";
import { toast } from "sonner";
import { signOut } from "@/lib/auth/client";
import { errMsg } from "@/pages/faculty/faculty-api";

const NAV_LINKS = [
  { to: "/faculty/dashboard", label: "Dashboard", icon: LayoutDashboard },
  { to: "/faculty/routine", label: "Routine", icon: CalendarDays },
  { to: "/faculty/attendance", label: "Attendance", icon: CalendarCheck },
  { to: "/faculty/results", label: "Results", icon: ListChecks },
  { to: "/faculty/settings", label: "Settings", icon: Settings },
] as const;

export function FacultyShell({
  children,
  nav = true,
}: {
  children: ReactNode;
  nav?: boolean;
}) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const [busy, setBusy] = useState(false);

  async function doSignOut() {
    setBusy(true);
    try {
      await signOut("/login");
    } catch (err) {
      // Server confirms revocation before redirect; a failure means
      // the visitor is still signed in — say so, never pretend.
      toast(errMsg(err));
      setBusy(false);
    }
  }

  return (
    <div className="flex min-h-screen flex-col bg-bg text-fg">
      <header className="border-b border-line bg-surface">
        <div className="mx-auto flex w-full max-w-7xl flex-wrap items-center justify-between gap-4 px-4 py-4 sm:px-6 lg:px-8">
          <div className="flex items-center gap-3.5">
            <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-fg text-bg">
              <GraduationCap size={22} strokeWidth={2} />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="type-base font-semibold tracking-tight text-fg">
                  UniConnect
                </span>
                <span className="inline-flex items-center rounded-full border border-line bg-sunken px-2 py-0.5 text-[11px] font-medium text-muted">
                  Faculty
                </span>
              </div>
              <p className="type-xs text-muted">Metropolitan University, Sylhet</p>
            </div>
          </div>
          {nav ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void doSignOut()}
              className="inline-flex h-9 items-center gap-1.5 r-md border border-line bg-surface px-3.5 text-xs font-medium text-fg transition-ui hover:border-line-strong hover:bg-sunken disabled:opacity-50"
            >
              <LogOut size={14} className="text-muted" />
              <span>{busy ? "Signing out…" : "Sign out"}</span>
            </button>
          ) : (
            <Link
              to="/login"
              className="inline-flex h-9 items-center r-md border border-line bg-surface px-3.5 text-xs font-medium text-fg transition-ui hover:border-line-strong hover:bg-sunken"
            >
              Sign in
            </Link>
          )}
        </div>
        {nav ? (
          <div className="mx-auto w-full max-w-7xl px-4 sm:px-6 lg:px-8">
            <nav className="flex space-x-1 overflow-x-auto" aria-label="Faculty">
              {NAV_LINKS.map((link) => {
                const Icon = link.icon;
                const isActive = pathname === link.to;
                return (
                  <Link
                    key={link.to}
                    to={link.to}
                    aria-current={isActive ? "page" : undefined}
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
                  </Link>
                );
              })}
            </nav>
          </div>
        ) : null}
      </header>
      <main className="mx-auto w-full max-w-7xl flex-1 px-4 py-8 sm:px-6 lg:px-8">
        {children}
      </main>
      <footer className="border-t border-line bg-surface/50 py-6 text-center text-xs text-muted">
        <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
          UniConnect · Metropolitan University, Sylhet
        </div>
      </footer>
    </div>
  );
}
