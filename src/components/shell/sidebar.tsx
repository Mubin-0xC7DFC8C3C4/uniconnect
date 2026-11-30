import { useEffect, useState } from "react";
import { Link, useRouterState } from "@tanstack/react-router";
import { notices } from "@/data/demo";
import { useAppStore } from "@/lib/store";
import { fetchMyNotifications } from "@/lib/notifications-client";
import { NAV } from "@/components/shell/nav";

export function Sidebar({ onNavigate }: { onNavigate?: () => void }) {
  const readNoticeIds = useAppStore((state) => state.readNoticeIds);
  const unreadNotices = notices.filter((notice) => !readNoticeIds.includes(notice.id)).length;
  // Live unread count for the Notifications badge. The shell used to
  // show demo data here; it now reads the real inbox (unread = not
  // is_read). Refetched whenever the route changes, so marking items
  // read on the Notifications page is reflected on next navigation.
  // A failed fetch (e.g. signed out) shows no badge, never an error.
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const [liveUnread, setLiveUnread] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetchMyNotifications()
      .then((r) => {
        if (!cancelled) setLiveUnread(r.unreadCount);
      })
      .catch(() => {
        if (!cancelled) setLiveUnread(0);
      });
    return () => {
      cancelled = true;
    };
  }, [pathname]);
  const unreadNotifications = liveUnread ?? 0;

  return (
    <div className="flex h-full flex-col">
      <div className="px-3 py-5">
        <p className="type-sm font-medium text-fg">UniConnect</p>
        <p className="mt-1 type-xs text-faint">Student workspace</p>
      </div>
      <nav aria-label="Primary" className="flex flex-1 flex-col gap-1 px-2 pb-6">
        {NAV.map((item) => {
          const badge =
            item.to === "/notices" ? unreadNotices : item.to === "/notifications" ? unreadNotifications : 0;
          const Icon = item.icon;
          return (
            <Link
              key={item.to}
              to={item.to}
              activeOptions={{ exact: item.exact }}
              preload="intent"
              onClick={onNavigate}
              className="flex min-h-11 items-center gap-3 px-3 type-sm text-muted r-md transition-ui hover:bg-sunken hover:text-fg"
              activeProps={{
                className:
                  "flex min-h-11 items-center gap-3 bg-sunken px-3 type-sm font-medium text-fg r-md transition-ui",
              }}
            >
              <Icon size={18} strokeWidth={1.75} aria-hidden />
              <span className="flex-1">{item.label}</span>
              {badge > 0 ? (
                <span className="type-xs tabular-nums text-faint">{badge}</span>
              ) : null}
            </Link>
          );
        })}
      </nav>
    </div>
  );
}
