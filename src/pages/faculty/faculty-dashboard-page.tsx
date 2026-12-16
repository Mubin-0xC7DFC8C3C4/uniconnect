/**
 * Faculty dashboard — "My week".
 *
 * Today's classes, the Sunday–Thursday timetable and the faculty
 * member's courses, all from the published routine (matched by the
 * name-derived teacher initial) unioned with any assigned course
 * workspaces. Navigation lives in the faculty shell; this page only
 * carries the week switcher.
 */
import { useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { FacultyGate } from "./faculty-register-page";
import { Badge, BTN_GHOST, CARD, SECTION_TITLE } from "./faculty-ui";
import { facultyGet, useFacultyLoad } from "./faculty-api";
import { formatShortDate } from "@/lib/routine/day-nav";
import { courseCardLines, courseHeading } from "./faculty-format";
import { formatTimeRange12h } from "@/lib/time-format";

interface DashboardClass {
  /** Null for routine-derived classes (teacher-initial match, no course workspace). */
  sectionCourseId: string | null;
  startTime: string;
  endTime: string;
  courseCode: string;
  courseTitle: string;
  batch: string;
  section: string;
  room: string | null;
  sessionStatus?: string | null;
}

interface DashboardData {
  weekStart: string;
  weekEnd: string;
  previousWeek: string;
  nextWeek: string;
  todaysClasses: DashboardClass[];
  upcoming: { day: string; date: string; startTime: string; courseCode: string; batch: string; section: string }[];
  days: {
    date: string;
    day: string;
    isToday: boolean;
    classes: DashboardClass[];
  }[];
  routinePublished: boolean;
  shortForm: string | null;
}

/** A class card: workspace link when an assignment exists, else a plain card into the routine. */
function ClassCard({ c, children }: { c: DashboardClass; children: ReactNode }) {
  const className =
    "block r-md border border-line bg-bg px-3 py-2 text-sm text-fg transition-ui hover:border-line-strong hover:bg-sunken";
  if (c.sectionCourseId) {
    return (
      <Link to="/faculty/sections/$id" params={{ id: c.sectionCourseId }} className={className}>
        {children}
      </Link>
    );
  }
  return (
    <Link to="/faculty/routine" className={className}>
      {children}
    </Link>
  );
}

/** Course code on line 1, name on line 2 — the name once when code == title placeholder. */
function CourseLines({ courseCode, courseTitle }: { courseCode: string; courseTitle: string }) {
  const lines = courseCardLines(courseCode, courseTitle);
  return (
    <>
      <b>{lines.primary}</b>
      {lines.secondary ? <span className="block text-muted">{lines.secondary}</span> : null}
    </>
  );
}

export function FacultyDashboardPage() {
  const [date, setDate] = useState<string | undefined>(undefined);
  const dash = useFacultyLoad(
    () => facultyGet<DashboardData>(`/faculty/dashboard${date ? `?date=${date}` : ""}`),
    [date],
  );
  const courses = useFacultyLoad(
    () =>
      facultyGet<
        { id: string | null; sectionCourseId: string | null; courseCode: string; courseTitle: string; batch: string; section: string }[]
      >("/faculty/courses"),
    [],
  );
  const d = dash.data;

  return (
    <FacultyGate>
      <div className="flex flex-col gap-6">
        <PageHeader
          kicker="Faculty"
          title="My week"
          lede={
            d
              ? `Sunday ${formatShortDate(d.weekStart)} – Thursday ${formatShortDate(d.weekEnd)}`
              : "Your classes for the week."
          }
          actions={
            <>
              <button className={BTN_GHOST} onClick={() => d && setDate(d.previousWeek)} disabled={!d}>
                ← Previous week
              </button>
              <button className={BTN_GHOST} onClick={() => setDate(undefined)}>
                This week
              </button>
              <button className={BTN_GHOST} onClick={() => d && setDate(d.nextWeek)} disabled={!d}>
                Next week →
              </button>
            </>
          }
        />
        <section className={CARD}>
          <h2 className={`mb-3 ${SECTION_TITLE}`}>Today’s classes</h2>
          {dash.loading && !d ? (
            <p className="text-sm text-muted">Loading…</p>
          ) : dash.error ? (
            <p className="text-sm text-danger">
              {dash.error}{" "}
              <button className="underline" onClick={() => void dash.reload()}>
                Retry
              </button>
            </p>
          ) : !d || d.todaysClasses.length === 0 ? (
            <EmptyState title="No classes today" body="Enjoy the quiet day — your week is below." />
          ) : (
            <ul className="flex flex-col gap-2">
              {d.todaysClasses.map((c) => (
                <li key={(c.sectionCourseId ?? c.courseCode) + c.courseCode + c.startTime + c.endTime + c.batch + c.section}>
                  <ClassCard c={c}>
                    <strong>
                      {formatTimeRange12h(c.startTime, c.endTime)}
                    </strong>{" "}
                    {courseHeading(c.courseCode, c.courseTitle)} · {c.batch} / {c.section}{" "}
                    {c.room ? <span className="text-muted">Room {c.room}</span> : null}{" "}
                    {c.sessionStatus === "CANCELLED" ? <Badge tone="red">Cancelled</Badge> : null}
                  </ClassCard>
                </li>
              ))}
            </ul>
          )}
        </section>
        <section className={CARD}>
          <h2 className={`mb-3 ${SECTION_TITLE}`}>Timetable</h2>
          {dash.loading && !d ? (
            <p className="text-sm text-muted">Loading…</p>
          ) : d ? (
            <div className="grid gap-3 md:grid-cols-5">
              {d.days.map((day) => (
                <div key={day.date} className="flex flex-col gap-2">
                  <div className="text-sm font-semibold text-fg">
                    {day.day}{" "}
                    <span className="font-normal text-muted">{formatShortDate(day.date)}</span>
                    {day.isToday ? (
                      <span className="ml-2">
                        <Badge tone="green">Today</Badge>
                      </span>
                    ) : null}
                  </div>
                  {day.classes.length === 0 ? (
                    <p className="text-sm text-faint">No classes</p>
                  ) : (
                    day.classes.map((c) => (
                      <ClassCard
                        key={(c.sectionCourseId ?? c.courseCode) + c.courseCode + c.startTime + c.endTime + c.batch + c.section}
                        c={c}
                      >
                        <CourseLines courseCode={c.courseCode} courseTitle={c.courseTitle} />
                        <span className="block">
                          {c.batch} · Sec {c.section}
                        </span>
                        <span className="block">
                          {formatTimeRange12h(c.startTime, c.endTime)}
                          {c.room ? ` · ${c.room}` : ""}
                        </span>
                        {c.sessionStatus === "CANCELLED" ? <em className="text-danger">Cancelled</em> : null}
                      </ClassCard>
                    ))
                  )}
                </div>
              ))}
            </div>
          ) : null}
        </section>
        <section className={CARD}>
          <h2 className={`mb-3 ${SECTION_TITLE}`}>My courses</h2>
          {courses.loading && !courses.data ? (
            <p className="text-sm text-muted">Loading…</p>
          ) : courses.error ? (
            <p className="text-sm text-danger">{courses.error}</p>
          ) : !courses.data || courses.data.length === 0 ? (
            d && !d.routinePublished ? (
              <EmptyState
                title="No routine published yet"
                body="Once the class routine is published, the classes carrying your teacher initial will appear here."
              />
            ) : d && !d.shortForm ? (
              <EmptyState
                title="Your routine short form is not set"
                body="Your classes are matched from the published routine by your teacher initial. Ask the administrator to set your short form, and your classes will appear here."
              />
            ) : (
              <EmptyState
                title="No classes in the published routine yet"
                body={
                  d?.shortForm
                    ? `No classes carrying your short form ${d.shortForm} are in the published routine yet. They will appear here once published.`
                    : "Your classes will appear here once they are in the published routine."
                }
              />
            )
          ) : (
            <div className="grid gap-3 md:grid-cols-3">
              {courses.data.map((c) => {
                const lines = courseCardLines(c.courseCode, c.courseTitle);
                const card = (
                  <>
                    {lines.secondary ? (
                      <span className="block text-sm font-semibold text-muted">{lines.primary}</span>
                    ) : null}
                    <strong className="block text-fg">{lines.secondary ?? lines.primary}</strong>
                    <span className="text-sm text-muted">
                      {c.batch} — Section {c.section}
                    </span>
                  </>
                );
                const key = (c.id ?? c.courseCode) + c.courseCode + c.courseTitle + c.batch + c.section;
                const className =
                  "r-md border border-line bg-bg px-4 py-3 transition-ui hover:border-line-strong hover:bg-sunken";
                return c.sectionCourseId ? (
                  <Link key={key} to="/faculty/sections/$id" params={{ id: c.sectionCourseId }} className={className}>
                    {card}
                  </Link>
                ) : (
                  <Link key={key} to="/faculty/routine" className={className}>
                    {card}
                  </Link>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </FacultyGate>
  );
}

export default FacultyDashboardPage;
