// Global search (app shell) — real server data only.
//
// The dialog searches the same real data the student pages show:
// the student's own enrolled courses, published notices and published
// events. It never reads `src/data/demo.ts`: the demo courses /
// notices / events used to be listed here (and the dialog called the
// workspace a "demonstration"), which is wrong for a real student —
// in production the demo arrays are empty, so search found nothing
// real at all. Pages are the static nav list. A failed fetch degrades
// to the pages group only, never to sample content.
import { useNavigate } from "@tanstack/react-router";
import { Command } from "cmdk";
import { useEffect, useState } from "react";
import { fetchMyCourses, type MyCourse } from "@/lib/catalog/client";
import {
  fetchPublishedEventsNews,
  type PublicEventNews,
} from "@/lib/events-news/client";
import { Modal } from "@/components/ui/modal";
import { NAV } from "@/components/shell/nav";

export function SearchDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const navigate = useNavigate();
  const [courses, setCourses] = useState<MyCourse[] | null>(null);
  const [notices, setNotices] = useState<PublicEventNews[] | null>(null);
  const [events, setEvents] = useState<PublicEventNews[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);

  const loading = open && courses === null && notices === null && events === null && !loadFailed;

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoadFailed(false);
    Promise.all([
      fetchMyCourses().then((res) => res.courses),
      fetchPublishedEventsNews("notice", 50).then((res) => res.items),
      fetchPublishedEventsNews("event", 50).then((res) => res.items),
    ])
      .then(([fetchedCourses, fetchedNotices, fetchedEvents]) => {
        if (cancelled) return;
        setCourses(fetchedCourses);
        setNotices(fetchedNotices);
        setEvents(fetchedEvents);
      })
      .catch(() => {
        if (cancelled) return;
        setLoadFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const searchablePages = NAV.filter(
    (item) => (item.to as string) !== "/complaints" && (item.to as string) !== "/campus",
  );

  function closeAnd(run: () => void) {
    onOpenChange(false);
    run();
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="Search"
      description="Pages, courses, notices, and events."
    >
      <Command label="Search UniConnect" className="flex flex-col">
        <Command.Input
          autoFocus
          placeholder="Search"
          className="w-full border border-line bg-surface px-3 py-3 type-sm r-md outline-none placeholder:text-faint"
        />
        {loading ? (
          <p className="mt-3 px-2 type-sm text-muted">
            Loading your courses, notices, and events…
          </p>
        ) : null}
        {loadFailed ? (
          <p className="mt-3 px-2 type-sm text-muted">
            Your courses, notices, and events could not be loaded. Pages can still be searched
            below.
          </p>
        ) : null}
        <Command.List className="mt-3 max-h-80 overflow-y-auto">
          <Command.Empty className="px-2 py-6 type-sm text-muted">
            No matches found.
          </Command.Empty>
          <Command.Group heading="Pages" className="type-label px-2 py-2">
            {searchablePages.map((item) => (
              <Command.Item
                key={item.to}
                value={item.label}
                onSelect={() => closeAnd(() => void navigate({ to: item.to }))}
                className="flex min-h-11 cursor-pointer items-center px-2 type-sm text-fg r-sm data-[selected=true]:bg-sunken"
              >
                {item.label}
              </Command.Item>
            ))}
          </Command.Group>
          <Command.Group heading="Courses" className="type-label px-2 py-2">
            {(courses ?? []).map((course) => (
              <Command.Item
                key={course.code}
                value={`${course.code} ${course.title} ${course.facultyName ?? ""}`}
                onSelect={() =>
                  closeAnd(() => void navigate({ to: "/courses", search: { course: course.code } }))
                }
                className="flex min-h-11 cursor-pointer flex-col items-start justify-center px-2 type-sm text-fg r-sm data-[selected=true]:bg-sunken"
              >
                <span>{course.title}</span>
                <span className="type-xs text-muted">{course.code}</span>
              </Command.Item>
            ))}
          </Command.Group>
          <Command.Group heading="Notices" className="type-label px-2 py-2">
            {(notices ?? []).map((notice) => (
              <Command.Item
                key={notice.id}
                value={`${notice.title} ${notice.body}`}
                onSelect={() =>
                  closeAnd(() => void navigate({ to: "/notices", search: { notice: notice.id } }))
                }
                className="flex min-h-11 cursor-pointer items-center px-2 type-sm text-fg r-sm data-[selected=true]:bg-sunken"
              >
                {notice.title}
              </Command.Item>
            ))}
          </Command.Group>
          <Command.Group heading="Events" className="type-label px-2 py-2">
            {(events ?? []).map((event) => (
              <Command.Item
                key={event.id}
                value={`${event.title} ${event.body}`}
                onSelect={() =>
                  closeAnd(() => void navigate({ to: "/events", search: { event: event.id } }))
                }
                className="flex min-h-11 cursor-pointer items-center px-2 type-sm text-fg r-sm data-[selected=true]:bg-sunken"
              >
                {event.title}
              </Command.Item>
            ))}
          </Command.Group>
        </Command.List>
      </Command>
    </Modal>
  );
}
