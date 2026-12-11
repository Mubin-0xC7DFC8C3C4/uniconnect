// Student dashboard — real server data (no demo data, no CGPA).
//
// Everything on this page comes from `fetchMyDashboard()`: the real
// profile, enrolled courses, published routine, published notices /
// events, attendance, and the notifications inbox. CGPA is never
// rendered here (Q-001 unresolved). Sections show loading, empty,
// and error states and never invent data.
import * as Dialog from "@radix-ui/react-dialog";
import { Link, useNavigate } from "@tanstack/react-router";
import { format } from "date-fns";
import {
  ArrowUpRight,
  Bell,
  Check,
  ChevronRight,
  Contrast,
  Download,
  ExternalLink,
  HardDrive,
  LogOut,
  Plug,
  RotateCcw,
  Search,
  Shield,
  SlidersHorizontal,
  Sparkles,
  User,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { formatDateLabel, initials } from "@/lib/format";
import { useNow } from "@/lib/use-now";
import { EmptyState } from "@/components/empty-state";
import { fetchMyDashboard, type MyDashboard } from "@/lib/student/client";
import {
  markAllMyNotificationsRead,
  markMyNotificationRead,
} from "@/lib/notifications-client";
import { signOut } from "@/lib/auth/client";
import { ACCOUNT_DELETED_LOGIN_HREF } from "@/lib/auth/session-expired";
import { DELETION_CONFIRMATION_TEXT } from "@/lib/faculty/deletion-constants";
import {
  fetchMySelfDeletionUsage,
  requestSelfDeletion,
  type MySelfDeletionUsage,
} from "@/lib/registration/self-deletion-client";

type SettingsSectionId =
  | "account"
  | "appearance"
  | "behavior"
  | "notifications"
  | "customize"
  | "apps"
  | "data";

type ThemeMode = "light" | "dark" | "system";

interface WorkspacePrefs {
  theme: ThemeMode;
  language: "en" | "bn";
  compactDensity: boolean;
  defaultLanding: "/dashboard" | "/academics" | "/routine";
  show24HourTime: boolean;
  confirmBeforeReset: boolean;
  noticeBadges: boolean;
  autoMarkNoticeRead: boolean;
}

const SETTINGS_STORAGE_KEY = "uniconnect-workspace-settings-v1";

const DEFAULT_PREFS: WorkspacePrefs = {
  theme: "light",
  language: "en",
  compactDensity: false,
  defaultLanding: "/dashboard",
  show24HourTime: true,
  confirmBeforeReset: true,
  noticeBadges: true,
  autoMarkNoticeRead: true,
};

const SETTINGS_NAV_ITEMS: { id: SettingsSectionId; label: string; icon: typeof User }[] = [
  { id: "account", label: "Account", icon: User },
  { id: "appearance", label: "Appearance", icon: Contrast },
  { id: "behavior", label: "Behavior", icon: SlidersHorizontal },
  { id: "notifications", label: "Notifications", icon: Bell },
  { id: "customize", label: "Customize", icon: Sparkles },
  { id: "apps", label: "Connected Apps", icon: Plug },
  { id: "data", label: "Data Controls", icon: Shield },
];

const LIGHT_ONLY_BLACK_HOVER =
  "[html:not([data-theme=dark]):not(.dark)_&]:hover:border-neutral-950 [html:not([data-theme=dark]):not(.dark)_&]:hover:bg-neutral-950 [html:not([data-theme=dark]):not(.dark)_&]:hover:text-white";

const LIGHT_ONLY_ICON_HOVER =
  "text-muted transition-ui [html:not([data-theme=dark]):not(.dark)_&]:group-hover:text-white";

const HOVER_BLACK_PILL = `group inline-flex h-8 items-center gap-1.5 rounded-full border border-line bg-surface px-3.5 type-xs font-medium text-fg transition-ui hover:bg-sunken ${LIGHT_ONLY_BLACK_HOVER}`;

const HOVER_BLACK_ACTION = `group inline-flex h-9 items-center gap-2 rounded-full border border-line bg-surface px-4 type-xs font-medium text-fg transition-ui hover:bg-sunken ${LIGHT_ONLY_BLACK_HOVER}`;

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday"];

function applyThemeToDocument(mode: ThemeMode) {
  if (typeof window === "undefined") return;
  const root = document.documentElement;
  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const shouldBeDark = mode === "dark" || (mode === "system" && prefersDark);
  root.classList.toggle("dark", shouldBeDark);
  root.setAttribute("data-theme", shouldBeDark ? "dark" : "light");
  try {
    localStorage.setItem("theme", mode);
  } catch {
    // Ignore storage quota restrictions
  }
}

function minutesOfDay(time: string): number {
  const [h, m] = time.split(":").map(Number);
  return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
}

function formatTimeRange(start: string, end: string): string {
  return `${start}–${end}`;
}

export function DashboardPage({ defaultSettingsOpen = false }: { defaultSettingsOpen?: boolean }) {
  const navigate = useNavigate();

  const [data, setData] = useState<MyDashboard | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [signingOut, setSigningOut] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetchMyDashboard()
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const message =
          err instanceof Error ? err.message : "Failed to load your dashboard.";
        setError(message);
        toast.error(message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  const [routineModalOpen, setRoutineModalOpen] = useState(false);
  const [settingsModalOpen, setSettingsModalOpen] = useState(defaultSettingsOpen);
  const [activeSettingsTab, setActiveSettingsTab] = useState<SettingsSectionId>("account");
  const [settingsSearch, setSettingsSearch] = useState("");

  const [prefs, setPrefs] = useState<WorkspacePrefs>(() => {
    if (typeof window === "undefined") return DEFAULT_PREFS;
    const isCurrentlyDark =
      document.documentElement.classList.contains("dark") ||
      document.documentElement.dataset.theme === "dark";
    try {
      const saved = localStorage.getItem(SETTINGS_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as Record<string, unknown>;
        // Drop retired keys (e.g. the removed CGPA mask) from older
        // saved preferences instead of carrying them forward.
        delete parsed.hideCgpaOnDashboard;
        return {
          ...DEFAULT_PREFS,
          ...parsed,
          theme: isCurrentlyDark ? "dark" : "light",
        };
      }
    } catch {
      // Fallback to DOM state
    }
    return { ...DEFAULT_PREFS, theme: isCurrentlyDark ? "dark" : "light" };
  });

  useEffect(() => {
    setSettingsModalOpen(defaultSettingsOpen);
  }, [defaultSettingsOpen]);

  useEffect(() => {
    try {
      localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(prefs));
    } catch {
      // Ignore storage quota errors
    }
  }, [prefs]);

  function handleSettingsOpenChange(open: boolean) {
    setSettingsModalOpen(open);
    if (!open && defaultSettingsOpen) {
      navigate({ to: "/dashboard" });
    }
  }

  function updatePref<K extends keyof WorkspacePrefs>(key: K, value: WorkspacePrefs[K]) {
    setPrefs((prev) => ({ ...prev, [key]: value }));
  }

  function handleThemeChange(mode: ThemeMode) {
    updatePref("theme", mode);
    applyThemeToDocument(mode);
    toast(`Theme set to ${mode === "system" ? "System default" : mode === "dark" ? "Dark" : "Light"}.`);
  }

  async function handleSignOut() {
    if (signingOut) return;
    setSigningOut(true);
    try {
      await signOut("/login");
    } catch {
      toast.error("Sign-out failed. Please try again.");
      setSigningOut(false);
    }
  }

  async function handleMarkNotificationRead(id: string) {
    try {
      await markMyNotificationRead(id);
    } catch {
      // Read state is a nicety, not the notification itself — a
      // failed mark must not hide the notification.
    }
    setData((prev) =>
      prev
        ? {
            ...prev,
            notifications: {
              notifications: prev.notifications.notifications.map((n) =>
                n.id === id ? { ...n, isRead: true } : n,
              ),
              unreadCount: Math.max(
                0,
                prev.notifications.unreadCount -
                  (prev.notifications.notifications.find((n) => n.id === id)?.isRead
                    ? 0
                    : 1),
              ),
            },
          }
        : prev,
    );
  }

  async function handleMarkAllNotificationsRead() {
    try {
      await markAllMyNotificationsRead();
    } catch {
      // See handleMarkNotificationRead: never hide notifications over
      // read state.
    }
    setData((prev) =>
      prev
        ? {
            ...prev,
            notifications: {
              notifications: prev.notifications.notifications.map((n) => ({
                ...n,
                isRead: true,
              })),
              unreadCount: 0,
            },
          }
        : prev,
    );
    toast("All notifications marked as read.");
  }

  function handleExportWorkspaceJson() {
    if (!data) {
      toast.error("Dashboard data is not loaded yet.");
      return;
    }
    const payload = {
      exportedAt: new Date().toISOString(),
      workspace: "Metropolitan University Student Portal",
      profile: {
        name: data.profile.name,
        email: data.profile.email,
        studentId: data.profile.studentId,
        department: data.profile.department,
        batch: data.profile.batch,
        section: data.profile.section,
        sessionName: data.profile.sessionName,
        status: data.profile.status,
      },
      preferences: prefs,
      enrolledCourses: data.courses.courses.map((c) => ({
        code: c.code,
        title: c.title,
        credit: c.credit,
      })),
      totalCredits: data.courses.totalCredits,
      routine: {
        sessionName: data.routine.sessionName,
        versionNo: data.routine.versionNo,
        entries: data.routine.entries.length,
      },
      results: data.results.semesters.map((s) => ({
        semesterName: s.semesterName,
        records: s.records.length,
        creditsCompleted: s.creditsCompleted,
      })),
      notifications: {
        total: data.notifications.notifications.length,
        unreadCount: data.notifications.unreadCount,
      },
    };

    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${displayStudentId || "student"}-workspace-backup.json`;
    link.click();
    URL.revokeObjectURL(url);
    toast("Workspace backup downloaded as JSON.");
  }

  function handleResetBrowserStorage() {
    try {
      localStorage.removeItem(SETTINGS_STORAGE_KEY);
    } catch {
      // Ignore
    }
    setPrefs(DEFAULT_PREFS);
    applyThemeToDocument(DEFAULT_PREFS.theme);
    toast("Workspace preferences reset to defaults.");
  }

  const now = useNow();

  const routineEntries = useMemo(
    () =>
      [...(data?.routine.entries ?? [])].sort(
        (a, b) =>
          a.dayOfWeek - b.dayOfWeek || a.startTime.localeCompare(b.startTime),
      ),
    [data],
  );

  const todayDow = now ? now.getDay() : null;
  const todayEntries =
    todayDow === null
      ? []
      : routineEntries.filter((e) => e.dayOfWeek === todayDow);
  const upcomingEntries = useMemo(() => {
    if (todayDow === null || !now) return [];
    const nowMinutes = now.getHours() * 60 + now.getMinutes();
    return routineEntries
      .filter((e) => {
        const offset = (e.dayOfWeek - todayDow + 7) % 7;
        if (offset === 0) return minutesOfDay(e.startTime) > nowMinutes;
        return true;
      })
      .sort((a, b) => {
        const offsetA = (a.dayOfWeek - todayDow + 7) % 7;
        const offsetB = (b.dayOfWeek - todayDow + 7) % 7;
        return offsetA - offsetB || a.startTime.localeCompare(b.startTime);
      })
      .slice(0, 3);
  }, [routineEntries, todayDow, now]);

  const totalConducted =
    data?.attendance.courses.reduce((sum, c) => sum + c.totalConducted, 0) ?? 0;
  const totalAttended =
    data?.attendance.courses.reduce((sum, c) => sum + c.attended, 0) ?? 0;
  const overallAttendance =
    totalConducted > 0
      ? Math.round((totalAttended / totalConducted) * 1000) / 10
      : null;

  const unreadCount = data?.notifications.unreadCount ?? 0;
  const notifications = data?.notifications.notifications ?? [];
  const notices = data?.notices ?? [];
  const events = data?.events ?? [];

  const normalizedQuery = settingsSearch.trim().toLowerCase();

  const searchableItems: {
    id: string;
    section: string;
    tabId: SettingsSectionId;
    title: string;
    description: string;
  }[] = [
    {
      id: "s-account",
      section: "Account",
      tabId: "account",
      title: "Manage Account & Student Identity",
      description: `${data?.profile?.name || "Student"} · ${data?.profile?.email ?? ""} · ${data?.profile?.studentId || ""}`,
    },
    {
      id: "s-lang",
      section: "Account",
      tabId: "account",
      title: "Workspace Language",
      description: "Switch display language between English and Bangla",
    },
    {
      id: "s-theme",
      section: "Appearance",
      tabId: "appearance",
      title: "Color Mode (Light, Dark, System)",
      description: "Control light surface or dark interface mode",
    },
    {
      id: "s-density",
      section: "Appearance",
      tabId: "appearance",
      title: "Compact Table Density",
      description: "Reduce vertical spacing across courses and routine tables",
    },
    {
      id: "s-landing",
      section: "Behavior",
      tabId: "behavior",
      title: "Default Startup View",
      description: "Choose Home, Academics, or Weekly Routine on launch",
    },
    {
      id: "s-notif",
      section: "Notifications",
      tabId: "notifications",
      title: "Notifications — inbox",
      description:
        "Routine and result notifications delivered to your inbox; mark them read here",
    },
    {
      id: "s-apps",
      section: "Connected Apps",
      tabId: "apps",
      title: "Connected Apps — none connected",
      description: "Google Calendar, GitHub Student and the University LMS are not wired up yet",
    },
    {
      id: "s-data",
      section: "Data Controls",
      tabId: "data",
      title: "Export Workspace Backup & Clear Local Storage",
      description: "Download JSON snapshot or reset browser preferences",
    },
  ];

  const matchingSearchItems = normalizedQuery
    ? searchableItems.filter(
        (item) =>
          item.title.toLowerCase().includes(normalizedQuery) ||
          item.description.toLowerCase().includes(normalizedQuery) ||
          item.section.toLowerCase().includes(normalizedQuery),
      )
    : [];

  if (loading) {
    return (
      <div className="flex flex-col gap-12">
        <p className="type-sm text-muted">Loading your dashboard…</p>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="flex flex-col gap-6">
        <EmptyState
          title="Your dashboard could not be loaded."
          body={error ?? "Try again shortly."}
        />
        <div>
          <button
            type="button"
            onClick={() => setReloadKey((k) => k + 1)}
            className="inline-flex h-9 items-center rounded-full border border-line bg-surface px-4 type-xs font-medium text-fg transition-ui hover:bg-sunken"
          >
            Try again
          </button>
        </div>
      </div>
    );
  }

  const profile = data.profile;
  // The profile comes from the server. It must NEVER fall back to a
  // seed identity: with no real name available the page shows
  // "Student" and leaves ID / batch / section blank, rather than
  // inventing one.
  const displayName = profile.name || "Student";
  const displayStudentId = profile.studentId || "";
  const displayBatch = profile.batch || "";
  const displaySection = profile.section || "";

  return (
    <div className="flex flex-col gap-12">
      {/* Formal Academic Header */}
      <header className="flex flex-col justify-between gap-6 lg:flex-row lg:items-end">
        <div className="measure">
          <p className="type-label">
            {profile.sessionName ? `${profile.sessionName} · ` : ""}METROPOLITAN UNIVERSITY
          </p>
          <h1 className="mt-2 type-3xl font-semibold tracking-tight text-fg">
            Academic Overview
          </h1>
          <p className="mt-3 type-base text-muted">
            {[
              displayName,
              displayStudentId ? `ID: ${displayStudentId}` : null,
              profile.department ?? null,
              profile.sessionName ?? null,
              `${data.courses.totalCredits} credits enrolled`,
            ]
              .filter(Boolean)
              .join(" · ")}
            {now ? ` · ${format(now, "EEEE, d MMMM yyyy")}` : ""}.
          </p>
        </div>

        {/* Action Button Bar */}
        <div className="flex flex-wrap items-center gap-2.5">
          <Link to="/academics" className={HOVER_BLACK_ACTION}>
            <span>Curriculum &amp; Grades</span>
            <ArrowUpRight size={14} strokeWidth={1.75} className={LIGHT_ONLY_ICON_HOVER} />
          </Link>
        </div>
      </header>

      {/* 3-Column Stat Grid */}
      <dl className="grid grid-cols-1 gap-px border border-line bg-line sm:grid-cols-3">
        <Stat
          label="Enrolled courses"
          value={String(data.courses.courses.length)}
          note={
            data.courses.courses.length === 0
              ? "No courses enrolled yet"
              : `${data.courses.totalCredits} credits enrolled`
          }
        />
        <Stat
          label="Unread notifications"
          value={String(unreadCount)}
          note={unreadCount === 0 ? "Inbox is clear" : "In your inbox"}
        />
        <Stat
          label="Overall attendance"
          value={overallAttendance === null ? "—" : `${overallAttendance}%`}
          note={
            overallAttendance === null
              ? "No records yet"
              : `${totalAttended} of ${totalConducted} classes attended`
          }
        />
      </dl>

      {/* Today & Coming Up Schedule Row */}
      <div className="grid items-start gap-10 lg:grid-cols-2">
        <section>
          <div className="flex items-end justify-between gap-4">
            <h2 className="type-lg text-fg">Today</h2>
            <button
              type="button"
              onClick={() => setRoutineModalOpen(true)}
              className={HOVER_BLACK_PILL}
            >
              <span>Full routine</span>
              <ArrowUpRight size={12} className={LIGHT_ONLY_ICON_HOVER} />
            </button>
          </div>
          {!now ? (
            <div className="mt-4 space-y-3" aria-hidden>
              <div className="h-4 w-40 bg-sunken" />
              <div className="h-12 bg-sunken" />
              <div className="h-12 bg-sunken" />
            </div>
          ) : !data.routine.enrolled ? (
            <div className="mt-4">
              <EmptyState
                title="No routine connected yet."
                body="You have no active enrolment, so no timetable can be shown. Once the registrar enrols you, your routine will appear here."
              />
            </div>
          ) : data.routine.versionNo === null ? (
            <div className="mt-4">
              <EmptyState
                title="No routine published yet."
                body="You are enrolled, but the registrar has not published a routine for this session yet."
              />
            </div>
          ) : todayEntries.length === 0 ? (
            <div className="mt-4">
              <EmptyState
                title="No classes scheduled for today."
                body={
                  upcomingEntries.length > 0
                    ? `Next class is ${upcomingEntries[0].courseTitle ?? upcomingEntries[0].courseCode ?? "a class"} on ${upcomingEntries[0].dayName}.`
                    : "No further lectures scheduled for this week."
                }
              />
            </div>
          ) : (
            <ul className="mt-2 divide-y divide-line border-y border-line">
              {todayEntries.map((entry, index) => (
                <li
                  key={`${entry.dayOfWeek}-${entry.startTime}-${entry.courseCode ?? index}`}
                  className="grid gap-1 py-4 sm:grid-cols-[9rem_1fr]"
                >
                  <p className="type-sm text-muted">
                    {formatTimeRange(entry.startTime, entry.endTime)}
                  </p>
                  <div>
                    <p className="type-sm font-medium text-fg">
                      {entry.courseTitle ?? entry.courseCode ?? "Class"}
                    </p>
                    <p className="type-sm text-muted">
                      {entry.courseCode ?? ""}
                      {entry.room ? ` · Room ${entry.room}` : ""}
                      {entry.facultyShortForm ? ` · ${entry.facultyShortForm}` : ""}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section>
          <div className="flex items-end justify-between gap-4">
            <h2 className="type-lg text-fg">Coming up</h2>
            <Link to="/routine" className={HOVER_BLACK_PILL}>
              <span>Weekly view</span>
              <ChevronRight size={13} className={LIGHT_ONLY_ICON_HOVER} />
            </Link>
          </div>
          {!now ? null : !data.routine.enrolled || data.routine.versionNo === null ? (
            <p className="mt-3 type-sm text-muted">No upcoming classes scheduled.</p>
          ) : upcomingEntries.length === 0 ? (
            <p className="mt-3 type-sm text-muted">No upcoming classes scheduled.</p>
          ) : (
            <ul className="mt-2 divide-y divide-line border-y border-line">
              {upcomingEntries.map((entry, index) => (
                <li
                  key={`${entry.dayOfWeek}-${entry.startTime}-${entry.courseCode ?? index}`}
                  className="grid gap-1 py-4 sm:grid-cols-[9rem_1fr]"
                >
                  <p className="type-sm text-muted">
                    {entry.dayName}, {entry.startTime}
                  </p>
                  <div>
                    <p className="type-sm font-medium text-fg">
                      {entry.courseTitle ?? entry.courseCode ?? "Class"}
                    </p>
                    <p className="type-sm text-muted">
                      {formatTimeRange(entry.startTime, entry.endTime)}
                      {entry.room ? ` · Room ${entry.room}` : ""}
                    </p>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {/* Text-only Notices Section */}
      <section className="border-t border-line pt-10">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <h2 className="type-2xl text-fg">Latest notices and news</h2>
          <Link to="/notices" className={HOVER_BLACK_ACTION}>
            <span>Read all notices</span>
            <ChevronRight size={15} strokeWidth={1.75} className={LIGHT_ONLY_ICON_HOVER} />
          </Link>
        </div>

        {notices.length === 0 ? (
          <div className="mt-7">
            <EmptyState
              title="No notices published yet."
              body="Notices from the university will appear here once they are published."
            />
          </div>
        ) : (
          <div className="mt-7 grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-4">
            {notices.map((notice) => (
              <Link
                key={notice.id}
                to="/notices"
                search={{ notice: notice.id }}
                className="group flex flex-col rounded-xl border border-line bg-surface p-5 transition-ui hover:border-fg/40"
              >
                <div className="flex flex-wrap items-center gap-2">
                  {notice.category ? (
                    <span className="border border-line bg-sunken px-2 py-0.5 text-[11px] text-muted r-sm">
                      {notice.category}
                    </span>
                  ) : null}
                  {notice.publishedAt ? (
                    <span className="type-xs text-faint">
                      {formatDateLabel(notice.publishedAt)}
                    </span>
                  ) : null}
                </div>
                <h3 className="mt-3 line-clamp-3 type-base font-medium leading-snug text-fg underline-offset-4 group-hover:underline">
                  {notice.title}
                </h3>
                <p className="mt-2 line-clamp-3 type-sm text-muted">{notice.body}</p>
              </Link>
            ))}
          </div>
        )}
      </section>

      {/* Text-only Events Section */}
      <section className="border-t border-line pt-10">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <h2 className="type-2xl text-fg">Upcoming campus events</h2>
          <Link to="/events" className={HOVER_BLACK_ACTION}>
            <span>View all events</span>
            <ChevronRight size={15} strokeWidth={1.75} className={LIGHT_ONLY_ICON_HOVER} />
          </Link>
        </div>

        {events.length === 0 ? (
          <div className="mt-7">
            <EmptyState
              title="No events published yet."
              body="Campus events will appear here once they are published."
            />
          </div>
        ) : (
          <div className="mt-7 grid grid-cols-1 gap-6 sm:grid-cols-2 lg:grid-cols-4">
            {events.map((event) => (
              <Link
                key={event.id}
                to="/events"
                search={{ event: event.id }}
                className="group flex flex-col rounded-xl border border-line bg-surface p-5 transition-ui hover:border-fg/40"
              >
                <div className="flex flex-wrap items-center gap-2">
                  {event.category ? (
                    <span className="border border-line bg-sunken px-2 py-0.5 text-[11px] text-muted r-sm">
                      {event.category}
                    </span>
                  ) : null}
                  {event.startsAt ? (
                    <span className="type-xs text-faint">
                      {formatDateLabel(event.startsAt)}
                    </span>
                  ) : null}
                </div>
                <h3 className="mt-3 line-clamp-2 type-base font-medium leading-snug text-fg underline-offset-4 group-hover:underline">
                  {event.title}
                </h3>
                <p className="mt-2 line-clamp-3 type-sm text-muted">{event.body}</p>
                {event.venue ? (
                  <p className="mt-3 type-xs text-faint">{event.venue}</p>
                ) : null}
              </Link>
            ))}
          </div>
        )}
      </section>

      {/* Notifications (replaces the demo Reminders grid) */}
      <section className="border-t border-line pt-10">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <h2 className="type-2xl text-fg">Notifications</h2>
            <span className="border border-line bg-sunken px-2.5 py-0.5 type-xs font-medium text-muted r-pill tabular-nums">
              {unreadCount > 0 ? `${unreadCount} unread` : "All caught up"}
            </span>
          </div>
          {notifications.length > 0 ? (
            <button
              type="button"
              onClick={() => void handleMarkAllNotificationsRead()}
              disabled={unreadCount === 0}
              className={HOVER_BLACK_PILL}
            >
              <Check size={12} className={LIGHT_ONLY_ICON_HOVER} />
              <span>Mark all as read</span>
            </button>
          ) : null}
        </div>

        {notifications.length === 0 ? (
          <div className="mt-6">
            <EmptyState
              title="No notifications yet."
              body="Routine and result notifications will appear here once the university publishes something for you."
            />
          </div>
        ) : (
          <ul className="mt-6 divide-y divide-line border-y border-line">
            {notifications.map((item) => (
              <li key={item.id} className="flex items-start justify-between gap-4 py-4">
                <div className="min-w-0">
                  <p className="flex items-center gap-2 type-sm font-medium text-fg">
                    {!item.isRead ? (
                      <span
                        className="size-2 shrink-0 rounded-full bg-fg"
                        aria-label="Unread"
                      />
                    ) : null}
                    <span className="truncate">{item.title}</span>
                  </p>
                  <p className="mt-1 type-sm text-muted">{item.body}</p>
                  {item.createdAt ? (
                    <p className="mt-1 type-xs text-faint">
                      {formatDateLabel(item.createdAt)}
                    </p>
                  ) : null}
                </div>
                {!item.isRead ? (
                  <button
                    type="button"
                    onClick={() => void handleMarkNotificationRead(item.id)}
                    className={`${HOVER_BLACK_PILL} shrink-0`}
                  >
                    <span>Mark read</span>
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        <p className="mt-4">
          <Link to="/notifications" className="type-sm font-medium text-fg underline underline-offset-4">
            View all notifications
          </Link>
        </p>
      </section>

      {/* =========================================================
          UNICONNECT SETTINGS FLOATING MODAL
         ========================================================= */}
      <Dialog.Root open={settingsModalOpen} onOpenChange={handleSettingsOpenChange}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay fixed inset-0 z-50 bg-black/50 backdrop-blur-xs" />
          <Dialog.Content
            aria-describedby={undefined}
            className="dialog-panel fixed top-1/2 left-1/2 z-50 flex h-[36rem] max-h-[88dvh] w-[min(54rem,calc(100%-1.5rem))] -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-2xl border border-line bg-surface text-fg shadow-2xl md:flex-row"
          >
            {/* LEFT SIDEBAR */}
            <aside className="flex w-full shrink-0 flex-col border-b border-line bg-bg/60 p-3.5 md:w-60 md:border-r md:border-b-0 md:p-4">
              <div className="flex items-center gap-2">
                <div className="relative flex-1">
                  <Search
                    size={14}
                    strokeWidth={1.75}
                    className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted"
                  />
                  <input
                    type="search"
                    value={settingsSearch}
                    onChange={(event) => setSettingsSearch(event.target.value)}
                    placeholder="Search"
                    aria-label="Search settings"
                    className="h-9 w-full rounded-xl border border-line bg-surface pr-3 pl-8.5 type-sm text-fg placeholder:text-muted focus:border-fg/40 focus:outline-none"
                  />
                </div>

                <Dialog.Close
                  className={`inline-flex size-9 shrink-0 items-center justify-center rounded-xl border border-line bg-surface text-muted transition-ui hover:bg-sunken ${LIGHT_ONLY_BLACK_HOVER} md:hidden`}
                  aria-label="Close settings"
                >
                  <X size={16} />
                </Dialog.Close>
              </div>

              <nav
                aria-label="Settings categories"
                className="mt-3 flex gap-1 overflow-x-auto pb-1 md:mt-4 md:flex-col md:overflow-visible md:pb-0"
              >
                {SETTINGS_NAV_ITEMS.map((item) => {
                  const Icon = item.icon;
                  const isActive = !normalizedQuery && activeSettingsTab === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        setSettingsSearch("");
                        setActiveSettingsTab(item.id);
                      }}
                      className={`group flex shrink-0 items-center gap-3 rounded-xl px-3 py-2 text-left type-sm font-medium transition-ui hover:bg-sunken/70 ${LIGHT_ONLY_BLACK_HOVER} ${
                        isActive ? "bg-sunken text-fg" : "text-muted"
                      }`}
                    >
                      <Icon
                        size={15}
                        strokeWidth={1.75}
                        className={`transition-ui [html:not([data-theme=dark]):not(.dark)_&]:group-hover:text-white ${
                          isActive ? "text-fg" : "text-muted"
                        }`}
                      />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </nav>
            </aside>

            {/* RIGHT CONTENT PANE */}
            <div className="flex min-h-0 min-w-0 flex-1 flex-col justify-between">
              <div className="flex-1 overflow-y-auto p-5 sm:p-6 md:p-7">
                <div className="flex items-center justify-between gap-4">
                  <Dialog.Title className="type-lg font-medium text-fg">
                    {normalizedQuery
                      ? "Search Results"
                      : SETTINGS_NAV_ITEMS.find((i) => i.id === activeSettingsTab)?.label ?? "Account"}
                  </Dialog.Title>

                  <Dialog.Close
                    className={`hidden size-8 items-center justify-center rounded-full border border-line bg-bg text-muted transition-ui hover:bg-sunken md:inline-flex ${LIGHT_ONLY_BLACK_HOVER}`}
                    aria-label="Close settings"
                  >
                    <X size={15} />
                  </Dialog.Close>
                </div>

                {/* LIVE SEARCH VIEW */}
                {normalizedQuery ? (
                  <div className="mt-5">
                    {matchingSearchItems.length === 0 ? (
                      <div className="rounded-xl border border-line bg-bg/50 p-6 text-center">
                        <p className="type-sm font-medium text-fg">No matching settings</p>
                        <p className="mt-1 type-xs text-muted">
                          Try searching for theme, notifications, language, or backup.
                        </p>
                      </div>
                    ) : (
                      <div className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-bg/50">
                        {matchingSearchItems.map((match) => (
                          <div
                            key={match.id}
                            className="flex items-center justify-between gap-4 px-4 py-3"
                          >
                            <div>
                              <p className="text-[11px] text-muted">{match.section}</p>
                              <p className="type-sm font-medium text-fg">{match.title}</p>
                              <p className="type-xs text-muted">{match.description}</p>
                            </div>
                            <button
                              type="button"
                              onClick={() => {
                                setActiveSettingsTab(match.tabId);
                                setSettingsSearch("");
                              }}
                              className={HOVER_BLACK_PILL}
                            >
                              <span>Open</span>
                              <ArrowUpRight size={12} className={LIGHT_ONLY_ICON_HOVER} />
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                ) : null}

                {/* 1. ACCOUNT TAB */}
                {!normalizedQuery && activeSettingsTab === "account" ? (
                  <div className="mt-5 space-y-5">
                    <div>
                      <p className="mb-2 type-xs font-medium text-muted">Account</p>
                      <div className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-bg/50">
                        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                          <div className="flex items-center gap-3">
                            <div className="flex size-10 items-center justify-center rounded-full border border-line bg-sunken type-sm font-medium text-fg">
                              {displayName === "Student" ? "MU" : initials(displayName)}
                            </div>
                            <div>
                              <p className="type-sm font-medium text-fg">{displayName}</p>
                              <p className="type-xs text-muted">{profile.email ?? "—"}</p>
                            </div>
                          </div>

                          <div className="flex items-center gap-2">
                            <Link
                              to="/profile"
                              onClick={() => handleSettingsOpenChange(false)}
                              className={HOVER_BLACK_PILL}
                            >
                              <span>Manage Account</span>
                              <ExternalLink size={12} strokeWidth={1.75} className={LIGHT_ONLY_ICON_HOVER} />
                            </Link>
                            <button
                              type="button"
                              onClick={() => void handleSignOut()}
                              disabled={signingOut}
                              className={HOVER_BLACK_PILL}
                            >
                              <LogOut size={12} strokeWidth={1.75} className={LIGHT_ONLY_ICON_HOVER} />
                              <span>{signingOut ? "Signing out…" : "Sign out"}</span>
                            </button>
                          </div>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                          <div>
                            <p className="type-sm font-medium text-fg">Registrar Student ID</p>
                            <p className="type-xs text-muted">
                              {displayStudentId || "No student ID on file"} · Batch{" "}
                              {displayBatch || "—"} (Sec {displaySection || "—"})
                            </p>
                          </div>
                          <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-3.5 py-1.5 type-xs font-medium text-fg">
                            {profile.status ?? "—"}
                          </span>
                        </div>

                        <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                          <p className="type-sm font-medium text-fg">Department</p>
                          <p className="type-sm text-muted">{profile.department ?? "—"}</p>
                        </div>
                      </div>
                    </div>

                    <div>
                      <p className="mb-2 type-xs font-medium text-muted">App</p>
                      <div className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-bg/50">
                        <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                          <p className="type-sm font-medium text-fg">Language</p>
                          <select
                            aria-label="Language"
                            value={prefs.language}
                            onChange={(event) => {
                              const next = event.target.value as "en" | "bn";
                              updatePref("language", next);
                              toast(
                                next === "bn"
                                  ? "Language set to Bangla."
                                  : "Language set to English.",
                              );
                            }}
                            className={`h-8 rounded-full border border-line bg-surface px-3.5 type-xs font-medium text-fg transition-ui hover:bg-sunken focus:outline-none ${LIGHT_ONLY_BLACK_HOVER}`}
                          >
                            <option value="en">English</option>
                            <option value="bn">বাংলা (Bangla)</option>
                          </select>
                        </div>
                      </div>
                    </div>

                    <div>
                      <p className="mb-2 type-xs font-medium text-muted">Enrollment</p>
                      <div className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-bg/50">
                        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                          <div>
                            <p className="type-sm font-medium text-fg">
                              {profile.sessionName ?? "No session yet"}
                            </p>
                            <p className="type-xs text-muted">
                              {profile.enrolled
                                ? `${data.courses.courses.length} courses · ${data.courses.totalCredits} credits enrolled`
                                : "Not enrolled yet"}
                            </p>
                          </div>
                          <Link
                            to="/academics"
                            onClick={() => handleSettingsOpenChange(false)}
                            className={HOVER_BLACK_PILL}
                          >
                            <span>Academic Overview</span>
                            <ArrowUpRight size={12} className={LIGHT_ONLY_ICON_HOVER} />
                          </Link>
                        </div>
                      </div>
                    </div>

                    <StudentSelfDeletionSection />
                  </div>
                ) : null}

                {/* 2. APPEARANCE TAB */}
                {!normalizedQuery && activeSettingsTab === "appearance" ? (
                  <div className="mt-5 space-y-5">
                    <div>
                      <p className="mb-2 type-xs font-medium text-muted">Theme</p>
                      <div className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-bg/50">
                        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                          <div>
                            <p className="type-sm font-medium text-fg">Color Mode</p>
                            <p className="type-xs text-muted">
                              Switch between Light, Dark, or System preference
                            </p>
                          </div>

                          <div className="inline-flex rounded-full border border-line bg-surface p-0.5">
                            {(["light", "dark", "system"] as const).map((mode) => {
                              const active = prefs.theme === mode;
                              return (
                                <button
                                  key={mode}
                                  type="button"
                                  onClick={() => handleThemeChange(mode)}
                                  className={`rounded-full px-3 py-1 type-xs font-medium capitalize transition-ui ${LIGHT_ONLY_BLACK_HOVER} ${
                                    active
                                      ? "bg-sunken text-fg"
                                      : "text-muted hover:text-fg"
                                  }`}
                                >
                                  {mode}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        <ModalToggleRow
                          title="Compact table density"
                          description="Tighter spacing across course syllabi and routine tables"
                          checked={prefs.compactDensity}
                          onChange={(checked) => updatePref("compactDensity", checked)}
                        />
                      </div>
                    </div>
                  </div>
                ) : null}

                {/* 3. BEHAVIOR TAB */}
                {!normalizedQuery && activeSettingsTab === "behavior" ? (
                  <div className="mt-5 space-y-5">
                    <div>
                      <p className="mb-2 type-xs font-medium text-muted">Workspace Behavior</p>
                      <div className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-bg/50">
                        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                          <div>
                            <p className="type-sm font-medium text-fg">Default startup view</p>
                            <p className="type-xs text-muted">Primary page opened on launch</p>
                          </div>

                          <select
                            aria-label="Default startup view"
                            value={prefs.defaultLanding}
                            onChange={(event) => {
                              updatePref(
                                "defaultLanding",
                                event.target.value as WorkspacePrefs["defaultLanding"],
                              );
                              toast("Default startup view updated.");
                            }}
                            className={`h-8 rounded-full border border-line bg-surface px-3.5 type-xs font-medium text-fg transition-ui hover:bg-sunken focus:outline-none ${LIGHT_ONLY_BLACK_HOVER}`}
                          >
                            <option value="/dashboard">Home</option>
                            <option value="/academics">Academic Overview</option>
                            <option value="/routine">Weekly Routine</option>
                          </select>
                        </div>

                        <ModalToggleRow
                          title="24-hour academic clock"
                          description="Show class slots in 24-hour format"
                          checked={prefs.show24HourTime}
                          onChange={(checked) => updatePref("show24HourTime", checked)}
                        />

                        <ModalToggleRow
                          title="Auto-mark notices read on open"
                          description="Clear unread badge immediately when clicking a notice"
                          checked={prefs.autoMarkNoticeRead}
                          onChange={(checked) => updatePref("autoMarkNoticeRead", checked)}
                        />
                      </div>
                    </div>
                  </div>
                ) : null}

                {/* 4. NOTIFICATIONS TAB */}
                {!normalizedQuery && activeSettingsTab === "notifications" ? (
                  <div className="mt-5 space-y-5">
                    <div>
                      <p className="mb-2 type-xs font-medium text-muted">Inbox</p>
                      <div className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-bg/50">
                        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                          <div>
                            <p className="type-sm font-medium text-fg">
                              {unreadCount} unread notification{unreadCount === 1 ? "" : "s"}
                            </p>
                            <p className="type-xs text-muted">
                              {notifications.length} notification{notifications.length === 1 ? "" : "s"} in
                              your inbox, from routine and result publications.
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => void handleMarkAllNotificationsRead()}
                            disabled={unreadCount === 0}
                            className={HOVER_BLACK_PILL}
                          >
                            <Check size={12} className={LIGHT_ONLY_ICON_HOVER} />
                            <span>Mark all as read</span>
                          </button>
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                          <div>
                            <p className="type-sm font-medium text-fg">View inbox</p>
                            <p className="type-xs text-muted">
                              Open the full notifications page
                            </p>
                          </div>
                          <Link
                            to="/notifications"
                            onClick={() => handleSettingsOpenChange(false)}
                            className={HOVER_BLACK_PILL}
                          >
                            <span>Open inbox</span>
                            <ArrowUpRight size={12} className={LIGHT_ONLY_ICON_HOVER} />
                          </Link>
                        </div>
                      </div>
                    </div>
                  </div>
                ) : null}

                {/* 5. CUSTOMIZE TAB */}
                {!normalizedQuery && activeSettingsTab === "customize" ? (
                  <div className="mt-5 space-y-5">
                    <div>
                      <p className="mb-2 type-xs font-medium text-muted">Home Display</p>
                      <div className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-bg/50">
                        <ModalToggleRow
                          title="Confirm before resetting storage"
                          description="Ask before clearing local browser preferences"
                          checked={prefs.confirmBeforeReset}
                          onChange={(checked) => updatePref("confirmBeforeReset", checked)}
                        />
                      </div>
                    </div>
                  </div>
                ) : null}

                {/* 6. CONNECTED APPS TAB */}
                {!normalizedQuery && activeSettingsTab === "apps" ? (
                  <div className="mt-5 space-y-5">
                    {/* The Google Calendar / GitHub Student / LMS
                        toggles were removed 2026-11-28 — they defaulted
                        to "Connected" with no integration behind them.
                        The .ics export went with them: it was built
                        from the sample timetable, which no longer
                        exists as a routine. */}
                    <EmptyState
                      title="No apps connected."
                      body="Google Calendar, GitHub Student, and the University LMS are not connected — no integration exists yet. Nothing here syncs your schedule anywhere."
                    />
                  </div>
                ) : null}

                {/* 7. DATA CONTROLS TAB */}
                {!normalizedQuery && activeSettingsTab === "data" ? (
                  <div className="mt-5 space-y-5">
                    <div>
                      <p className="mb-2 type-xs font-medium text-muted">Storage &amp; Backups</p>
                      <div className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-bg/50">
                        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                          <div>
                            <p className="type-sm font-medium text-fg">Export workspace JSON</p>
                            <p className="type-xs text-muted">Save your dashboard data and preferences</p>
                          </div>
                          <button
                            type="button"
                            onClick={handleExportWorkspaceJson}
                            className={HOVER_BLACK_PILL}
                          >
                            <Download size={12} className={LIGHT_ONLY_ICON_HOVER} />
                            <span>Download JSON</span>
                          </button>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                          <div>
                            <p className="type-sm font-medium text-fg">Mark all notifications read</p>
                            <p className="type-xs text-muted">
                              {unreadCount} unread · {notifications.length} total
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() => void handleMarkAllNotificationsRead()}
                            disabled={unreadCount === 0}
                            className={HOVER_BLACK_PILL}
                          >
                            <Check size={12} className={LIGHT_ONLY_ICON_HOVER} />
                            <span>Mark Read</span>
                          </button>
                        </div>

                        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                          <div>
                            <p className="type-sm font-medium text-danger">Reset preferences</p>
                            <p className="type-xs text-muted">Restore default local settings</p>
                          </div>
                          <button
                            type="button"
                            onClick={handleResetBrowserStorage}
                            className={`group inline-flex h-8 items-center gap-1.5 rounded-full border border-danger/40 bg-surface px-3.5 type-xs font-medium text-danger transition-ui hover:bg-sunken ${LIGHT_ONLY_BLACK_HOVER}`}
                          >
                            <RotateCcw size={12} />
                            <span>Reset</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>
                ) : null}
              </div>

              {/* BOTTOM STATUS BAR */}
              <footer className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-line bg-bg/60 px-5 py-3 sm:px-6">
                <div className="flex items-center gap-2 type-xs text-muted">
                  <HardDrive size={13} strokeWidth={1.75} className="shrink-0 text-fg" />
                  <span>
                    <strong className="font-medium text-fg">Browser-local storage</strong> · Auto-saved on this device
                  </span>
                </div>

                <button
                  type="button"
                  onClick={handleExportWorkspaceJson}
                  className={HOVER_BLACK_PILL}
                >
                  Export Backup
                </button>
              </footer>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Full Routine Popup Modal */}
      <Dialog.Root open={routineModalOpen} onOpenChange={setRoutineModalOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="dialog-overlay fixed inset-0 z-50 bg-black/50 backdrop-blur-xs" />
          <Dialog.Content
            aria-describedby={undefined}
            className="dialog-panel fixed top-1/2 left-1/2 z-50 max-h-[90dvh] w-[min(56rem,calc(100%-2rem))] -translate-x-1/2 -translate-y-1/2 overflow-y-auto border border-line bg-surface p-6 shadow-float r-lg md:p-8"
          >
            <div className="flex items-start justify-between gap-4 border-b border-line pb-5">
              <div>
                <p className="type-label text-muted">
                  {profile.department
                    ? `Metropolitan University · Department of ${profile.department}`
                    : "Metropolitan University"}
                </p>
                <Dialog.Title className="mt-1.5 type-xl font-medium text-fg">
                  Class Schedule
                </Dialog.Title>
              </div>

              <div className="flex items-center gap-2">
                <Link
                  to="/routine"
                  onClick={() => setRoutineModalOpen(false)}
                  className={HOVER_BLACK_PILL}
                >
                  <span>Full page</span>
                  <ArrowUpRight size={13} className={LIGHT_ONLY_ICON_HOVER} />
                </Link>
                <Dialog.Close
                  className={`inline-flex size-8 items-center justify-center rounded-full border border-line bg-bg text-muted transition-ui hover:bg-sunken ${LIGHT_ONLY_BLACK_HOVER}`}
                  aria-label="Close routine modal"
                >
                  <X size={15} />
                </Dialog.Close>
              </div>
            </div>

            <div className="mt-6">
              {!data.routine.enrolled ? (
                <EmptyState
                  title="No routine connected yet."
                  body="You have no active enrolment, so no timetable can be shown. Once the registrar enrols you in a batch and section and publishes a routine, it will appear here and on the Routine page."
                />
              ) : data.routine.versionNo === null ? (
                <EmptyState
                  title="No routine published yet."
                  body="You are enrolled, but the registrar has not published a routine for this session yet."
                />
              ) : routineEntries.length === 0 ? (
                <EmptyState
                  title="No classes in the published routine."
                  body={`The current routine (version ${data.routine.versionNo}) has no classes for your batch and section.`}
                />
              ) : (
                <div className="space-y-6">
                  <p className="type-sm text-muted">
                    Batch {data.routine.batchNo ?? "—"} · Section {data.routine.section ?? "—"}
                    {data.routine.sessionName ? ` · ${data.routine.sessionName}` : ""}
                    {` · Routine version ${data.routine.versionNo}`}
                    {data.routine.publishedAt
                      ? ` · published ${formatDateLabel(data.routine.publishedAt)}`
                      : ""}
                  </p>
                  {DAY_NAMES.map((day, dayIndex) => {
                    const dayEntries = routineEntries.filter(
                      (e) => e.dayOfWeek === dayIndex,
                    );
                    if (dayEntries.length === 0) return null;
                    return (
                      <div key={day}>
                        <h3 className="type-base font-medium text-fg">{day}</h3>
                        <ul className="mt-2 divide-y divide-line border-y border-line">
                          {dayEntries.map((entry, index) => (
                            <li
                              key={`${entry.startTime}-${entry.courseCode ?? index}`}
                              className="grid gap-1 py-3 sm:grid-cols-[9rem_1fr]"
                            >
                              <p className="type-sm text-muted">
                                {formatTimeRange(entry.startTime, entry.endTime)}
                              </p>
                              <div>
                                <p className="type-sm font-medium text-fg">
                                  {entry.courseTitle ?? entry.courseCode ?? "Class"}
                                </p>
                                <p className="type-sm text-muted">
                                  {entry.courseCode ?? ""}
                                  {entry.room ? ` · Room ${entry.room}` : ""}
                                  {entry.facultyShortForm
                                    ? ` · ${entry.facultyShortForm}`
                                    : ""}
                                </p>
                              </div>
                            </li>
                          ))}
                        </ul>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </div>
  );
}

function ModalToggleRow({
  title,
  description,
  checked,
  onChange,
}: {
  title: string;
  description: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <div className="flex items-center justify-between gap-4 px-4 py-3.5">
      <div>
        <p className="type-sm font-medium text-fg">{title}</p>
        <p className="type-xs text-muted">{description}</p>
      </div>

      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={title}
        onClick={() => onChange(!checked)}
        className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-ui ${
          checked ? "border-fg bg-fg" : "border-line bg-sunken"
        }`}
      >
        <span
          className={`inline-block size-4 rounded-full transition-transform duration-200 ${
            checked ? "translate-x-5.5 bg-bg" : "translate-x-1 bg-muted"
          }`}
        />
      </button>
    </div>
  );
}

