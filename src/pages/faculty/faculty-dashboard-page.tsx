/**
 * Faculty dashboard (Phase 2 Stage A).
 *
 * Adapted from the Faculty module's frontend/src/pages/FacultyPages.tsx
 * (Dashboard, GoogleCard) into UniConnect's layout (PageHeader, Tailwind,
 * sonner). No demo mode: the demo-connect button is NOT shipped, and the
 * Google card shows the real connection state (or the "not configured"
 * message when the owner has not supplied credentials).
 *
 * Stage B wires this page to /faculty/dashboard — see
 * hidden_files/stage-b-integration-notes.md.
 */
import { useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { toast } from "sonner";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { FacultyGate } from "./faculty-register-page";
import {
  errMsg,
  facultyGet,
  facultyPost,
  fmtDate,
  useFacultyLoad,
} from "./faculty-api";

const BTN = "rounded-md bg-accent px-4 py-2 text-sm font-medium text-on-accent disabled:opacity-50";
const BTN_GHOST = "rounded-md border border-line px-4 py-2 text-sm font-medium disabled:opacity-50";

function Badge({ tone, children }: { tone: "green" | "amber" | "red" | "grey"; children: string }) {
  const colors: Record<string, string> = {
    green: "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200",
    amber: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200",
    red: "bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-200",
    grey: "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300",
  };
  return (
    <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${colors[tone]}`}>
      {children}
    </span>
  );
}

export function GoogleCard() {
  const status = useFacultyLoad(() => facultyGet<{
    connected: boolean;
    status: string;
    googleEmail: string | null;
    lastSyncedAt: string | null;
    lastError: string | null;
    isDemoConnection: boolean;
    demoMode: boolean;
  }>("/google/status"), []);
  const [busy, setBusy] = useState(false);
  const s = status.data;

  async function run(fn: () => Promise<void>) {
    setBusy(true);
    try {
      await fn();
      await status.reload();
    } catch (e) {
      toast(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="rounded-md border border-line bg-surface p-5">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="text-base font-semibold">Google Classroom</h2>
        {s ? (
          s.connected ? (
            <Badge tone="green">Connected</Badge>
          ) : s.status === "REVOKED" || s.status === "ERROR" ? (
            <Badge tone="red">Reconnect needed</Badge>
          ) : (
            <Badge tone="grey">Not connected</Badge>
          )
        ) : null}
      </div>
      {status.loading && !s ? (
        <p className="text-sm text-muted">Checking Google connection…</p>
      ) : status.error ? (
        <p className="text-sm text-danger">
          {status.error}{" "}
          <button className="underline" onClick={() => void status.reload()}>
            Retry
          </button>
        </p>
      ) : s ? (
        <>
          {s.connected ? (
            <dl className="mb-3 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
              <dt className="text-muted">Account</dt>
              <dd>{s.googleEmail}</dd>
              <dt className="text-muted">Last synchronized</dt>
              <dd>{s.lastSyncedAt ? fmtDate(s.lastSyncedAt) : "Never"}</dd>
            </dl>
          ) : (
            <p className="mb-3 text-sm text-muted">
              {s.lastError ??
                "Connect your Google account to import coursework and student submissions. UniConnect only requests read-only access."}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <button
              className={BTN}
              disabled={busy}
              onClick={() =>
                run(async () => {
                  const r = await facultyPost<{ authUrl: string }>("/google/connect");
                  window.location.assign(r.authUrl);
                })
              }
            >
              {s.connected ? "Reconnect Google Classroom" : "Connect Google Classroom"}
            </button>
            {(s.connected || s.status !== "NOT_CONNECTED") && (
              <button
                className={BTN_GHOST}
                disabled={busy}
                onClick={() =>
                  run(async () => {
                    await facultyPost("/google/disconnect");
                    toast("Disconnected");
                  })
                }
              >
                Disconnect
              </button>
            )}
          </div>
        </>
      ) : null}
    </section>
  );
}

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
  const className = "block rounded-md border border-line px-3 py-2 text-sm hover:border-line-strong";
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
  const google = new URLSearchParams(window.location.search).get("google");

  return (
    <FacultyGate>
      <div className="flex flex-col gap-6">
        <PageHeader
          kicker="Faculty"
          title="My week"
          lede={d ? `Sunday ${d.weekStart} – Thursday ${d.weekEnd}` : "Your classes for the week."}
        />
        {google === "connected" ? (
          <p className="rounded-md border border-line bg-surface px-4 py-3 text-sm" role="status">
            Google Classroom connected.
          </p>
        ) : null}
        {google === "failed" ? (
          <p className="rounded-md border border-line bg-surface px-4 py-3 text-sm text-danger" role="alert">
            Google connection failed: {new URLSearchParams(window.location.search).get("reason") ?? "unknown reason"}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <button className={BTN_GHOST} onClick={() => d && setDate(d.previousWeek)} disabled={!d}>
            ← Previous week
          </button>
          <button className={BTN_GHOST} onClick={() => setDate(undefined)}>
            This week
          </button>
          <button className={BTN_GHOST} onClick={() => d && setDate(d.nextWeek)} disabled={!d}>
            Next week →
          </button>
          <Link to="/faculty/routine" className={BTN_GHOST}>
            Routine
          </Link>
          <Link to="/faculty/attendance" className={BTN_GHOST}>
            Attendance
          </Link>
          <Link to="/faculty/results" className={BTN_GHOST}>
            Result
          </Link>
          <Link to="/faculty/settings" className={BTN_GHOST}>
            Settings
          </Link>
        </div>
        <div className="grid gap-6 lg:grid-cols-2">
          <section className="rounded-md border border-line bg-surface p-5">
            <h2 className="mb-3 text-base font-semibold">Today’s classes</h2>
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
              <EmptyState title="No classes today" body="" />
            ) : (
              <ul className="flex flex-col gap-2">
                {d.todaysClasses.map((c) => (
                  <li key={(c.sectionCourseId ?? c.courseCode) + c.startTime + c.batch + c.section}>
                    <ClassCard c={c}>
                      <strong>
                        {c.startTime}–{c.endTime}
                      </strong>{" "}
                      {c.courseCode} · {c.batch} / {c.section}{" "}
                      {c.room ? <span className="text-muted">Room {c.room}</span> : null}{" "}
                      {c.sessionStatus === "CANCELLED" ? <Badge tone="red">Cancelled</Badge> : null}
                    </ClassCard>
                  </li>
                ))}
              </ul>
            )}
          </section>
          <GoogleCard />
        </div>
        <section className="rounded-md border border-line bg-surface p-5">
          <h2 className="mb-3 text-base font-semibold">Timetable</h2>
          {dash.loading && !d ? (
            <p className="text-sm text-muted">Loading…</p>
          ) : d ? (
            <div className="grid gap-3 md:grid-cols-5">
              {d.days.map((day) => (
                <div key={day.date} className="flex flex-col gap-2">
                  <div className="text-sm font-semibold">
                    {day.day} <span className="font-normal text-muted">{day.date.slice(5)}</span>
                  </div>
                  {day.classes.length === 0 ? (
                    <p className="text-sm text-faint">—</p>
                  ) : (
                    day.classes.map((c) => (
                      <ClassCard
                        key={(c.sectionCourseId ?? c.courseCode) + c.startTime + c.batch + c.section}
                        c={c}
                      >
                        <b>{c.courseCode}</b>
                        <span className="block text-muted">{c.courseTitle}</span>
                        <span className="block">
                          {c.batch} · Sec {c.section}
                        </span>
                        <span className="block">
                          {c.startTime}–{c.endTime}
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
        <section className="rounded-md border border-line bg-surface p-5">
          <h2 className="mb-3 text-base font-semibold">My courses</h2>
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
                const card = (
                  <>
                    <span className="block text-sm font-semibold">{c.courseCode}</span>
                    <strong className="block">{c.courseTitle}</strong>
                    <span className="text-sm text-muted">
                      {c.batch} — Section {c.section}
                    </span>
                  </>
                );
                const key = (c.id ?? c.courseCode) + c.batch + c.section;
                const className = "rounded-md border border-line px-4 py-3 hover:border-line-strong";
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
