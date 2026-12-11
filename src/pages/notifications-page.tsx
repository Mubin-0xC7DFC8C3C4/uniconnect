import { useEffect, useMemo, useState } from "react";
import { formatDateLabel } from "@/lib/format";
import { cn } from "@/lib/cn";
import {
  fetchMyNotifications,
  markAllMyNotificationsRead,
  markMyNotificationRead,
  type NotificationRow,
} from "@/lib/notifications-client";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";

type FilterId = "all" | "academic" | "routine" | "results" | "events";

const FILTERS: { id: FilterId; label: string }[] = [
  { id: "all", label: "All" },
  { id: "academic", label: "Academic" },
  { id: "routine", label: "Routine" },
  { id: "results", label: "Results" },
  { id: "events", label: "Events & notices" },
];

const ACADEMIC_TYPES = ["marks_submitted", "marks_approved", "marks_returned", "marks_reopened"];

function matchesFilter(item: NotificationRow, filter: FilterId): boolean {
  if (filter === "all") return true;
  if (filter === "routine") return item.type === "routine_published";
  if (filter === "results") return item.type === "result_published";
  if (filter === "events") return item.type === "events_news_published";
  return ACADEMIC_TYPES.includes(item.type);
}

export function NotificationsPage() {
  const [filter, setFilter] = useState<FilterId>("all");
  const [notes, setNotes] = useState<NotificationRow[] | null>(null);
  const [unread, setUnread] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchMyNotifications()
      .then((res) => {
        if (cancelled) return;
        setNotes(res.notifications);
        setUnread(res.unreadCount);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Could not load your notifications.");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  async function markRead(id: string) {
    try {
      await markMyNotificationRead(id);
    } catch {
      // Read state is a nicety, not the notification itself — a
      // failed mark must not hide the notification.
    }
    setNotes((current) => (current ?? []).map((n) => (n.id === id ? { ...n, isRead: true } : n)));
    setUnread((n) => Math.max(0, n - 1));
  }

  async function markAllRead() {
    try {
      await markAllMyNotificationsRead();
    } catch {
      // See markRead: never hide notifications over read state.
    }
    setNotes((current) => (current ?? []).map((n) => ({ ...n, isRead: true })));
    setUnread(0);
  }

  const visible = useMemo(() => (notes ?? []).filter((item) => matchesFilter(item, filter)), [notes, filter]);

  return (
    <div className="flex flex-col gap-8">
      <PageHeader
        kicker={unread > 0 ? `${unread} unread` : undefined}
        title="Notifications"
        lede="Routine publications, result publications, marks decisions, and events and notices sent to you by the university."
        actions={
          notes && notes.length > 0 ? (
            <Button variant="secondary" onClick={() => void markAllRead()} disabled={unread === 0}>
              Mark all as read
            </Button>
          ) : undefined
        }
      />
      {error ? (
        <EmptyState
          title="Your notifications could not be loaded."
          body={`Please try again later. (${error})`}
        />
      ) : notes === null ? (
        <p className="type-sm text-muted">Loading your notifications…</p>
      ) : notes.length === 0 ? (
        <EmptyState
          title="No notifications yet."
          body="Routine publications, results, marks decisions, and events and notices will appear here when the university sends them to you."
        />
      ) : (
        <>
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
                    selected ? "border-fg bg-fg text-bg" : "border-line text-muted hover:bg-sunken",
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
              body="There are no notifications of this type yet. Switch back to All to see everything."
            />
          ) : (
            <ul className="border-t border-line">
              {visible.map((item) => (
                <li key={item.id} className="border-b border-line">
                  <button
                    type="button"
                    onClick={() => void markRead(item.id)}
                    className="block w-full py-4 text-left"
                  >
                    <p className="type-xs text-faint">
                      {item.isRead ? "Read · " : "Unread · "}
                      {labelForType(item.type)}
                      {item.createdAt ? ` · ${formatDateLabel(item.createdAt)}` : ""}
                    </p>
                    <p className="mt-1 type-sm font-medium text-fg">{item.title}</p>
                    <p className="mt-1 type-sm text-muted">{item.body}</p>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

function labelForType(type: string): string {
  switch (type) {
    case "routine_published":
      return "Routine";
    case "result_published":
      return "Result";
    case "marks_submitted":
      return "Marks submitted";
    case "marks_approved":
      return "Marks approved";
    case "marks_returned":
      return "Marks returned";
    case "marks_reopened":
      return "Marks reopened";
    case "events_news_published":
      return "Events & notices";
    default:
      return type.replaceAll("_", " ");
  }
}
