import * as Dialog from "@radix-ui/react-dialog";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Link, useRouterState } from "@tanstack/react-router";
import { Bell, Menu, Moon, Search, Sun, X } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { formatDateLabel } from "@/lib/format";
import { signOut as serverSignOut } from "@/lib/auth/client";
import {
  fetchMyNotifications,
  markMyNotificationRead,
  type NotificationRow,
} from "@/lib/notifications-client";
import { SESSION_EXPIRED_LOGIN_HREF } from "@/lib/auth/session-expired";
import { fetchMyProfile } from "@/lib/student/client";
import { useAppStore } from "@/lib/store";
import { resolvedTheme, type ThemeChoice } from "@/lib/theme";
import { NAV } from "@/components/shell/nav";
import { SearchDialog } from "@/components/shell/search-dialog";

function useResolved(theme: ThemeChoice) {
  const [value, setValue] = useState<"light" | "dark">("light");
  useEffect(() => {
    const read = () => setValue(resolvedTheme(theme));
    read();
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener("change", read);
    return () => media.removeEventListener("change", read);
  }, [theme]);
  return value;
}

// Keep ONLY Home (/dashboard), Results, and Routine in the top horizontal navbar
const TOP_BAR_ROUTES = new Set(["/dashboard", "/results", "/routine"]);