function Stat({ label, value, note }: { label: string; value: string; note: string }) {
  return (
    <div className="bg-bg px-4 py-4">
      <dt className="type-label">{label}</dt>
      <dd className="mt-2 type-xl tabular-nums text-fg">{value}</dd>
      <p className="mt-1 type-xs text-faint">{note}</p>
    </div>
  );
}

/**
 * Student self-deletion — Danger zone at the bottom of the Settings
 * Account tab (Part 2, owner directive 2026-12-12 ~01:11 +06).
 *
 * Mirrors the faculty DeletionSection
 * (`src/pages/faculty/faculty-settings-page.tsx`): a preservation
 * notice, password re-entry, typing the exact confirmation phrase,
 * an optional reason, and a danger button. The deletion is immediate
 * anonymization (not a request for admin review): the name, email,
 * phone and ID images are removed, the account is kept only as an
 * anonymized record, and enrolments, results, CGPA and the audit
 * trail are preserved exactly as they are. After deleting, the
 * student can sign up again with the same email and student ID — up
 * to 5 times; on the 6th attempt the sign-up is refused and the
 * admin must grant an extra cycle. The section shows the count and
 * hides the form once the cap is reached (or the profile is not
 * active).
 */
function StudentSelfDeletionSection() {
  const [usage, setUsage] = useState<MySelfDeletionUsage | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [confirmation, setConfirmation] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchMySelfDeletionUsage()
      .then((result) => {
        if (!cancelled) setUsage(result);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setUsageError(err instanceof Error ? err.message : "Could not load deletion info.");
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await requestSelfDeletion({
        password,
        confirmation,
        reason: reason || undefined,
      });
      toast(
        `Your account has been deleted. This was self-deletion ${result.cycleNo} of ${result.maxCycles} — you can sign up again with the same email and student ID.`,
      );
      // Sessions are revoked server-side; sign out locally and land
      // on the login page with the deletion notice.
      await signOut(ACCOUNT_DELETED_LOGIN_HREF);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not delete your account.";
      setError(message);
      toast.error(message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <p className="mb-2 type-xs font-medium text-danger">Danger zone</p>
      <div className="overflow-hidden rounded-xl border border-danger/40 bg-bg/50 px-4 py-3.5">
        <p className="type-sm font-medium text-fg">Delete my account</p>
        {usageError ? (
          <p className="mt-1 type-xs text-muted">{usageError}</p>
        ) : usage ? (
          <p className="mt-1 type-xs text-muted">
            You have used {usage.cyclesUsed} of {usage.maxCycles} self-deletions
            {usage.extraGranted > 0 ? ` (${usage.extraGranted} extra granted by the admin)` : ""}.{" "}
            {usage.cyclesRemaining > 0
              ? `You can delete and sign up again ${usage.cyclesRemaining} more time${usage.cyclesRemaining === 1 ? "" : "s"}.`
              : "You have used all 5 self-deletions — please contact the admin to sign up again."}
          </p>
        ) : (
          <p className="mt-1 type-xs text-muted">Loading your deletion info…</p>
        )}
        {usage && !usage.canDelete ? (
          <p className="mt-3 type-sm text-muted">
            {usage.profileStatus !== "active"
              ? "Account deletion is available once your account is active."
              : "You have used all 5 self-deletions. Please contact the admin if you need to sign up again."}
          </p>
        ) : usage?.canDelete ? (
          <form onSubmit={submit} className="mt-3 flex flex-col gap-3">
            <div
              className="rounded-xl border border-line bg-sunken px-4 py-3 type-sm"
              role="note"
              aria-label="What happens to your data"
            >
              <p className="font-medium text-fg">What happens when you delete your account</p>
              <ul className="mt-1 list-disc space-y-1 pl-5 text-muted">
                <li>
                  Your name, email address, phone number and ID images are removed. Your account is kept
                  only as an anonymized record, so nothing that references it breaks.
                </li>
                <li>
                  Your academic history is preserved exactly as it is: enrolments, results, CGPA and the
                  audit trail.
                </li>
                <li>
                  Your sessions are revoked and you cannot sign in again. You can sign up again with the
                  same email and student ID — up to 5 times in total.
                </li>
              </ul>
            </div>

            <label className="flex flex-col gap-1 type-sm">
              <span className="font-medium text-fg">Your password</span>
              <input
                type="password"
                className="h-9 w-full rounded-xl border border-line bg-surface px-3 type-sm text-fg placeholder:text-muted focus:border-fg/40 focus:outline-none"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                required
                autoComplete="current-password"
              />
              <span className="type-xs text-muted">
                Re-enter your password to confirm this deletion is really from you.
              </span>
            </label>

            <label className="flex flex-col gap-1 type-sm">
              <span className="font-medium text-fg">
                Type <code>{DELETION_CONFIRMATION_TEXT}</code> to confirm
              </span>
              <input
                type="text"
                className="h-9 w-full rounded-xl border border-line bg-surface px-3 type-sm text-fg placeholder:text-muted focus:border-fg/40 focus:outline-none"
                value={confirmation}
                onChange={(event) => setConfirmation(event.target.value)}
                placeholder={DELETION_CONFIRMATION_TEXT}
                required
                autoComplete="off"
              />
            </label>

            <label className="flex flex-col gap-1 type-sm">
              <span className="font-medium text-fg">Reason (optional)</span>
              <textarea
                className="w-full rounded-xl border border-line bg-surface px-3 py-2 type-sm text-fg placeholder:text-muted focus:border-fg/40 focus:outline-none"
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                maxLength={500}
                rows={3}
              />
            </label>

            {error ? (
              <p className="type-sm text-danger" role="alert">
                {error}
              </p>
            ) : null}

            <div>
              <button
                type="submit"
                disabled={busy}
                className="inline-flex h-9 items-center rounded-full bg-danger px-4 type-xs font-medium text-white transition-ui disabled:opacity-50"
              >
                {busy ? "Deleting…" : "Delete my account"}
              </button>
            </div>
          </form>
        ) : null}
      </div>
    </div>
  );
}
