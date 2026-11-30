import { Link } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";
import { notifications, type NotificationKind } from "@/data/demo";
import { formatDateLabel } from "@/lib/format";
import { cn } from "@/lib/cn";
import { useAppStore, type NotifPrefs } from "@/lib/store";
import {
  fetchMyNotifications,
  markAllMyNotificationsRead,
  markMyNotificationRead,
  type NotificationRow,
} from "@/lib/notifications-client";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";
import { PrefsFields } from "@/components/prefs-fields";
import { Button } from "@/components/ui/button";

const FILTERS: { id: "all" | NotificationKind; label: string }[] = [
  { id: "all", label: "All" },
  { id: "academic", label: "Academic" },
  { id: "routine", label: "Routine" },
  { id: "announcements", label: "Announcements" },
  { id: "events", label: "Events" },
  { id: "results", label: "Results" },
];

export function NotificationsPage() {
  const prefs = useAppStore((state) => state.prefs);
  const setPrefs = useAppStore((state) => state.setPrefs);
  const readIds = useAppStore((state) => state.readNotificationIds);
  const markNotificationRead = useAppStore((state) => state.markNotificationRead);
  const markNotificationsRead = useAppStore((state) => state.markNotificationsRead);
  const [filter, setFilter] = useState<(typeof FILTERS)[number]["id"]>("all");
  const [showPrefs, setShowPrefs] = useState(false);

  // Server-side inbox (Notification Gap Fix, migration 0018): real
  // routine / result / marks notifications for the signed-in user.
  // Loaded best-effort — the sample list below is untouched and the
  // page still renders if the inbox cannot be reached.
  const [serverNotes, setServerNotes] = useState<NotificationRow[] | null>(null);
  const [serverUnread, setServerUnread] = useState(0);
  const [serverError, setServerError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetchMyNotifications()
      .then((res) => {
        if (cancelled) return;
        setServerNotes(res.notifications);
        setServerUnread(res.unreadCount);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setServerError(err instanceof Error ? err.message : "Could not load your notifications.");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function markServerRead(id: string) {
    try {
      await markMyNotificationRead(id);
    } catch {
      // Read state is a nicety, not the notification itself — a
      // failed mark must not hide the notification.
    }
    setServerNotes((notes) =>
      (notes ?? []).map((n) => (n.id === id ? { ...n, isRead: true } : n)),
    );
    setServerUnread((n) => Math.max(0, n - 1));
  }

  async function markServerAllRead() {
    try {
      await markAllMyNotificationsRead();
    } catch {
      // See markServerRead: never hide notifications over read state.
    }
    setServerNotes((notes) => (notes ?? []).map((n) => ({ ...n, isRead: true })));
    setServerUnread(0);
  }

  const visible = useMemo(() => {
    return notifications.filter((item) => {
      if (!prefs[item.kind]) return false;
      if (filter !== "all" && item.kind !== filter) return false;
      return true;
    });
  }, [filter, prefs]);

  return (
    <div className="flex flex-col gap-8">
      <PageHeader
        kicker="This browser"
        title="Notifications"
        lede="Routine changes, notices, events, and result notes from the sample set. Preferences hide a category. They do not subscribe you to anything."
        actions={
          <Button
            variant="secondary"
            onClick={() => markNotificationsRead(visible.map((item) => item.id))}
            disabled={visible.every((item) => readIds.includes(item.id))}
          >
            Mark visible as read
          </Button>
        }
      />
      {/* Server-side inbox: real routine / result / marks notifications
          for the signed-in user (Notification Gap Fix). The sample list
          below is unchanged; this section is the live inbox. */}
      <section aria-label="Your notifications">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="type-lg font-medium text-fg">
            Your notifications{serverUnread > 0 ? ` (${serverUnread} unread)` : ""}
          </h2>
          {serverNotes && serverNotes.length > 0 ? (
            <Button variant="secondary" onClick={() => void markServerAllRead()} disabled={serverUnread === 0}>
              Mark all as read
            </Button>
          ) : null}
        </div>
        {serverError ? (
          <p className="mt-2 type-sm text-muted">Your notifications could not be loaded ({serverError}). The sample list below is still available.</p>
        ) : serverNotes === null ? (
          <p className="mt-2 type-sm text-muted">Loading your notifications…</p>
        ) : serverNotes.length === 0 ? (
          <p className="mt-2 type-sm text-muted">No notifications yet — routine publications, results, and marks decisions will appear here.</p>
        ) : (
          <ul className="mt-2 border-t border-line">
            {serverNotes.map((item) => (
              <li key={item.id} className="border-b border-line">
                <button
                  type="button"
                  onClick={() => void markServerRead(item.id)}
                  className="block w-full py-4 text-left"
                >
                  <p className="type-xs text-faint">
                    {item.isRead ? "Read · " : "Unread · "}
                    {item.type.replaceAll("_", " ")}
                    {item.createdAt ? ` · ${formatDateLabel(item.createdAt)}` : ""}
                  </p>
                  <p className="mt-1 type-sm font-medium text-fg">{item.title}</p>
                  <p className="mt-1 type-sm text-muted">{item.body}</p>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <div className="flex gap-2 overflow-x-auto" role="tablist" aria-label="Notification type">
        {FILTERS.map((item) => {
          const selected = filter === item.id;
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => setFilter(item.id)}
              className={cn(
                "min-h-11 shrink-0 border px-3 type-sm r-pill",
                selected ? "border-fg bg-fg text-bg" : "border-line text-muted",
              )}
            >
              {item.label}
            </button>
          );
        })}
      </div>
      {visible.length === 0 ? (
        <EmptyState
          title="Nothing in this view."
          body="A category may be turned off in preferences, or the sample list has no items of this type."
        />
      ) : (
        <ul className="border-t border-line">
          {visible.map((item) => {
            const unread = !readIds.includes(item.id);
            return (
              <li key={item.id} className="border-b border-line">
                <Link
                  to={item.href as "/"}
                  onClick={() => markNotificationRead(item.id)}
                  className="block py-4"
                >
                  <p className="type-xs text-faint">
                    {unread ? "Unread · " : "Read · "}
                    {item.kind} · {formatDateLabel(item.date)}
                  </p>
                  <p className="mt-1 type-sm font-medium text-fg">{item.title}</p>
                  <p className="mt-1 type-sm text-muted">{item.body}</p>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
      <section>
        <button type="button" className="type-sm font-medium underline-offset-4 hover:underline" onClick={() => setShowPrefs((value) => !value)} aria-expanded={showPrefs}>
          {showPrefs ? "Hide preferences" : "Notification preferences"}
        </button>
        {showPrefs ? (
          <div className="mt-4">
            <PrefsFields prefs={prefs} onChange={(key: keyof NotifPrefs, value) => setPrefs({ [key]: value })} />
          </div>
        ) : null}
      </section>
    </div>
  );
}
