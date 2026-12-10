import { useEffect, useMemo, useState } from "react";
import { fetchPublishedEventsNews, type PublicEventNews } from "@/lib/events-news/client";
import { formatDateLabel } from "@/lib/format";
import { cn } from "@/lib/cn";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";
import { TextInput } from "@/components/ui/field";
import { Modal } from "@/components/ui/modal";

export function NoticesPage({ noticeId }: { noticeId?: string }) {
  const [items, setItems] = useState<PublicEventNews[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<string>("all");
  const [openId, setOpenId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchPublishedEventsNews("notice", 50)
      .then((res) => {
        if (cancelled) return;
        setItems(res.items);
        if (noticeId && res.items.some((notice) => notice.id === noticeId)) {
          setOpenId(noticeId);
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Could not load notices.");
      });
    return () => {
      cancelled = true;
    };
  }, [noticeId]);

  const categories = useMemo(() => {
    const seen = new Set<string>();
    for (const item of items ?? []) {
      if (item.category) seen.add(item.category);
    }
    return [...seen].sort((a, b) => a.localeCompare(b));
  }, [items]);

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return (items ?? [])
      .filter((notice) => category === "all" || notice.category === category)
      .filter((notice) => !needle || `${notice.title} ${notice.body}`.toLowerCase().includes(needle))
      .sort((a, b) => compareDatesDesc(a.publishedAt, b.publishedAt));
  }, [query, category, items]);

  const open = (items ?? []).find((notice) => notice.id === openId) ?? null;

  return (
    <div className="flex flex-col gap-8">
      <PageHeader
        kicker="Official"
        title="Notices"
        lede="Official academic circulars, examination announcements, departmental updates, and campus memos."
      />
      {error ? (
        <EmptyState title="Notices could not be loaded." body={`Please try again later. (${error})`} />
      ) : items === null ? (
        <p className="type-sm text-muted">Loading notices…</p>
      ) : items.length === 0 ? (
        <EmptyState
          title="No notices have been published yet."
          body="Published official notices will appear here when the university issues them."
        />
      ) : (
        <>
          <div className="flex flex-col gap-4">
            <label htmlFor="notice-search" className="sr-only">
              Search notices
            </label>
            <TextInput
              id="notice-search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Search notices by keyword or title..."
            />
            {categories.length > 0 ? (
              <div className="flex gap-2 overflow-x-auto" role="tablist" aria-label="Notice categories">
                <button
                  type="button"
                  role="tab"
                  aria-selected={category === "all"}
                  onClick={() => setCategory("all")}
                  className={cn(
                    "min-h-11 shrink-0 border px-3 type-sm r-pill",
                    category === "all" ? "border-fg bg-fg text-bg" : "border-line text-muted hover:bg-sunken",
                  )}
                >
                  All
                </button>
                {categories.map((item) => {
                  const selected = category === item;
                  return (
                    <button
                      key={item}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      onClick={() => setCategory(item)}
                      className={cn(
                        "min-h-11 shrink-0 border px-3 type-sm r-pill",
                        selected ? "border-fg bg-fg text-bg" : "border-line text-muted hover:bg-sunken",
                      )}
                    >
                      {item}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
          {visible.length === 0 ? (
            <EmptyState
              title="No notices found."
              body="Try adjusting your search terms or switch category back to All."
            />
          ) : (
            <ul className="border-t border-line">
              {visible.map((notice) => (
                <li key={notice.id} className="border-b border-line">
                  <button
                    type="button"
                    onClick={() => setOpenId(notice.id)}
                    className="flex w-full flex-col items-start gap-1 py-4 text-left"
                  >
                    <span className="type-xs text-faint">
                      {notice.category ? `${notice.category} · ` : ""}
                      {notice.publishedAt ? formatDateLabel(notice.publishedAt) : "Publication date not recorded"}
                    </span>
                    <span className="type-sm font-medium text-fg">{notice.title}</span>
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
        title={open?.title ?? "Notice"}
        description={
          open
            ? [open.category, open.publishedAt ? formatDateLabel(open.publishedAt) : null]
                .filter(Boolean)
                .join(" · ") || undefined
            : undefined
        }
      >
        <p className="type-base whitespace-pre-line text-fg">{open?.body}</p>
      </Modal>
    </div>
  );
}

function compareDatesDesc(a: string | null, b: string | null): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? 1 : a > b ? -1 : 0;
}
