// Master class routine — real published data (Phase 2 Stage B).
//
// The page reads only the authenticated student's own routine: the
// current published version for their enrollment's batch + section.
// There is no batch/section/student parameter to manipulate — the
// server resolves everything from the session's student record.
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";
import { fetchMyRoutine, type MyRoutine } from "@/lib/routine/routine-client";
import { fetchMyProfile, type MyProfile } from "@/lib/student/client";
import { AcademicCompletionPrompt } from "@/components/student/academic-completion-prompt";
import { formatDateLabel } from "@/lib/format";
import { formatTimeRange12h } from "@/lib/time-format";
import { Button } from "@/components/ui/button";
import { downloadMyRoutinePdf } from "@/lib/downloads/downloads-client";

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday"];

export function RoutinePage() {
  const [data, setData] = useState<MyRoutine | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // The department in the page header comes from the student's own
  // record — it used to be hardcoded to CSE for every student.
  // A failed fetch leaves the header without a department, never a
  // wrong one.
  const [profile, setProfile] = useState<MyProfile | null>(null);

  const [downloading, setDownloading] = useState(false);

  // Always read the current published routine (D12): no caching, and
  // the page re-reads when it regains focus, so a routine published
  // while the page is open appears without a manual reload.
  const load = useCallback((silent: boolean) => {
    fetchMyRoutine()
      .then((fresh) => {
        setData(fresh);
        setError(null);
      })
      .catch((err: unknown) => {
        if (silent) return; // keep showing the last good routine
        const message = err instanceof Error ? err.message : "Failed to load your routine.";
        setError(message);
        toast.error(message);
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load(false);
    const refresh = () => {
      if (document.visibilityState === "visible") load(true);
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [load]);

  useEffect(() => {
    let cancelled = false;
    fetchMyProfile()
      .then((real) => {
        if (!cancelled) setProfile(real);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  const lede = `${profile?.department ? `Department of ${profile.department} · ` : ""}Metropolitan University. Your weekly academic schedule from the published routine.`;

  const slots = data
    ? [...new Map(data.entries.map((e) => [`${e.startTime}-${e.endTime}`, { startTime: e.startTime, endTime: e.endTime }])).values()].sort(
        (a, b) => a.startTime.localeCompare(b.startTime),
      )
    : [];

  return (
    <div className="flex flex-col gap-10">
      <PageHeader
        kicker="Routine"
        title="Master Class Routine"
        lede={lede}
        actions={
          data && data.entries.length > 0 ? (
            <Button
              variant="secondary"
              className="h-9 px-3.5 text-xs font-medium"
              disabled={downloading}
              onClick={() => {
                setDownloading(true);
                downloadMyRoutinePdf()
                  .catch((err: unknown) =>
                    toast.error(err instanceof Error ? err.message : "Download failed."),
                  )
                  .finally(() => setDownloading(false));
              }}
            >
              {downloading ? "Downloading…" : "Download routine (PDF)"}
            </Button>
          ) : undefined
        }
      />

      {/* Phase 2F (D-9): non-blocking prompt for students approved
          before Batch/Section collection existed — they have no
          enrolment yet, so the routine below would be empty. */}
      <AcademicCompletionPrompt />

      {loading ? (
        <p className="type-sm text-muted">Loading your routine…</p>
      ) : error || !data ? (
        <EmptyState title="Your routine could not be loaded." body={error ?? "Try again shortly."} />
      ) : !data.enrolled ? (
        <EmptyState
          title="No routine connected yet."
          body="You have no active enrolment, so no timetable can be shown. Once the registrar enrols you in a batch and section and publishes a routine for it, it will appear here."
        />
      ) : data.versionNo === null ? (
        <EmptyState
          title="No routine published yet."
          body={`You are enrolled in batch ${data.batchNo ?? "—"} section ${data.section ?? "—"}${data.sessionName ? ` for ${data.sessionName}` : ""}, but the registrar has not published a routine for this session yet.`}
        />
      ) : data.entries.length === 0 ? (
        <EmptyState
          title="No classes in the published routine."
          body={`The current routine (version ${data.versionNo}) has no classes for batch ${data.batchNo ?? "—"} section ${data.section ?? "—"}.`}
        />
      ) : (
        <div className="space-y-4">
          <p className="type-sm text-muted">
            Batch {data.batchNo} · Section {data.section}
            {data.sessionName ? ` · ${data.sessionName}` : ""}
            {` · Routine version ${data.versionNo}`}
            {data.publishedAt ? ` · published ${formatDateLabel(data.publishedAt)}` : ""}
          </p>
          <div className="overflow-x-auto rounded-xl border border-line bg-surface shadow-xs">
            <table className="w-full min-w-[720px] border-collapse text-left type-sm">
              <thead>
                <tr className="border-b border-line text-xs font-semibold uppercase tracking-wider text-muted">
                  <th className="px-3 py-3">Day</th>
                  {slots.map((s) => (
                    <th key={`${s.startTime}-${s.endTime}`} className="px-3 py-3">{formatTimeRange12h(s.startTime, s.endTime)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {DAYS.map((day, di) => (
                  <tr key={day} className="border-b border-line align-top">
                    <td className="px-3 py-3 font-medium text-fg">{day}</td>
                    {slots.map((s) => {
                      const cell = data.entries.filter(
                        (e) => e.dayOfWeek === di && e.startTime === s.startTime,
                      );
                      return (
                        <td key={`${s.startTime}-${s.endTime}`} className="px-3 py-3">
                          {cell.length === 0 ? (
                            <span className="text-muted">—</span>
                          ) : (
                            <ul className="space-y-2">
                              {cell.map((e, i) => (
                                <li key={`${e.startTime}-${i}`}>
                                  <span className="block font-medium text-fg">{e.courseCode ?? "—"}</span>
                                  {e.courseTitle ? <span className="block type-xs text-muted">{e.courseTitle}</span> : null}
                                  <span className="block type-xs text-muted">
                                    {e.room ? `Room ${e.room}` : "Room —"}
                                    {e.facultyShortForm ? ` · ${e.facultyShortForm}` : ""}
                                  </span>
                                </li>
                              ))}
                            </ul>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

export default RoutinePage;
