/**
 * Faculty attendance index (Phase 2B).
 *
 * The index is the faculty member's way in: pick an assigned
 * Batch → Section → Course (every option comes from the server,
 * `GET /faculty/courses`, already filtered to the caller's own
 * assignments), then see that course's attendance history — one row
 * per class session with totals and percentage.
 *
 * The marking detail is NOT rebuilt here: it reuses the section
 * workspace Attendance tab (`/faculty/sections/:id?tab=attendance`),
 * which already has the roster table, full-roster save, cancel /
 * reopen. "Mark attendance" and each
 * history row's "Update" / "Reopen…" link there, with the session
 * date preselected. The history below always re-reads from the same
 * `GET …/attendance/history` query, so a save in the workspace shows
 * up here on return.
 *
 * Download: the history downloads as a real `.xlsx` workbook
 * (Phase 2E, `GET /faculty/sections/:id/attendance.xlsx`) — two
 * sheets, "Attendance" (one row per student per held session) and
 * "Summary" (one row per session plus totals), generated from the
 * latest persisted records at request time.
 */
import { useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { FacultyGate } from "./faculty-register-page";
import { errMsg, facultyDownload, facultyGet, useFacultyLoad } from "./faculty-api";
import { BTN, BTN_GHOST, CARD, INPUT, SECTION_TITLE } from "./faculty-ui";
import { attendanceDayCheck, courseHeading, type WeeklyClassSlot } from "./faculty-format";
import { formatDayDate, todayIso } from "@/lib/routine/day-nav";
import { formatTimeRange12h } from "@/lib/time-format";


interface AssignedCourse {
  /** Null for routine-derived classes, which have no attendance workspace yet. */
  id: string | null;
  courseCode: string;
  courseTitle: string;
  batch: string;
  section: string;
}

interface HistorySession {
  sessionId: string;
  date: string;
  status: "HELD" | "CANCELLED";
  cancelReason: string | null;
  total: number;
  attended: number;
  late: number;
  notAttended: number;
  percentage: string;
}

interface History {
  course: { id: string; courseCode: string; courseTitle: string; batch: string; section: string };
  sessions: HistorySession[];
}

interface DashboardPattern {
  days: {
    dayOfWeek: number;
    classes: (Omit<WeeklyClassSlot, "dayOfWeek"> & {
      courseCode: string;
      courseTitle: string;
      batch: string;
      section: string;
    })[];
  }[];
}

const EMPTY_HISTORY: History = {
  course: { id: "", courseCode: "", courseTitle: "", batch: "", section: "" },
  sessions: [],
};

export function FacultyAttendancePage() {
  const courses = useFacultyLoad(
    () =>
      facultyGet<AssignedCourse[]>("/faculty/courses"),
    [],
  );
  const [batch, setBatch] = useState("");
  const [section, setSection] = useState("");
  const [courseId, setCourseId] = useState("");
  // Selected date (default today) checked against the weekly
  // routine pattern from the dashboard (assignment ∪ published
  // routine, stale superseded slots already filtered server-side).
  const [date, setDate] = useState(todayIso());
  const [showPast, setShowPast] = useState(false);
  const dashboard = useFacultyLoad(
    () => facultyGet<DashboardPattern>("/faculty/dashboard"),
    [],
  );
  const pattern: WeeklyClassSlot[] = (dashboard.data?.days ?? []).flatMap((day) =>
    day.classes.map((c) => ({ ...c, dayOfWeek: day.dayOfWeek })),
  );
  const dayCheck = attendanceDayCheck(pattern, date);
  // Only a successfully loaded pattern may hide the selectors; a
  // load failure keeps the normal flow rather than blocking marking.
  const noClassToday = !!dashboard.data && !dayCheck.hasClass && !showPast;

  // Only assignment-backed courses have an attendance workspace;
  // routine-derived classes (id null) show on the dashboard/routine.
  const list = (courses.data ?? []).filter(
    (c): c is AssignedCourse & { id: string } => c.id !== null,
  );
  const batches = useMemo(() => [...new Set(list.map((c) => c.batch))], [list]);
  const sections = useMemo(
    () => [...new Set(list.filter((c) => c.batch === batch).map((c) => c.section))],
    [list, batch],
  );
  const filteredCourses = useMemo(
    () => list.filter((c) => c.batch === batch && c.section === section),
    [list, batch, section],
  );
  const selected = list.find((c) => c.id === courseId) ?? null;

  const [dlError, setDlError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const history = useFacultyLoad(
    () =>
      courseId
        ? facultyGet<History>(`/faculty/sections/${courseId}/attendance/history`)
        : Promise.resolve(EMPTY_HISTORY),
    [courseId],
  );
  const h = history.data;

  return (
    <FacultyGate>
      <div className="flex flex-col gap-6">
        <PageHeader
          kicker="Faculty"
          title="Attendance"
          lede="Mark attendance for your classes and review the history. Select a batch, then a section, then a course."
        />

        <div className="flex flex-wrap items-center gap-3">
          <label className="text-sm font-medium">
            Date{" "}
            <input
              type="date"
              value={date}
              onChange={(e) => {
                if (!e.target.value) return;
                setDate(e.target.value);
                setShowPast(false);
              }}
              className={INPUT}
            />
          </label>
          {showPast && dashboard.data && !dayCheck.hasClass ? (
            <button className={BTN_GHOST} onClick={() => setShowPast(false)}>
              Back to today’s view
            </button>
          ) : null}
        </div>

        {noClassToday ? (
          <section className={CARD}>
            <div className="flex flex-col items-start gap-3 py-4">
              <p className="type-lg font-semibold text-fg">
                আজকে আপনার কোনো ক্লাস নেই (No classes scheduled for today)
              </p>
              {dayCheck.next ? (
                <p className="text-sm text-muted">
                  Next class: {formatDayDate(dayCheck.next.date)} ·{" "}
                  {formatTimeRange12h(dayCheck.next.slot.startTime, dayCheck.next.slot.endTime)} ·{" "}
                  {courseHeading(dayCheck.next.slot.courseCode, dayCheck.next.slot.courseTitle)}
                  {dayCheck.next.slot.batch ? ` · ${dayCheck.next.slot.batch}` : ""}
                  {dayCheck.next.slot.section ? ` · Section ${dayCheck.next.slot.section}` : ""}
                  {dayCheck.next.slot.room ? ` · Room ${dayCheck.next.slot.room}` : ""}
                </p>
              ) : null}
              <button className={BTN_GHOST} onClick={() => setShowPast(true)}>
                View past attendance
              </button>
            </div>
          </section>
        ) : courses.loading && !courses.data ? (
          <div className="flex flex-col gap-3" aria-label="Loading your classes">
            <div className="h-10 animate-pulse r-md bg-surface" />
            <div className="h-10 w-2/3 animate-pulse r-md bg-surface" />
            <p className="text-sm text-muted">Loading your classes…</p>
          </div>
        ) : courses.error ? (
          <EmptyState
            title="Your classes could not be loaded."
            body={courses.error}
          />
        ) : list.length === 0 ? (
          <EmptyState
            title="No attendance courses yet"
            body="Your classes appear here automatically from the published routine. If the routine is published and your classes are still missing, please contact the administrator."
          />
        ) : (
          <>
            <section className={CARD}>
              <div className="grid gap-3 md:grid-cols-3">
                <label className="block text-sm font-medium">
                  Batch
                  <select
                    id="attendance-batch"
                    value={batch}
                    onChange={(e) => {
                      setBatch(e.target.value);
                      setSection("");
                      setCourseId("");
                    }}
                    className={INPUT}
                  >
                    <option value="">Select a batch</option>
                    {batches.map((b) => (
                      <option key={b} value={b}>
                        {b}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block text-sm font-medium">
                  Section
                  <select
                    id="attendance-section"
                    value={section}
                    disabled={!batch}
                    onChange={(e) => {
                      setSection(e.target.value);
                      setCourseId("");
                    }}
                    className={INPUT}
                  >
                    <option value="">Select a section</option>
                    {sections.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block text-sm font-medium">
                  Course
                  <select
                    id="attendance-course"
                    value={courseId}
                    disabled={!section}
                    onChange={(e) => setCourseId(e.target.value)}
                    className={INPUT}
                  >
                    <option value="">Select a course</option>
                    {filteredCourses.map((c) => (
                      <option key={c.id} value={c.id}>
                        {courseHeading(c.courseCode, c.courseTitle)}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              {selected ? (
                <div className="mt-4 flex flex-wrap gap-2">
                  <Link
                    to="/faculty/sections/$id"
                    params={{ id: selected.id }}
                    search={{ tab: "attendance", date }}
                    className={BTN}
                  >
                    Mark attendance
                  </Link>
                  <button className={BTN_GHOST} onClick={() => void history.reload()} disabled={history.loading}>
                    Refresh history
                  </button>
                </div>
              ) : null}
            </section>

            {selected ? (
              <section className={CARD}>
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <h2 className={SECTION_TITLE}>
                    Attendance history — {courseHeading(selected.courseCode, selected.courseTitle)} · {selected.batch} · Section {selected.section}
                  </h2>
                  <div className="flex flex-col items-end gap-1">
                    <button
                      className={BTN_GHOST}
                      disabled={downloading}
                      onClick={() => {
                        setDlError(null);
                        setDownloading(true);
                        void facultyDownload(
                          `/faculty/sections/${selected.id}/attendance.xlsx`,
                          `attendance-${selected.courseCode}-${selected.batch}-${selected.section}.xlsx`,
                        )
                          .catch((e) => setDlError(errMsg(e)))
                          .finally(() => setDownloading(false));
                      }}
                    >
                      {downloading ? "Downloading…" : "Download (.xlsx)"}
                    </button>
                    {dlError ? (
                      <p className="max-w-64 text-right text-xs text-danger">{dlError}</p>
                    ) : null}
                  </div>
                </div>
                {history.loading && !h ? (
                  <p className="text-sm text-muted">Loading history…</p>
                ) : history.error ? (
                  <p className="text-sm text-danger">
                    {errMsg(history.error)}{" "}
                    <button className="underline" onClick={() => void history.reload()}>
                      Retry
                    </button>
                  </p>
                ) : !h || h.sessions.length === 0 ? (
                  <EmptyState
                    title="No classes recorded yet"
                    body="Save attendance for a date and it will appear here."
                  />
                ) : (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="text-left text-muted">
                          <th className="py-2 pr-2">Date</th>
                          <th className="py-2 pr-2">Course</th>
                          <th className="py-2 pr-2">Batch · Section</th>
                          <th className="py-2 pr-2 text-right">Total</th>
                          <th className="py-2 pr-2 text-right">Attended</th>
                          <th className="py-2 pr-2 text-right">Not attended</th>
                          <th className="py-2 pr-2 text-right">%</th>
                          <th className="py-2 pr-2">Status</th>
                          <th className="py-2">Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {h.sessions.map((s) => (
                          <tr key={s.sessionId} className="border-t border-line">
                            <td className="py-2 pr-2">{s.date}</td>
                            <td className="py-2 pr-2">{h.course.courseCode}</td>
                            <td className="py-2 pr-2">
                              {h.course.batch} · Section {h.course.section}
                            </td>
                            <td className="py-2 pr-2 text-right">{s.total}</td>
                            <td className="py-2 pr-2 text-right">{s.attended}</td>
                            <td className="py-2 pr-2 text-right">{s.notAttended}</td>
                            <td className="py-2 pr-2 text-right">{s.percentage}%</td>
                            <td className="py-2 pr-2">
                              {s.status === "CANCELLED" ? (
                                <span className="text-danger">
                                  Cancelled{s.cancelReason ? ` (${s.cancelReason})` : ""}
                                </span>
                              ) : (
                                "Held"
                              )}
                            </td>
                            <td className="py-2">
                              <Link
                                to="/faculty/sections/$id"
                                params={{ id: selected.id }}
                                search={{ tab: "attendance", date: s.date }}
                                className={BTN_GHOST}
                              >
                                {s.status === "CANCELLED" ? "Reopen…" : "Update"}
                              </Link>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            ) : null}
          </>
        )}
      </div>
    </FacultyGate>
  );
}

export default FacultyAttendancePage;
