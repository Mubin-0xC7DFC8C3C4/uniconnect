/**
 * Faculty routine (Phase 2C, PDF p. 3).
 *
 * One day at a time — `<< Today >>` navigation, exactly as the
 * wireframe: Previous day / Today / Next day, Sun–Thu academic week,
 * Friday and Saturday render an honest empty state ("no classes",
 * never another day's classes). Each class is a card in the PDF's
 * column order: Time | Room No | Batch ( section ) | Course Name
 * (the course code is shown alongside the name — the data model
 * distinguishes courses by code and names alone can repeat).
 *
 * The data is the server-filtered week for the signed-in faculty
 * member only (`GET /faculty/routine`): the page takes no
 * batch/section/offering parameter and never filters client-side —
 * a faculty member with no matching classes sees the empty state,
 * never another faculty member's classes.
 *
 * Routine download is INTENTIONALLY deferred (owner decision A10):
 * this page has no download button. The existing "Download routine
 * (CSV)" on the dashboard still reads the admin-entered assignment
 * timetable and is untouched.
 */
import { useMemo, useState } from "react";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";
import { errMsg, facultyGet, useFacultyLoad } from "./faculty-api";
import { FacultyGate } from "./faculty-register-page";
import {
  dayOfWeek,
  formatDayDate,
  formatShortDate,
  isAcademicDay,
  shiftDay,
  todayIso,
} from "@/lib/routine/day-nav";
import type { FacultyRoutine } from "@/lib/faculty/services/routine-read";

const BTN = "rounded-md bg-accent px-4 py-2 text-sm font-medium text-on-accent disabled:opacity-50";
const BTN_GHOST = "rounded-md border border-line px-4 py-2 text-sm font-medium disabled:opacity-50";

export function FacultyRoutinePage() {
  const routine = useFacultyLoad(() => facultyGet<FacultyRoutine>("/faculty/routine"), []);
  const [dayIso, setDayIso] = useState(() => todayIso());
  const data = routine.data;

  const dow = dayOfWeek(dayIso);
  const todays = useMemo(
    () =>
      (data?.entries ?? [])
        .filter((e) => dow !== null && e.dayOfWeek === dow)
        .slice()
        .sort((a, b) => a.startTime.localeCompare(b.startTime)),
    [data, dow],
  );

  return (
    <FacultyGate>
      <div className="flex flex-col gap-6">
        <PageHeader
          kicker="Faculty"
          title="Routine"
          lede="Your classes from the published class routine — one day at a time, in class-time order."
        />

        {routine.loading && !data ? (
          <div className="flex flex-col gap-3" aria-label="Loading your routine">
            <div className="h-10 animate-pulse rounded-md bg-surface" />
            <div className="h-24 animate-pulse rounded-md bg-surface" />
            <p className="text-sm text-muted">Loading your routine…</p>
          </div>
        ) : routine.error ? (
          <EmptyState title="Your routine could not be loaded." body={errMsg(routine.error)} />
        ) : !data || data.versions.length === 0 ? (
          <EmptyState
            title="No routine published yet."
            body="The registrar has not published a class routine for the current session yet. Once published, the classes carrying your teacher initial will appear here."
          />
        ) : data.entries.length === 0 ? (
          !data.shortForm ? (
            <EmptyState
              title="Your routine short form is not set"
              body="Your classes are matched from the published routine by your teacher initial. Ask the administrator to set your short form, and your classes will appear here."
            />
          ) : (
            <EmptyState
              title="No classes in the published routine yet"
              body={`No classes carrying your short form ${data.shortForm} are in the published routine yet. They will appear here once published.`}
            />
          )
        ) : (
          <>
            <p className="type-sm text-muted">
              {data.versions
                .map(
                  (v) =>
                    `${v.sessionName ?? "Current session"} · Routine version ${v.versionNo}${v.publishedAt ? ` · published ${formatShortDate(v.publishedAt)}` : ""}`,
                )
                .join(" · ")}
            </p>

            <section aria-label="Day navigation" className="flex flex-wrap items-center gap-3">
              <button
                id="routine-prev-day"
                className={BTN_GHOST}
                onClick={() => setDayIso((d) => shiftDay(d, -1))}
              >
                ‹ Previous day
              </button>
              <button id="routine-today" className={BTN} onClick={() => setDayIso(todayIso())}>
                Today
              </button>
              <button
                id="routine-next-day"
                className={BTN_GHOST}
                onClick={() => setDayIso((d) => shiftDay(d, 1))}
              >
                Next day ›
              </button>
              <h2 id="routine-day-heading" className="text-base font-semibold">
                {formatDayDate(dayIso)}
              </h2>
            </section>

            {todays.length === 0 ? (
              <EmptyState
                title={`No classes on ${formatDayDate(dayIso)}.`}
                body={
                  dow !== null && dow >= 5
                    ? "The academic week runs Sunday to Thursday — Friday and Saturday have no classes."
                    : "You have no classes on this day."
                }
              />
            ) : (
              <div className="flex flex-col gap-3">
                <div className="hidden grid-cols-[1fr_1fr_1fr_2fr] gap-3 px-4 text-xs font-semibold uppercase tracking-wider text-muted md:grid">
                  <span>Time</span>
                  <span>Room No</span>
                  <span>Batch (section)</span>
                  <span>Course Name</span>
                </div>
                {todays.map((e) => (
                  <article
                    key={e.id}
                    className="grid grid-cols-2 gap-3 rounded-md border border-line bg-surface px-4 py-3 text-sm md:grid-cols-[1fr_1fr_1fr_2fr]"
                  >
                    <div>
                      <span className="block text-xs font-semibold uppercase tracking-wider text-muted md:hidden">
                        Time
                      </span>
                      <span className="font-medium text-fg">
                        {e.startTime}–{e.endTime}
                      </span>
                    </div>
                    <div>
                      <span className="block text-xs font-semibold uppercase tracking-wider text-muted md:hidden">
                        Room No
                      </span>
                      {e.room ? `Room ${e.room}` : "Room —"}
                    </div>
                    <div>
                      <span className="block text-xs font-semibold uppercase tracking-wider text-muted md:hidden">
                        Batch (section)
                      </span>
                      {e.batchNo !== null
                        ? `${e.batchNo}${e.section ? ` (${e.section})` : ""}`
                        : "—"}
                    </div>
                    <div>
                      <span className="block text-xs font-semibold uppercase tracking-wider text-muted md:hidden">
                        Course Name
                      </span>
                      <span className="font-medium text-fg">
                        {e.courseTitle ?? e.courseShortForm ?? "—"}
                      </span>
                      {e.courseCode ? (
                        <span className="block text-xs text-muted">{e.courseCode}</span>
                      ) : null}
                    </div>
                  </article>
                ))}
              </div>
            )}

            <p className="type-xs text-muted">
              {isAcademicDay(dayIso)
                ? "Showing your classes for this day only."
                : "Friday and Saturday are outside the academic week."}{" "}
              <button className="underline" onClick={() => void routine.reload()}>
                Refresh
              </button>
            </p>
          </>
        )}
      </div>
    </FacultyGate>
  );
}

export default FacultyRoutinePage;