export function AppShell({ children }: { children: ReactNode }) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const theme = useAppStore((state) => state.theme);
  const setTheme = useAppStore((state) => state.setTheme);
  const profile = useAppStore((state) => state.profile);
  const updateProfile = useAppStore((state) => state.updateProfile);
  // The header identity comes from the signed-in student's own
  // record (`fetchMyProfile`, the same source as the Profile page),
  // not from the store's blank profile: nothing ever populated the
  // store from the server, so the header always read "Student" even
  // for a signed-in student with a real name. A failed fetch leaves
  // the "Student" fallback — never invented data.
  useEffect(() => {
    let cancelled = false;
    fetchMyProfile()
      .then((real) => {
        if (cancelled) return;
        const patch: { name?: string; studentId?: string } = {};
        if (real.name) patch.name = real.name;
        if (real.studentId) patch.studentId = real.studentId;
        if (Object.keys(patch).length > 0) updateProfile(patch);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [updateProfile]);
  // Local cache clear only — the real sign-out (revoking the Better Auth
  // server session + bearer token) runs first via `serverSignOut`; the
  // cache is cleared only if that succeeds, so a failed server sign-out
  // leaves the visitor visibly still signed in instead of lying about it.
  const clearLocalSession = useAppStore((state) => state.signOut);
  // The bell reads the real notifications inbox (same source as the
  // Notifications page). It used to show demo notices with
  // browser-local read tracking; those are gone. Refetched on every
  // navigation, so marking items read elsewhere is reflected here. A
  // failed fetch shows no badge and an honest error in the menu,
  // never demo content.
  const [inbox, setInbox] = useState<{
    notifications: NotificationRow[];
    unreadCount: number;
  } | null>(null);
  const [inboxFailed, setInboxFailed] = useState(false);
  useEffect(() => {
    let cancelled = false;
    fetchMyNotifications()
      .then((r) => {
        if (!cancelled) {
          setInbox(r);
          setInboxFailed(false);
        }
      })
      .catch(() => {
        if (!cancelled) setInboxFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [pathname]);

  const unreadNotificationsList = (inbox?.notifications ?? []).filter((n) => !n.isRead);
  const resolved = useResolved(theme);

  // The profile comes from the store (blank when demo data is off, and
  // from the signed-in user's own record otherwise). It must NEVER fall
  // back to a seed identity: with no real name available the header
  // shows "Student" and no student ID, rather than inventing one.
  const displayName = profile.name || "Student";
  const displayStudentId = profile.studentId || "";

  const topNavItems = NAV.filter((item) => TOP_BAR_ROUTES.has(item.to as string));

  useEffect(() => {
    setMenuOpen(false);
  }, [pathname]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target as HTMLElement | null;
      const typing = target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      if (event.key === "/" && !typing) {
        event.preventDefault();
        setSearchOpen(true);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  function toggleTheme() {
    setTheme(resolved === "dark" ? "light" : "dark");
  }

  return (
    <div className="relative min-h-dvh bg-bg text-fg">
      <a
        href="#main"
        className="sr-only focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:bg-surface focus:px-3 focus:py-2 focus:r-md"
      >
        Skip to content
      </a>

      <div className="relative z-10 flex min-h-dvh flex-col">
        {/* Clean Top Header */}
        <header className="sticky top-0 z-30 border-b border-line bg-bg transition-ui">
          <div className="container-app flex items-center justify-between gap-3 px-4 py-3 md:px-8">
            {/* Left: Mobile Hamburger + Brand Lockup */}
            <div className="flex items-center gap-3">
              <button
                type="button"
                className="inline-flex size-10 items-center justify-center r-md hover:bg-sunken/80 lg:hidden"
                aria-label="Open menu"
                onClick={() => setMenuOpen(true)}
              >
                <Menu size={18} strokeWidth={1.75} />
              </button>

              <Link to="/dashboard" className="flex items-center gap-3 pr-2">
                <span className="inline-flex size-9 items-center justify-center border border-line bg-surface font-semibold tracking-tight text-fg r-sm">
                  U
                </span>
                <span className="leading-tight">
                  <span className="block type-sm font-medium text-fg">UniConnect</span>
                  <span className="hidden type-xs text-muted sm:block">Metropolitan University</span>
                </span>
              </Link>
            </div>

            {/* Right: Navigation Links (Home, Results, Routine) + Utility Controls */}
            <div className="ml-auto flex items-center gap-4 lg:gap-6">
              <nav aria-label="Primary" className="hidden items-center gap-1 lg:flex">
                {topNavItems.map((item) => {
                  const navLabel = item.to === "/dashboard" ? "Home" : item.label;
                  return (
                    <Link
                      key={item.to}
                      to={item.to}
                      activeOptions={{ exact: item.exact }}
                      preload="intent"
                      className="inline-flex h-10 items-center gap-2 border-b-2 border-transparent px-3 type-sm text-muted transition-ui hover:text-fg"
                      activeProps={{
                        className:
                          "inline-flex h-10 items-center gap-2 border-b-2 border-fg px-3 type-sm font-medium text-fg transition-ui",
                      }}
                    >
                      <span>{navLabel}</span>
                    </Link>
                  );
                })}
              </nav>

              <div className="hidden h-4 w-px bg-line lg:block" aria-hidden />

              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  className="inline-flex h-10 items-center gap-2 border border-line/70 bg-surface px-3 type-sm text-muted r-md hover:bg-sunken hover:text-fg"
                  onClick={() => setSearchOpen(true)}
                >
                  <Search size={16} strokeWidth={1.75} aria-hidden />
                  <span className="hidden sm:inline">Search</span>
                  <span className="hidden type-xs text-faint xl:inline">/</span>
                </button>

                <button
                  type="button"
                  className="inline-flex size-10 items-center justify-center r-md hover:bg-sunken/80"
                  onClick={toggleTheme}
                  aria-label={resolved === "dark" ? "Switch to light theme" : "Switch to dark theme"}
                >
                  {resolved === "dark" ? <Sun size={18} strokeWidth={1.75} /> : <Moon size={18} strokeWidth={1.75} />}
                </button>

                {/* Notifications bell — real inbox */}
                <DropdownMenu.Root>
                  <DropdownMenu.Trigger
                    className="relative inline-flex size-10 items-center justify-center r-md hover:bg-sunken/80"
                    aria-label={
                      unreadNotificationsList.length
                        ? `Notifications, ${unreadNotificationsList.length} unread`
                        : "Notifications"
                    }
                  >
                    <Bell size={18} strokeWidth={1.75} />
                    {unreadNotificationsList.length > 0 ? (
                      <span className="absolute top-1 right-1 min-w-4 bg-fg px-1 text-center type-xs text-bg r-pill tabular-nums">
                        {unreadNotificationsList.length > 9 ? "9+" : unreadNotificationsList.length}
                      </span>
                    ) : null}
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content
                      align="end"
                      className="z-50 w-80 border border-line bg-surface p-2 text-fg shadow-float r-md"
                    >
                      <p className="px-2 py-2 type-xs text-faint">
                        Unread notifications ({unreadNotificationsList.length})
                      </p>
                      {inboxFailed ? (
                        <p className="px-2 py-3 type-sm text-muted">Notifications could not be loaded.</p>
                      ) : unreadNotificationsList.length === 0 ? (
                        <p className="px-2 py-3 type-sm text-muted">All notifications have been read.</p>
                      ) : (
                        unreadNotificationsList.slice(0, 5).map((notification) => (
                          <DropdownMenu.Item key={notification.id} asChild>
                            <Link
                              to="/notifications"
                              className="block px-2 py-2 type-sm text-fg r-sm outline-none data-[highlighted]:bg-sunken"
                              onClick={() => {
                                void markMyNotificationRead(notification.id)
                                  .then(() => fetchMyNotifications())
                                  .then((r) => setInbox(r))
                                  .catch(() => undefined);
                              }}
                            >
                              <span className="block font-medium text-fg">{notification.title}</span>
                              {notification.createdAt ? (
                                <span className="mt-1 block type-xs text-muted">
                                  {formatDateLabel(notification.createdAt)}
                                </span>
                              ) : null}
                            </Link>
                          </DropdownMenu.Item>
                        ))
                      )}
                      <DropdownMenu.Item asChild>
                        <Link
                          to="/notifications"
                          className="mt-1 block border-t border-line px-2 pt-2.5 pb-1.5 type-sm font-medium text-fg r-sm outline-none data-[highlighted]:bg-sunken"
                        >
                          All notifications
                        </Link>
                      </DropdownMenu.Item>
                    </DropdownMenu.Content>
                  </DropdownMenu.Portal>
                </DropdownMenu.Root>

                {/* Account Dropdown Menu (MU) */}
                <DropdownMenu.Root>
                  <DropdownMenu.Trigger
                    className="inline-flex size-10 items-center justify-center r-pill hover:bg-sunken/80"
                    aria-label="Account menu"
                  >
                    {profile.photoDataUrl ? (
                      <img src={profile.photoDataUrl} alt="" className="size-8 object-cover r-pill" />
                    ) : (
                      <span className="inline-flex size-8 items-center justify-center border border-line bg-surface type-xs font-semibold text-fg r-pill">
                        MU
                      </span>
                    )}
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content
                      align="end"
                      className="z-50 w-60 border border-line bg-surface p-2 text-fg shadow-float r-md"
                    >
                      <p className="px-2 pt-2 pb-0.5 type-sm font-medium text-fg">{displayName}</p>
                      {displayStudentId ? (
                        <p className="mb-1 border-b border-line px-2 pb-2 type-xs tabular-nums text-muted">
                          {displayStudentId}
                        </p>
                      ) : null}

                      <DropdownMenu.Item asChild>
                        <Link
                          to="/profile"
                          className="block px-2 py-2 type-sm text-fg r-sm outline-none data-[highlighted]:bg-sunken"
                        >
                          Profile
                        </Link>
                      </DropdownMenu.Item>

                      <div className="my-1 border-t border-line" />

                      <DropdownMenu.Item asChild>
                        <Link
                          to="/academics"
                          className="block px-2 py-2 type-sm text-fg r-sm outline-none data-[highlighted]:bg-sunken"
                        >
                          Academics
                        </Link>
                      </DropdownMenu.Item>
                      <DropdownMenu.Item asChild>
                        <Link
                          to="/courses"
                          className="block px-2 py-2 type-sm text-fg r-sm outline-none data-[highlighted]:bg-sunken"
                        >
                          Courses
                        </Link>
                      </DropdownMenu.Item>
                      <DropdownMenu.Item asChild>
                        <Link
                          to="/events"
                          className="block px-2 py-2 type-sm text-fg r-sm outline-none data-[highlighted]:bg-sunken"
                        >
                          Events
                        </Link>
                      </DropdownMenu.Item>

                      <div className="my-1 border-t border-line" />

                      <DropdownMenu.Item asChild>
                        <Link
                          to="/settings"
                          className="block px-2 py-2 type-sm text-fg r-sm outline-none data-[highlighted]:bg-sunken"
                        >
                          Settings
                        </Link>
                      </DropdownMenu.Item>
                      <DropdownMenu.Item
                        className="block w-full cursor-pointer px-2 py-2 text-left type-sm text-danger r-sm outline-none data-[highlighted]:bg-sunken"
                        onSelect={() => {
                          void serverSignOut(SESSION_EXPIRED_LOGIN_HREF)
                            .then(() => clearLocalSession())
                            .catch(() => undefined);
                        }}
                      >
                        Sign out
                      </DropdownMenu.Item>
                    </DropdownMenu.Content>
                  </DropdownMenu.Portal>
                </DropdownMenu.Root>
              </div>
            </div>
          </div>
        </header>

        <main id="main" className="flex-1 px-4 py-6 md:px-8 md:py-8">
          <div className="container-app">{children}</div>
        </main>

        {/* Footer */}
        <footer className="mt-12 border-t border-line bg-[#14140F] py-12 text-[#A9A69C] md:py-14">
          <div className="container-app flex flex-col justify-between gap-8 px-4 sm:flex-row sm:items-center md:px-8">
            <div className="space-y-2">
              <div className="flex items-center gap-2.5">
                <span className="inline-flex size-7 items-center justify-center border border-white/15 bg-white/10 type-xs font-semibold text-[#F5F4F0] r-sm">
                  U
                </span>
                <span className="type-sm font-medium text-[#F5F4F0]">UniConnect</span>
              </div>
              <p className="type-xs text-[#A9A69C]">
                © 2026 UniConnect · Metropolitan University Student Academic Portal.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-6">
              <Link
                to="/"
                className="type-sm font-medium text-[#F5F4F0] transition-ui hover:text-[#A9A69C]"
              >
                About Us
              </Link>
              {/*
                No contact links here: the previous mailto/tel/WhatsApp
                links used placeholder addresses (support@uniconnect.edu,
                +8801700000000) with no real destination. They were
                removed rather than shown as if real; add real contact
                details only once the owner confirms them.
              */}
            </div>
          </div>
        </footer>
      </div>

      {/* Mobile Navigation Drawer */}
      <Dialog.Root open={menuOpen} onOpenChange={setMenuOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay fixed inset-0 z-50 lg:hidden" />
          <Dialog.Content
            aria-describedby={undefined}
            className="dialog-panel fixed inset-y-0 left-0 z-50 w-[min(18rem,calc(100%-3rem))] overflow-y-auto border-r border-line bg-surface text-fg shadow-float lg:hidden"
          >
            <Dialog.Title className="sr-only">Menu</Dialog.Title>
            <div className="flex items-center justify-between border-b border-line px-4 py-3">
              <span className="type-sm font-medium text-fg">UniConnect</span>
              <Dialog.Close
                className="inline-flex size-10 items-center justify-center r-md hover:bg-sunken"
                aria-label="Close menu"
              >
                <X size={18} strokeWidth={1.75} />
              </Dialog.Close>
            </div>
            <nav aria-label="Mobile Primary" className="flex flex-col gap-1 p-3">
              {NAV.map((item) => {
                const Icon = item.icon;
                const navLabel = item.to === "/dashboard" ? "Home" : item.label;
                return (
                  <Link
                    key={item.to}
                    to={item.to}
                    activeOptions={{ exact: item.exact }}
                    onClick={() => setMenuOpen(false)}
                    className="flex min-h-11 items-center gap-3 px-3 type-sm text-muted r-md transition-ui hover:bg-sunken hover:text-fg"
                    activeProps={{
                      className:
                        "flex min-h-11 items-center gap-3 bg-sunken px-3 type-sm font-medium text-fg r-md transition-ui",
                    }}
                  >
                    <Icon size={18} strokeWidth={1.75} aria-hidden />
                    <span className="flex-1">{navLabel}</span>
                  </Link>
                );
              })}
            </nav>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <SearchDialog open={searchOpen} onOpenChange={setSearchOpen} />
    </div>
  );
}