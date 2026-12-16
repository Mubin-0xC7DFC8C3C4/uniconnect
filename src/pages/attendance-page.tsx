// My attendance — a read-only projection of the faculty attendance
// records (Phase 2B).
//
// The page reads only the authenticated student's own records: the
// server resolves everything from the session's user id, and the
// numbers shown here are the same `fac_attendance_records` rows the
// faculty member saved — a faculty correction updates this view
// immediately. There is no batch/section/student parameter to
// manipulate. Cancelled classes are never counted as conducted.
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";
import { fetchMyAttendance, type MyAttendance } from "@/lib/attendance/attendance-client";
import { AcademicCompletionPrompt } from "@/components/student/academic-completion-prompt";
import { AttendanceBreakdownChart } from "@/components/charts/charts";
import { attendanceBreakdown } from "@/components/charts/chart-data";

export function AttendancePage() {
  const [data, setData] = useState<MyAttendance | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchMyAttendance()
      .then(setData)
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : "Failed to load your attendance.";
        setError(message);
        toast.error(message);
      })
      .finally(() => setLoading(false));
  }, []);

  return (
    <div className="flex flex-col gap-10">
      <PageHeader
        kicker="Academics"
        title="My Attendance"
        lede="Your attendance as recorded by your faculty members. Cancelled classes are not counted."
      />

      {/* Phase 2F (D-9): non-blocking prompt for students approved
          before Batch/Section collection existed — they have no
          enrolment yet. */}
      <AcademicCompletionPrompt />

      {loading ? (
        <p className="type-sm text-muted">Loading your attendance…</p>
      ) : error || !data ? (
        <EmptyState title="Your attendance could not be loaded." body={error ?? "Try again shortly."} />
      ) : data.courses.length === 0 ? (
        <EmptyState
          title="No attendance connected yet."
          body="You have no active enrolment, so no attendance can be shown. Once the registrar enrols you in a batch and section and your faculty members record classes, they will appear here."
        />
      ) : (
        <div className="space-y-8">
          <AttendanceBreakdownChart data={attendanceBreakdown(data.history)} />

          <section>
            <h2 className="mb-3 text-base font-semibold">By course</h2>
            <div className="overflow-x-auto rounded-xl border border-line bg-surface shadow-xs">
              <table className="w-full min-w-[640px] border-collapse text-left type-sm">
                <thead>
                  <tr className="border-b border-line text-xs font-semibold uppercase tracking-wider text-muted">
                    <th className="px-3 py-3">Course</th>
                    <th className="px-3 py-3">Batch · Section</th>
                    <th className="px-3 py-3 text-right">Total conducted</th>
                    <th className="px-3 py-3 text-right">Attended</th>
                    <th className="px-3 py-3 text-right">Missed</th>
                    <th className="px-3 py-3 text-right">Percentage</th>
                  </tr>
                </thead>
                <tbody>
                  {data.courses.map((c) => (
                    <tr key={c.sectionCourseId} className="border-b border-line">
                      <td className="px-3 py-3">
                        <span className="block font-medium text-fg">{c.courseCode}</span>
                        <span className="block type-xs text-muted">{c.courseTitle}</span>
                      </td>
                      <td className="px-3 py-3">
                        {c.batch} · Section {c.section}
                      </td>
                      <td className="px-3 py-3 text-right">{c.totalConducted}</td>
                      <td className="px-3 py-3 text-right">{c.attended}</td>
                      <td className="px-3 py-3 text-right">{c.missed}</td>
                      <td className="px-3 py-3 text-right">
                        {c.percentage === null ? "No classes held yet" : `${c.percentage}%`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <section>
            <h2 className="mb-3 text-base font-semibold">History</h2>
            {data.history.length === 0 ? (
              <EmptyState
                title="No classes recorded yet."
                body="Your faculty members have not recorded any classes for your courses yet."
              />
            ) : (
              <div className="overflow-x-auto rounded-xl border border-line bg-surface shadow-xs">
                <table className="w-full min-w-[480px] border-collapse text-left type-sm">
                  <thead>
                    <tr className="border-b border-line text-xs font-semibold uppercase tracking-wider text-muted">
                      <th className="px-3 py-3">Date</th>
                      <th className="px-3 py-3">Course</th>
                      <th className="px-3 py-3">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.history.map((h, i) => (
                      <tr key={`${h.date}-${h.courseCode}-${i}`} className="border-b border-line">
                        <td className="px-3 py-3">{h.date}</td>
                        <td className="px-3 py-3">
                          <span className="block font-medium text-fg">{h.courseCode}</span>
                          <span className="block type-xs text-muted">{h.courseTitle}</span>
                        </td>
                        <td className="px-3 py-3">{h.status === "PRESENT" ? "Present" : h.status === "LATE" ? "Late" : "Absent"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

export default AttendancePage;
