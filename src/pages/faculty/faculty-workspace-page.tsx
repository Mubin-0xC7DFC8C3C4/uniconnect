/**
 * Faculty section workspace — Attendance for one assigned
 * section-course. Attendance marks and totals are calculated
 * automatically.
 *
 * The section id comes from the `sectionId` prop (the route param
 * from /faculty/sections/$id); it falls back to the last path segment
 * so the page also works when opened directly.
 */
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { FacultyGate } from "./faculty-register-page";
import {
  errMsg,
  facultyGet,
  facultyPost,
  facultyPut,
  useFacultyLoad,
} from "./faculty-api";
import {
  BTN,
  BTN_DANGER,
  BTN_GHOST,
  CARD,
  INPUT,
  SECTION_TITLE,
} from "./faculty-ui";
import { formatTimeRange12h } from "@/lib/time-format";
import {
  attendanceDayCheck,
  courseHeading,
  dedupeStudentsByRef,
  formatStudentId,
} from "./faculty-format";
import { formatDayDate } from "@/lib/routine/day-nav";


function resolveSectionId(prop?: string): string {
  if (prop) return prop;
  const parts = window.location.pathname.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

export function FacultyWorkspacePage({ sectionId }: { sectionId?: string }) {
  const id = resolveSectionId(sectionId);
  const course = useFacultyLoad(
    () =>
      facultyGet<{
        courseCode: string;
        courseTitle: string;
        batch: string;
        section: string;
        schedule: { day: string; dayOfWeek: number; startTime: string; endTime: string; room: string }[];
      }>(`/faculty/sections/${id}`),
    [id],
  );
  // Deep links from the attendance index (`/faculty/attendance`):
  // `?date=YYYY-MM-DD` preselects that session's date (e.g. a
  // history row's Update). Attendance is the only workspace view,
  // so any legacy `tab` value is ignored and lands here cleanly.
  const search = new URLSearchParams(window.location.search);
  const dateParam = search.get("date");
  const initialDate =
    dateParam && /^\d{4}-\d{2}-\d{2}$/.test(dateParam) ? dateParam : undefined;
  const c = course.data;

  return (
    <FacultyGate>
      <div className="flex flex-col gap-6">
        {course.loading && !c ? (
          <EmptyState title="Loading section…" body="" />
        ) : course.error || !c ? (
          <EmptyState title="Section unavailable" body={course.error ?? "Section not found."} />
        ) : (
          <>
            <PageHeader
              kicker="Faculty workspace"
              title={courseHeading(c.courseCode, c.courseTitle)}
              lede={`${c.batch} · Section ${c.section} · ${c.schedule.map((s) => `${s.day.slice(0, 3)} ${formatTimeRange12h(s.startTime, s.endTime)} (${s.room})`).join(" · ") || "No schedule set"}`}
            />
            <AttendanceTab
              id={id}
              initialDate={initialDate}
              schedule={c.schedule}
              courseCode={c.courseCode}
              courseTitle={c.courseTitle}
              batch={c.batch}
              section={c.section}
            />
          </>
        )}
      </div>
    </FacultyGate>
  );
}

function AttendanceTab({
  id,
  initialDate,
  schedule,
  courseCode,
  courseTitle,
  batch,
  section,
}: {
  id: string;
  initialDate?: string;
  schedule: { day: string; dayOfWeek: number; startTime: string; endTime: string; room: string }[];
  courseCode: string;
  courseTitle: string;
  batch: string;
  section: string;
}) {
  const today = () => new Date().toISOString().slice(0, 10);
  const [date, setDate] = useState(initialDate ?? today());
  const day = useFacultyLoad(
    () =>
      facultyGet<{
        date: string;
        session: { status: string; cancelReason: string | null; cancelledAt: string | null; reopenedAt: string | null; hasRecords: boolean } | null;
        students: { studentRef: string; studentId: string; name: string; status: string | null }[];
        locked: boolean;
      }>(`/faculty/sections/${id}/attendance?date=${date}`),
    [id, date],
  );
  const matrix = useFacultyLoad(
    () =>
      facultyGet<{
        heldDays: number;
        cancelledDays: number;
        course: { maxAttendance: string };
        dates: { date: string; status: string }[];
        students: { studentRef: string; studentId: string; name: string; cells: (string | null)[]; percentage: string; attendanceMarks: string }[];
      }>(`/faculty/sections/${id}/attendance/matrix`),
    [id],
  );
  const [marks, setMarks] = useState<Record<string, "PRESENT" | "LATE" | "ABSENT">>({});
  const [dlg, setDlg] = useState<null | "cancel" | "reopen">(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const d = day.data;
  useEffect(() => {
    if (day.data) {
      setMarks(
        Object.fromEntries(
          day.data.students.filter((s) => s.status).map((s) => [s.studentRef, s.status as "PRESENT" | "LATE" | "ABSENT"]),
        ),
      );
    }
  }, [day.data]);
  const students = dedupeStudentsByRef(d?.students ?? []);
  const cancelled = d?.session?.status === "CANCELLED";
  // No-class day check (owner fix 2026-12-16): the selected date is
  // checked against this course's weekly routine slots. With no
  // scheduled class that weekday — and no attendance already saved
  // for the date — the sheet is replaced by a clean empty state;
  // past attendance stays one click away. An empty schedule means
  // we cannot tell, so the normal sheet shows. A deep link with an
  // explicit date (history "Update") opens the sheet directly.
  const pattern = schedule.map((slot) => ({
    dayOfWeek: slot.dayOfWeek,
    startTime: slot.startTime,
    endTime: slot.endTime,
    courseCode,
    courseTitle,
    batch,
    section,
    room: slot.room,
  }));
  const dayCheck = attendanceDayCheck(pattern, date);
  const [revealedForDate, setRevealedForDate] = useState<string | null>(null);
  const showSheet =
    schedule.length === 0 ||
    dayCheck.hasClass ||
    !!d?.session ||
    revealedForDate === date ||
    (!!initialDate && date === initialDate);
  // Save stays disabled until every roster row has a status — the
  // server enforces the same full-roster rule, this is the honest
  // client-side mirror (a failed save keeps the local marks).
  const allMarked = !!d && students.length > 0 && students.every((s) => marks[s.studentRef]);

  async function act(fn: () => Promise<void>) {
    setBusy(true);
    try {
      await fn();
      await Promise.all([day.reload(), matrix.reload()]);
    } catch (e) {
      toast(errMsg(e));
    } finally {
      setBusy(false);
      setDlg(null);
      setReason("");
    }
  }

  function saveAttendance() {
    if (!d) return;
    void act(async () => {
      const r = await facultyPut<{ present: number; late: number; absent: number }>(
        `/faculty/sections/${id}/attendance`,
        {
          date,
          records: students.map((s) => ({ studentRef: s.studentRef, status: marks[s.studentRef] })),
        },
      );
      toast(`Saved: ${r.present} present, ${r.late} late, ${r.absent} absent`);
    });
  }

  const saveDisabled = busy || !d || cancelled || d.locked || !allMarked;

  return (
    <div className="flex flex-col gap-6">
      <section className={CARD}>
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <label className="text-sm font-medium">
            Date{" "}
            <input type="date" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} className={INPUT} />
          </label>
          {showSheet ? (
            <span className="text-sm text-muted">
              {!d ? "" : !d.session ? "No attendance recorded" : cancelled ? "Class cancelled" : d.session.hasRecords ? "Attendance saved" : "Reopened — not recorded yet"}
              {d?.locked ? " · Locked" : ""}
            </span>
          ) : null}
          <div className="flex gap-2">
            {showSheet ? (
              <button className={BTN} disabled={saveDisabled} onClick={saveAttendance}>
                Save attendance
              </button>
            ) : null}
            {!showSheet ? null : cancelled ? (
              <button className={BTN_GHOST} disabled={busy || d?.locked} onClick={() => setDlg("reopen")}>
                Reopen class…
              </button>
            ) : (
              <button className={BTN_DANGER} disabled={busy || !d || d.locked} onClick={() => setDlg("cancel")}>
                Cancel class…
              </button>
            )}
          </div>
        </div>
        {cancelled ? (
          <p className="mb-3 r-md border border-line bg-sunken px-3 py-2 text-sm text-danger">
            This class is cancelled{d.session?.cancelReason ? ` (${d.session.cancelReason})` : ""}. It does not count as
            a held class. Reopen it to record attendance.
          </p>
        ) : null}
        {day.loading && !d ? (
          <p className="text-sm text-muted">Loading…</p>
        ) : day.error ? (
          <p className="text-sm text-danger">{day.error}</p>
        ) : !showSheet ? (
          <div className="flex flex-col items-start gap-3 py-4">
            <p className="type-lg font-semibold text-fg">
              আজকে আপনার কোনো ক্লাস নেই (No classes scheduled for today)
            </p>
            {dayCheck.next ? (
              <p className="text-sm text-muted">
                Next class: {formatDayDate(dayCheck.next.date)} ·{" "}
                {formatTimeRange12h(dayCheck.next.slot.startTime, dayCheck.next.slot.endTime)} ·{" "}
                {courseHeading(courseCode, courseTitle)} · {batch} · Section {section}
                {dayCheck.next.slot.room ? ` · Room ${dayCheck.next.slot.room}` : ""}
              </p>
            ) : null}
            <button className={BTN_GHOST} onClick={() => setRevealedForDate(date)}>
              View past attendance
            </button>
          </div>
        ) : !d || students.length === 0 ? (
          <EmptyState title="No enrolled students" body="" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-muted">
                  <th className="py-2 pr-2">Student ID</th>
                  <th className="py-2 pr-2">Name</th>
                  <th className="py-2">Attendance</th>
                </tr>
              </thead>
              <tbody>
                {students.map((s) => (
                  <tr key={s.studentRef} className="border-t border-line">
                    <td className="py-2 pr-2">{formatStudentId(s.studentId)}</td>
                    <td className="py-2 pr-2">{s.name}</td>
                    <td className="py-2">
                      <fieldset disabled={cancelled || d.locked} className="flex gap-2">
                        {(["PRESENT", "LATE", "ABSENT"] as const).map((v) => (
                          <label
                            key={v}
                            className={`cursor-pointer rounded-full border px-3 py-1 font-medium transition-ui focus-within:ring-2 focus-within:ring-accent ${
                              marks[s.studentRef] !== v
                                ? "border-line bg-surface text-fg hover:border-line-strong"
                                : v === "PRESENT"
                                  ? "border-emerald-800 bg-emerald-800 text-white"
                                  : v === "LATE"
                                    ? "border-amber-400 bg-amber-400 text-amber-950"
                                    : "border-rose-700 bg-rose-700 text-white"
                            }`}
                          >
                            <input
                              type="radio"
                              name={`a-${s.studentRef}`}
                              className="sr-only"
                              checked={marks[s.studentRef] === v}
                              onChange={() => setMarks((m) => ({ ...m, [s.studentRef]: v }))}
                            />
                            {v === "PRESENT" ? "Present" : v === "LATE" ? "Late" : "Absent"}
                          </label>
                        ))}
                      </fieldset>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!cancelled && !d.locked ? (
              <div className="mt-3 flex flex-wrap gap-2">
                <button
                  className={BTN_GHOST}
                  onClick={() => setMarks(Object.fromEntries(students.map((s) => [s.studentRef, "PRESENT" as const])))}
                >
                  Mark everyone present
                </button>
                <button
                  className={BTN_GHOST}
                  onClick={() => setMarks(Object.fromEntries(students.map((s) => [s.studentRef, "ABSENT" as const])))}
                >
                  Mark everyone absent
                </button>
                <button className={BTN} disabled={saveDisabled} onClick={saveAttendance}>
                  Save attendance
                </button>
              </div>
            ) : null}
          </div>
        )}
      </section>

      {showSheet ? (
      <section className={CARD}>
        <h2 className={`mb-3 ${SECTION_TITLE}`}>
          Attendance matrix{" "}
          {matrix.data ? (
            <span className="text-sm font-normal text-muted">
              {matrix.data.heldDays} held · {matrix.data.cancelledDays} cancelled · attendance marks out of{" "}
              {matrix.data.course.maxAttendance}
            </span>
          ) : null}
        </h2>
        {matrix.loading && !matrix.data ? (
          <p className="text-sm text-muted">Loading…</p>
        ) : matrix.error ? (
          <p className="text-sm text-danger">{matrix.error}</p>
        ) : !matrix.data || matrix.data.dates.length === 0 ? (
          <EmptyState title="No classes recorded yet" body="Save attendance for a date and it will appear here." />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-muted">
                  <th className="py-2 pr-2">Student</th>
                  {matrix.data.dates.map((c) => (
                    <th key={c.date} className="py-2 pr-2">
                      {c.date.slice(5)}
                    </th>
                  ))}
                  <th className="py-2 text-right">%</th>
                  <th className="py-2 text-right">Marks</th>
                </tr>
              </thead>
              <tbody>
                {dedupeStudentsByRef(matrix.data.students).map((s) => (
                  <tr key={s.studentRef} className="border-t border-line">
                    <td className="py-2 pr-2">
                      {formatStudentId(s.studentId)}
                      <small className="block text-muted">{s.name}</small>
                    </td>
                    {s.cells.map((c, i) => (
                      <td key={i} className="py-2 pr-2 text-center">
                        {c === "PRESENT" ? "P" : c === "LATE" ? "L" : c === "ABSENT" ? "A" : c === "CANCELLED" ? "C" : "–"}
                      </td>
                    ))}
                    <td className="py-2 text-right">{s.percentage}</td>
                    <td className="py-2 text-right">
                      <strong>{s.attendanceMarks}</strong>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      ) : null}

      {dlg === "cancel" ? (
        <section className={CARD} role="dialog" aria-label="Cancel class">
          <h2 className={`mb-2 ${SECTION_TITLE}`}>Cancel class on {date}?</h2>
          <p className="mb-3 text-sm text-muted">
            A cancelled class is never counted as held and attendance marks will be recalculated. You can reopen it
            later with a reason.
          </p>
          <label className="mb-3 block text-sm font-medium">
            Reason (optional)
            <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} className={INPUT} />
          </label>
          <div className="flex gap-2">
            <button className={BTN_GHOST} onClick={() => setDlg(null)}>
              Keep class
            </button>
            <button
              className={BTN_DANGER}
              disabled={busy}
              onClick={() =>
                act(async () => {
                  await facultyPost(`/faculty/sections/${id}/attendance/cancel`, { date, reason });
                  toast("Class cancelled");
                })
              }
            >
              Cancel class
            </button>
          </div>
        </section>
      ) : null}
      {dlg === "reopen" ? (
        <section className={CARD} role="dialog" aria-label="Reopen class">
          <h2 className={`mb-2 ${SECTION_TITLE}`}>Reopen class on {date}?</h2>
          <p className="mb-3 text-sm text-muted">
            Reopening lets you record attendance for this date. The cancellation is kept in the audit history.
          </p>
          <label className="mb-3 block text-sm font-medium">
            Reason (required)
            <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} className={INPUT} />
          </label>
          <div className="flex gap-2">
            <button className={BTN_GHOST} onClick={() => setDlg(null)}>
              Close
            </button>
            <button
              className={BTN}
              disabled={busy || reason.trim().length < 3}
              onClick={() =>
                act(async () => {
                  await facultyPost(`/faculty/sections/${id}/attendance/reopen`, { date, reason });
                  toast("Class reopened");
                })
              }
            >
              Reopen
            </button>
          </div>
        </section>
      ) : null}
    </div>
  );
}

export default FacultyWorkspacePage;
