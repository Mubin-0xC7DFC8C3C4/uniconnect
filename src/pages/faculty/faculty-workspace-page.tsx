/**
 * Faculty section workspace (Phase 2 Stage A).
 *
 * Adapted from the Faculty module's frontend/src/pages/Workspace.tsx
 * (SectionWorkspace: Classroom submissions & marking, Attendance, Marks
 * sheet) into UniConnect's layout (PageHeader, Tailwind, sonner). No
 * demo mode, no dev-user header, no DemoTag.
 *
 * The section id comes from the `sectionId` prop (Stage B passes the
 * route param from /faculty/sections/$id); it falls back to the last
 * path segment so the page also works when opened directly.
 *
 * Stage B wires this page to /faculty/sections/$id — see
 * hidden_files/stage-b-integration-notes.md.
 */
import { Fragment, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { FacultyGate } from "./faculty-register-page";
import {
  errMsg,
  facultyDownload,
  facultyGet,
  facultyPatch,
  facultyPost,
  facultyPut,
  fmtDate,
  useFacultyLoad,
} from "./faculty-api";

const BTN = "rounded-md bg-accent px-4 py-2 text-sm font-medium text-on-accent disabled:opacity-50";
const BTN_GHOST = "rounded-md border border-line px-4 py-2 text-sm font-medium disabled:opacity-50";
const BTN_DANGER = "rounded-md bg-danger px-4 py-2 text-sm font-medium text-white disabled:opacity-50";
const INPUT = "w-full rounded-md border border-line bg-bg px-3 py-2 text-sm outline-none focus:border-accent";
const CELL_INPUT = "w-24 rounded-md border border-line bg-bg px-2 py-1 text-sm text-right outline-none focus:border-accent";

const CATS: Array<["ASSIGNMENT" | "PROJECT" | "OTHERS", string]> = [
  ["ASSIGNMENT", "Assignment"],
  ["PROJECT", "Project"],
  ["OTHERS", "Others"],
];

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
        schedule: { day: string; startTime: string; endTime: string; room: string }[];
      }>(`/faculty/sections/${id}`),
    [id],
  );
  // Deep links from the attendance index (`/faculty/attendance`):
  // `?tab=attendance` opens the Attendance tab and `?date=YYYY-MM-DD`
  // preselects that session's date (e.g. a history row's Update).
  // Anything unrecognised falls back to the submissions tab / today.
  const search = new URLSearchParams(window.location.search);
  const tabParam = search.get("tab");
  const initialTab =
    tabParam === "attendance" || tabParam === "sheet" ? tabParam : "submissions";
  const dateParam = search.get("date");
  const initialDate =
    dateParam && /^\d{4}-\d{2}-\d{2}$/.test(dateParam) ? dateParam : undefined;
  const [tab, setTab] = useState(initialTab);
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
              title={`${c.courseCode} — ${c.courseTitle}`}
              lede={`${c.batch} · Section ${c.section} · ${c.schedule.map((s) => `${s.day.slice(0, 3)} ${s.startTime}–${s.endTime} (${s.room})`).join(" · ") || "No schedule set"}`}
            />
            <div className="flex flex-wrap gap-2" role="tablist" aria-label="Section workspace">
              {[
                ["submissions", "Classroom submissions & marking"],
                ["attendance", "Attendance"],
                ["sheet", "Marks sheet"],
              ].map(([key, label]) => (
                <button
                  key={key}
                  role="tab"
                  aria-selected={tab === key}
                  className={tab === key ? BTN : BTN_GHOST}
                  onClick={() => setTab(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            {tab === "submissions" ? <SubmissionsTab id={id} /> : null}
            {tab === "attendance" ? <AttendanceTab id={id} initialDate={initialDate} /> : null}
            {tab === "sheet" ? <SheetTab id={id} /> : null}
          </>
        )}
      </div>
    </FacultyGate>
  );
}

function SubmissionsTab({ id }: { id: string }) {
  const g = useFacultyLoad(
    () =>
      facultyGet<{
        classroom: {
          mapped: boolean;
          classroomCourseName?: string | null;
          lastSync?: { status: string; finishedAt: string | null; stats?: { coursework: number; unmatchedClassroomStudents: number } | null; error?: string | null } | null;
        };
        items: { id: string; title: string; category: string; categoryOverridden: boolean; maxPoints: string | null; source: string }[];
        students: {
          studentRef: string;
          studentId: string;
          name: string;
          categories: Record<string, { status: string; total: number; submitted: number; items: { itemId: string; title: string; status: string; marks: string | null; maxPoints: string | null; submittedAt: string | null; attachments: { title: string; url: string }[] }[] }>;
        }[];
        categoryMaximums: Record<string, string>;
        locked: boolean;
      }>(`/faculty/sections/${id}/submissions`),
    [id],
  );
  const [open, setOpen] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [courses, setCourses] = useState<{ id: string; name: string }[] | null>(null);
  const [pick, setPick] = useState("");
  const d = g.data;
  const dirty = useMemo(() => Object.keys(drafts), [drafts]);
  const key = (item: string, st: string) => `${item}|${st}`;

  async function act(fn: () => Promise<void>) {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      toast(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  async function saveEntries(entries: { itemId: string; studentRef: string; marks: string | null }[]) {
    await act(async () => {
      await facultyPut(`/faculty/sections/${id}/marks`, { entries });
      toast(`Saved ${entries.length} mark${entries.length > 1 ? "s" : ""}`);
      setDrafts((x) => {
        const n = { ...x };
        entries.forEach((e) => delete n[key(e.itemId, e.studentRef)]);
        return n;
      });
      await g.reload();
    });
  }

  if (g.loading && !d) return <EmptyState title="Loading submissions…" body="" />;
  if (g.error || !d) return <p className="text-sm text-danger">{g.error ?? "Could not load submissions."}</p>;

  return (
    <div className="flex flex-col gap-6">
      <section className="rounded-md border border-line bg-surface p-5">
        <h2 className="mb-2 text-base font-semibold">Classroom link</h2>
        <p className="mb-3 text-sm">
          {d.classroom.mapped ? (
            <>
              Linked to <strong>{d.classroom.classroomCourseName}</strong>.
            </>
          ) : (
            "This section is not linked to a Google Classroom course yet."
          )}
          {d.classroom.lastSync ? (
            <>
              {" "}
              Last sync: {d.classroom.lastSync.status} {fmtDate(d.classroom.lastSync.finishedAt)}
              {d.classroom.lastSync.error ? ` — ${d.classroom.lastSync.error}` : ""}
            </>
          ) : null}
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <button
            className={BTN_GHOST}
            disabled={busy}
            onClick={() =>
              act(async () => {
                const r = await facultyGet<{ courses: { id: string; name: string }[] }>("/google/classroom-courses");
                setCourses(r.courses);
                setPick(r.courses[0]?.id ?? "");
                if (r.courses.length === 0) toast("No active Classroom courses found for your Google account");
              })
            }
          >
            Choose Classroom course…
          </button>
          {courses && courses.length > 0 ? (
            <>
              <select value={pick} onChange={(e) => setPick(e.target.value)} className={INPUT}>
                {courses.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
              <button
                className={BTN}
                disabled={busy}
                onClick={() =>
                  act(async () => {
                    await facultyPut(`/faculty/sections/${id}/classroom-mapping`, { classroomCourseId: pick });
                    toast("Linked");
                    setCourses(null);
                    await g.reload();
                  })
                }
              >
                Link
              </button>
            </>
          ) : null}
          <button
            className={BTN}
            disabled={busy || !d.classroom.mapped}
            onClick={() =>
              act(async () => {
                const r = await facultyPost<{ coursework: number; submissionsStored: number }>(`/faculty/sections/${id}/sync`);
                toast(`Synchronized ${r.coursework} coursework items (${r.submissionsStored} submissions)`);
                await g.reload();
              })
            }
          >
            {busy ? "Working…" : "Sync now"}
          </button>
        </div>
        {!d.classroom.mapped ? (
          <p className="mt-2 text-sm text-muted">Connect Google on the dashboard first, then link a course.</p>
        ) : null}
      </section>

      {d.items.length > 0 ? (
        <section className="rounded-md border border-line bg-surface p-5">
          <h2 className="mb-2 text-base font-semibold">Coursework items</h2>
          <p className="mb-3 text-sm text-muted">
            Categories are detected from the title/type. Change one if it was detected wrongly; your choice is kept on
            every future sync.
          </p>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-muted">
                <th className="py-2 pr-2">Title</th>
                <th className="py-2 pr-2">Category</th>
                <th className="py-2 text-right">Max points</th>
              </tr>
            </thead>
            <tbody>
              {d.items.map((i) => (
                <tr key={i.id} className="border-t border-line">
                  <td className="py-2 pr-2">{i.title}</td>
                  <td className="py-2 pr-2">
                    <select
                      aria-label={`Category for ${i.title}`}
                      value={i.category}
                      disabled={d.locked}
                      className={INPUT}
                      onChange={(e) =>
                        act(async () => {
                          await facultyPatch(`/faculty/sections/${id}/coursework/${i.id}`, { category: e.target.value });
                          await g.reload();
                        })
                      }
                    >
                      {CATS.map(([v, l]) => (
                        <option key={v} value={v}>
                          {l}
                        </option>
                      ))}
                    </select>
                    {i.categoryOverridden ? <small className="text-muted"> (set by you)</small> : null}
                  </td>
                  <td className="py-2 text-right">{i.maxPoints ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ) : null}

      <section className="rounded-md border border-line bg-surface p-5">
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-base font-semibold">Students ({d.students.length})</h2>
          <button
            className={BTN}
            disabled={busy || dirty.length === 0 || d.locked}
            onClick={() =>
              saveEntries(
                dirty.map((k) => {
                  const [itemId, studentRef] = k.split("|");
                  return { itemId, studentRef, marks: drafts[k].trim() === "" ? null : drafts[k].trim() };
                }),
              )
            }
          >
            Save all changes ({dirty.length})
          </button>
        </div>
        {d.locked ? <p className="mb-3 text-sm text-muted">Sheet submitted — marks locked.</p> : null}
        {d.students.length === 0 ? (
          <EmptyState title="No enrolled students found for this section" body="" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-muted">
                  <th className="py-2 pr-2">Student ID</th>
                  <th className="py-2 pr-2">Name</th>
                  {CATS.map(([, l]) => (
                    <th key={l} className="py-2 pr-2">
                      {l}
                    </th>
                  ))}
                  <th />
                </tr>
              </thead>
              <tbody>
                {d.students.map((s) => (
                  <Fragment key={s.studentRef}>
                    <tr className="border-t border-line">
                      <td className="py-2 pr-2">{s.studentId}</td>
                      <td className="py-2 pr-2">{s.name}</td>
                      {CATS.map(([c]) => (
                        <td key={c} className="py-2 pr-2">
                          {s.categories[c].status}
                          {s.categories[c].total > 1 ? ` ${s.categories[c].submitted}/${s.categories[c].total}` : ""}
                        </td>
                      ))}
                      <td>
                        <button className={BTN_GHOST} onClick={() => setOpen(open === s.studentRef ? null : s.studentRef)}>
                          {open === s.studentRef ? "Hide" : "Marks & files"}
                        </button>
                      </td>
                    </tr>
                    {open === s.studentRef ? (
                      <tr>
                        <td colSpan={6} className="py-3">
                          {CATS.map(([c, l]) =>
                            s.categories[c].items.length > 0 ? (
                              <div key={c} className="mb-4">
                                <h3 className="text-sm font-semibold">
                                  {l}{" "}
                                  <small className="font-normal text-muted">(max {d.categoryMaximums[c]})</small>
                                </h3>
                                {s.categories[c].items.map((it) => {
                                  const k = key(it.itemId, s.studentRef);
                                  const v = drafts[k] ?? it.marks ?? "";
                                  return (
                                    <div key={it.itemId} className="mt-2 flex flex-wrap items-center gap-3 text-sm">
                                      <strong>{it.title}</strong>
                                      <span className="text-muted">{it.status}</span>
                                      <span className="text-muted">
                                        {it.attachments.length === 0
                                          ? "No accessible attachment"
                                          : it.attachments.map((a) => (
                                              <a key={a.url} href={a.url} target="_blank" rel="noopener noreferrer" className="mr-2 underline">
                                                {a.title}
                                              </a>
                                            ))}
                                      </span>
                                      <input
                                        aria-label={`Marks for ${it.title}`}
                                        inputMode="decimal"
                                        value={v}
                                        disabled={d.locked}
                                        placeholder={`/ ${it.maxPoints ?? d.categoryMaximums[c]}`}
                                        className={CELL_INPUT}
                                        onChange={(e) => setDrafts((x) => ({ ...x, [k]: e.target.value }))}
                                      />
                                      <button
                                        className={BTN_GHOST}
                                        disabled={busy || d.locked || drafts[k] === undefined}
                                        onClick={() =>
                                          saveEntries([
                                            { itemId: it.itemId, studentRef: s.studentRef, marks: v.trim() === "" ? null : v.trim() },
                                          ])
                                        }
                                      >
                                        {it.marks === null ? "Save" : "Update"}
                                      </button>
                                    </div>
                                  );
                                })}
                              </div>
                            ) : null,
                          )}
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

function AttendanceTab({ id, initialDate }: { id: string; initialDate?: string }) {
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
  const [marks, setMarks] = useState<Record<string, "PRESENT" | "ABSENT">>({});
  const [dlg, setDlg] = useState<null | "cancel" | "reopen">(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const d = day.data;
  useEffect(() => {
    if (day.data) {
      setMarks(
        Object.fromEntries(
          day.data.students.filter((s) => s.status).map((s) => [s.studentRef, s.status as "PRESENT" | "ABSENT"]),
        ),
      );
    }
  }, [day.data]);
  const cancelled = d?.session?.status === "CANCELLED";
  // Save stays disabled until every roster row has a status — the
  // server enforces the same full-roster rule, this is the honest
  // client-side mirror (a failed save keeps the local marks).
  const allMarked = !!d && d.students.length > 0 && d.students.every((s) => marks[s.studentRef]);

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

  return (
    <div className="flex flex-col gap-6">
      <section className="rounded-md border border-line bg-surface p-5">
        <div className="mb-3 flex flex-wrap items-center gap-3">
          <label className="text-sm font-medium">
            Date{" "}
            <input type="date" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} className={INPUT} />
          </label>
          <span className="text-sm text-muted">
            {!d ? "" : !d.session ? "No attendance recorded" : cancelled ? "Class cancelled" : d.session.hasRecords ? "Attendance saved" : "Reopened — not recorded yet"}
            {d?.locked ? " · Locked: sheet submitted" : ""}
          </span>
          <div className="flex gap-2">
            <button
              className={BTN}
              disabled={busy || !d || cancelled || d.locked || !allMarked}
              onClick={() =>
                act(async () => {
                  const r = await facultyPut<{ present: number; absent: number }>(`/faculty/sections/${id}/attendance`, {
                    date,
                    records: d!.students.map((s) => ({ studentRef: s.studentRef, status: marks[s.studentRef] })),
                  });
                  toast(`Saved: ${r.present} present, ${r.absent} absent`);
                })
              }
            >
              Save attendance
            </button>
            {cancelled ? (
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
          <p className="mb-3 rounded-md border border-line bg-surface px-3 py-2 text-sm text-danger">
            This class is cancelled{d.session?.cancelReason ? ` (${d.session.cancelReason})` : ""}. It does not count as
            a held class. Reopen it to record attendance.
          </p>
        ) : null}
        {day.loading && !d ? (
          <p className="text-sm text-muted">Loading…</p>
        ) : day.error ? (
          <p className="text-sm text-danger">{day.error}</p>
        ) : !d || d.students.length === 0 ? (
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
                {d.students.map((s) => (
                  <tr key={s.studentRef} className="border-t border-line">
                    <td className="py-2 pr-2">{s.studentId}</td>
                    <td className="py-2 pr-2">{s.name}</td>
                    <td className="py-2">
                      <fieldset disabled={cancelled || d.locked} className="flex gap-2">
                        {(["PRESENT", "ABSENT"] as const).map((v) => (
                          <label
                            key={v}
                            className={`cursor-pointer rounded-md border px-3 py-1 ${marks[s.studentRef] === v ? "border-accent bg-accent text-on-accent" : "border-line"}`}
                          >
                            <input
                              type="radio"
                              name={`a-${s.studentRef}`}
                              className="sr-only"
                              checked={marks[s.studentRef] === v}
                              onChange={() => setMarks((m) => ({ ...m, [s.studentRef]: v }))}
                            />
                            {v === "PRESENT" ? "Present" : "Absent"}
                          </label>
                        ))}
                      </fieldset>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!cancelled && !d.locked ? (
              <div className="mt-3 flex gap-2">
                <button
                  className={BTN_GHOST}
                  onClick={() => setMarks(Object.fromEntries(d.students.map((s) => [s.studentRef, "PRESENT" as const])))}
                >
                  Mark everyone present
                </button>
                <button
                  className={BTN_GHOST}
                  onClick={() => setMarks(Object.fromEntries(d.students.map((s) => [s.studentRef, "ABSENT" as const])))}
                >
                  Mark everyone absent
                </button>
              </div>
            ) : null}
          </div>
        )}
      </section>

      <section className="rounded-md border border-line bg-surface p-5">
        <h2 className="mb-3 text-base font-semibold">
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
                {matrix.data.students.map((s) => (
                  <tr key={s.studentRef} className="border-t border-line">
                    <td className="py-2 pr-2">
                      {s.studentId}
                      <small className="block text-muted">{s.name}</small>
                    </td>
                    {s.cells.map((c, i) => (
                      <td key={i} className="py-2 pr-2 text-center">
                        {c === "PRESENT" ? "P" : c === "ABSENT" ? "A" : c === "CANCELLED" ? "C" : "–"}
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

      {dlg === "cancel" ? (
        <section className="rounded-md border border-line bg-surface p-5" role="dialog" aria-label="Cancel class">
          <h2 className="mb-2 text-base font-semibold">Cancel class on {date}?</h2>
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
        <section className="rounded-md border border-line bg-surface p-5" role="dialog" aria-label="Reopen class">
          <h2 className="mb-2 text-base font-semibold">Reopen class on {date}?</h2>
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

function SheetTab({ id }: { id: string }) {
  const s = useFacultyLoad(
    () =>
      facultyGet<{
        course: { maximums: { assignment: string; project: string; others: string; attendance: string } };
        sheet: { status: string; version: number; submittedAt: string | null };
        editable: boolean;
        entries: {
          studentRef: string;
          studentId: string;
          studentName: string;
          assignment: string | null;
          project: string | null;
          others: string | null;
          assignmentSource: string;
          projectSource: string;
          othersSource: string;
          attendance: string | null;
          total: string;
        }[];
      }>(`/faculty/sections/${id}/marks-sheet`),
    [id],
  );
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const d = s.data;
  const keys = Object.keys(drafts);

  async function act(fn: () => Promise<void>) {
    setBusy(true);
    try {
      await fn();
      await s.reload();
    } catch (e) {
      toast(errMsg(e));
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  }

  if (s.loading && !d) return <EmptyState title="Loading marks sheet…" body="" />;
  if (s.error || !d) return <p className="text-sm text-danger">{s.error ?? "Could not load the marks sheet."}</p>;

  const cols: Array<["assignment" | "project" | "others", string]> = [
    ["assignment", "Assignment"],
    ["project", "Project"],
    ["others", "Others"],
  ];
  return (
    <section className="rounded-md border border-line bg-surface p-5">
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <h2 className="text-base font-semibold">Marks distribution</h2>
        <span className="text-sm text-muted">{d.sheet.status}</span>
        {d.sheet.submittedAt ? <span className="text-sm text-muted">Submitted {fmtDate(d.sheet.submittedAt)}</span> : null}
      </div>
      {!d.editable ? (
        <p className="mb-3 rounded-md border border-line px-3 py-2 text-sm">
          This sheet was submitted to Admin and is locked. An administrator must return it for correction before you
          can change anything.
        </p>
      ) : null}
      {d.sheet.status === "RETURNED_FOR_CORRECTION" ? (
        <p className="mb-3 rounded-md border border-line px-3 py-2 text-sm text-danger">
          The administrator returned this sheet for correction. Make your changes and submit it again.
        </p>
      ) : null}
      <p className="mb-3 text-sm text-muted">
        Maximums — Assignment {d.course.maximums.assignment}, Project {d.course.maximums.project}, Others{" "}
        {d.course.maximums.others}, Attendance {d.course.maximums.attendance}. Assignment/Project/Others are filled
        from synchronized marks; type a value to override a cell, clear it to go back to the synchronized value.
        Attendance and Total are automatic.
      </p>
      <div className="mb-3 flex flex-wrap gap-2">
        <button
          className={BTN}
          disabled={busy || keys.length === 0 || !d.editable}
          onClick={() =>
            act(async () => {
              const by: Record<string, Record<string, unknown>> = {};
              keys.forEach((k) => {
                const [ref, col] = k.split("|");
                (by[ref] ??= { studentRef: ref })[col] = drafts[k].trim() === "" ? null : drafts[k].trim();
              });
              await facultyPut(`/faculty/sections/${id}/marks-sheet`, {
                entries: Object.values(by),
                expectedVersion: d.sheet.version,
              });
              setDrafts({});
              toast("Marks sheet saved");
            })
          }
        >
          Save changes{keys.length ? ` (${keys.length})` : ""}
        </button>
        <button
          className={BTN_GHOST}
          disabled={busy}
          onClick={() => facultyDownload(`/faculty/sections/${id}/marks-sheet.csv`, "marks.csv").catch((e) => toast(errMsg(e)))}
        >
          Download CSV
        </button>
        <button
          className={BTN_DANGER}
          disabled={busy || !d.editable || keys.length > 0}
          title={keys.length ? "Save your changes first" : undefined}
          onClick={() => setConfirm(true)}
        >
          Submit sheet to Admin
        </button>
      </div>
      {d.entries.length === 0 ? (
        <EmptyState title="No students on this sheet" body="" />
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-muted">
                <th className="py-2 pr-2">Student ID</th>
                <th className="py-2 pr-2">Student Name</th>
                {cols.map(([, l]) => (
                  <th key={l} className="py-2 text-right">
                    {l}
                  </th>
                ))}
                <th className="py-2 text-right">Attendance (Auto)</th>
                <th className="py-2 text-right">Total</th>
              </tr>
            </thead>
            <tbody>
              {d.entries.map((e) => (
                <tr key={e.studentRef} className="border-t border-line">
                  <td className="py-2 pr-2">{e.studentId}</td>
                  <td className="py-2 pr-2">{e.studentName}</td>
                  {cols.map(([c, l]) => {
                    const k = `${e.studentRef}|${c}`;
                    return (
                      <td key={c} className="py-2 text-right">
                        <input
                          aria-label={`${l} marks for ${e.studentName}`}
                          inputMode="decimal"
                          disabled={!d.editable}
                          value={drafts[k] ?? e[c] ?? ""}
                          className={CELL_INPUT}
                          onChange={(ev) => setDrafts((x) => ({ ...x, [k]: ev.target.value }))}
                        />
                      </td>
                    );
                  })}
                  <td className="py-2 text-right">{e.attendance ?? "0.00"}</td>
                  <td className="py-2 text-right">
                    <strong>{e.total}</strong>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {confirm ? (
        <section className="mt-4 rounded-md border border-line p-4" role="dialog" aria-label="Submit marks sheet">
          <h3 className="mb-2 font-semibold">Submit marks sheet to Admin?</h3>
          <p className="mb-3 text-sm text-muted">
            After submission the sheet, attendance and marks are locked. Only an administrator can return it to you for
            correction.
          </p>
          <div className="flex gap-2">
            <button className={BTN_GHOST} onClick={() => setConfirm(false)}>
              Not yet
            </button>
            <button
              className={BTN_DANGER}
              disabled={busy}
              onClick={() =>
                act(async () => {
                  await facultyPost(`/faculty/sections/${id}/marks-sheet/submit`);
                  toast("Marks sheet submitted to Admin");
                })
              }
            >
              Submit
            </button>
          </div>
        </section>
      ) : null}
    </section>
  );
}

export default FacultyWorkspacePage;
