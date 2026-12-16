import { useEffect, useMemo, useState } from "react";
import { fetchPublishedEventsNews, type PublicEventNews } from "@/lib/events-news/client";
import { formatDateLabel } from "@/lib/format";
import { formatDateClock12h } from "@/lib/time-format";
import { cn } from "@/lib/cn";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";
import { Modal } from "@/components/ui/modal";

export function EventsPage({ eventId }: { eventId?: string }) {
  const [items, setItems] = useState<PublicEventNews[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [category, setCategory] = useState<string>("all");
  const [openId, setOpenId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchPublishedEventsNews("event", 50)
      .then((res) => {
        if (cancelled) return;
        setItems(res.items);
        if (eventId && res.items.some((event) => event.id === eventId)) setOpenId(eventId);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Could not load events.");
      });
    return () => {
      cancelled = true;
    };
  }, [eventId]);

  const categories = useMemo(() => {
    const seen = new Set<string>();
    for (const item of items ?? []) {
      if (item.category) seen.add(item.category);
    }
    return [...seen].sort((a, b) => a.localeCompare(b));
  }, [items]);

  const visible = useMemo(() => {
    return (items ?? [])
      .filter((event) => category === "all" || event.category === category)
      .sort((a, b) => compareDates(a.startsAt, b.startsAt));
  }, [items, category]);

  const open = (items ?? []).find((event) => event.id === openId) ?? null;

  return (
    <div className="flex flex-col gap-8">
      <PageHeader
        kicker="Campus Calendar"
        title="Events"
        lede="Published university events, seminars, workshops, and conferences."
      />
      {error ? (
        <EmptyState title="Events could not be loaded." body={`Please try again later. (${error})`} />
      ) : items === null ? (
        <p className="type-sm text-muted">Loading events…</p>
      ) : items.length === 0 ? (
        <EmptyState
          title="No events have been published yet."
          body="Published university events will appear here when the university announces them."
        />
      ) : (
        <>
          {categories.length > 0 ? (
            <div className="flex gap-2 overflow-x-auto" role="tablist" aria-label="Event categories">
              <CategoryTab id="all" label="All" selected={category === "all"} onSelect={setCategory} />
              {categories.map((item) => (
                <CategoryTab
                  key={item}
                  id={item}
                  label={item}
                  selected={category === item}
                  onSelect={setCategory}
                />
              ))}
            </div>
          ) : null}
          {visible.length === 0 ? (
            <EmptyState
              title="No events in this category."
              body="Switch category back to All to browse published events."
            />
          ) : (
            <ul className="border-t border-line">
              {visible.map((event) => (
                <li key={event.id} className="border-b border-line">
                  <button
                    type="button"
                    onClick={() => setOpenId(event.id)}
                    className="grid w-full gap-1 py-4 text-left sm:grid-cols-[9rem_1fr_auto] sm:items-baseline"
                  >
                    <span className="type-sm text-muted">
                      {event.startsAt ? formatDateLabel(event.startsAt) : "Date to be announced"}
                    </span>
                    <span>
                      <span className="block type-sm font-medium text-fg">{event.title}</span>
                      <span className="type-sm text-muted">
                        {event.startsAt ? formatTime(event.startsAt) : ""}
                        {event.venue ? ` · ${event.venue}` : ""}
                      </span>
                    </span>
                    <span className="type-xs text-faint">{event.category ?? ""}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      <Modal
        open={Boolean(open)}
        onOpenChange={(value) => {
          if (!value) setOpenId(null);
        }}
        title={open?.title ?? "Event"}
        description={
          open
            ? [open.category, open.startsAt ? formatDateLabel(open.startsAt) : null]
                .filter(Boolean)
                .join(" · ") || undefined
            : undefined
        }
      >
        {open ? (
          <div className="flex flex-col gap-4">
            <p className="type-base whitespace-pre-line text-fg">{open.body}</p>
            <dl className="grid gap-3 type-sm sm:grid-cols-2">
              <div>
                <dt className="type-label text-fg">When</dt>
                <dd className="mt-1 text-muted">{formatWhen(open.startsAt, open.endsAt)}</dd>
              </div>
              <div>
                <dt className="type-label text-fg">Venue</dt>
                <dd className="mt-1 text-muted">{open.venue ?? "Not announced"}</dd>
              </div>
              {open.category ? (
                <div>
                  <dt className="type-label text-fg">Category</dt>
                  <dd className="mt-1 text-muted">{open.category}</dd>
                </div>
              ) : null}
              <div>
                <dt className="type-label text-fg">Published</dt>
                <dd className="mt-1 text-muted">
                  {open.publishedAt ? formatDateLabel(open.publishedAt) : "Not recorded"}
                </dd>
              </div>
            </dl>
          </div>
        ) : null}
      </Modal>
    </div>
  );
}

function CategoryTab({
  id,
  label,
  selected,
  onSelect,
}: {
  id: string;
  label: string;
  selected: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      onClick={() => onSelect(id)}
      className={cn(
        "min-h-11 shrink-0 border px-3 type-sm r-pill",
        selected ? "border-fg bg-fg text-bg" : "border-line text-muted hover:bg-sunken",
      )}
    >
      {label}
    </button>
  );
}

function compareDates(a: string | null, b: string | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return formatDateClock12h(date);
}

function formatWhen(startsAt: string | null, endsAt: string | null): string {
  if (!startsAt) return "Date to be announced";
  const start = formatDateLabel(startsAt);
  const startTime = formatTime(startsAt);
  if (!endsAt) return startTime ? `${start} · ${startTime}` : start;
  const sameDay = formatDateLabel(endsAt) === start;
  const endTime = formatTime(endsAt);
  if (sameDay) return endTime ? `${start} · ${startTime} – ${endTime}` : start;
  return `${start}${startTime ? ` · ${startTime}` : ""} – ${formatDateLabel(endsAt)}${endTime ? ` · ${endTime}` : ""}`;
}
