/**
 * Attendance Admin (read-only oversight, no migration).
 *
 * Centralized attendance visibility for the platform admin: one row
 * per section course with sessions held/cancelled, present/absent
 * counts and the attendance rate, plus a per-course drill-down
 * (sessions newest-first and a per-student present/absent summary).
 * Everything here READS the existing `fac_attendance_*` tables —
 * there is no way to mark, edit, cancel, or reopen attendance from
 * this screen; faculty keep marking it in their own module.
 *
 * A course with no sessions appears with zero counts and "No data"
 * instead of a rate: a course that has never held a class is an empty
 * state, not an omission. Rates count HELD sessions only — a
 * CANCELLED session has no attendance to count.
 */
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";
import { SelectInput, TextInput } from "@/components/ui/field";
import {
  fetchAdminAttendanceCourse,
  fetchAdminAttendanceOverview,
  type AdminAttendanceCourseDetail,
  type AdminAttendanceCourseRow,
  type AdminAttendanceOverview,
} from "@/lib/admin-review";
import { statusLabel } from "@/lib/admin/audit-labels";

function pctLabel(pct: number | null): string {
  return pct === null ? "No data" : `${(pct * 100).toFixed(1)}%`;
}

function statusBadge(status: string): string {
  switch (status) {
    case "APPROVED":
      return "border-emerald-500/30 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400";
    case "SUSPENDED":
      return "border-rose-500/30 bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-400";
    case "PENDING":
      return "border-amber-500/30 bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-400";
    default:
      return "border-line bg-sunken text-muted";
  }
}

export function AdminAttendancePage() {
  const [overview, setOverview] = useState<AdminAttendanceOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [courseFilter, setCourseFilter] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [page, setPage] = useState(0);
  const [detail, setDetail] = useState<AdminAttendanceCourseDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const PAGE_SIZE = 50;

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchAdminAttendanceOverview({
        sectionCourseId: courseFilter || undefined,
        from: from || undefined,
        to: to || undefined,
        limit: PAGE_SIZE,
        offset: page * PAGE_SIZE,
      });
      setOverview(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load attendance.");
    } finally {
      setLoading(false);
    }
  }, [courseFilter, from, to, page]);

  useEffect(() => {
    void loadOverview();
  }, [loadOverview]);

  const openCourse = useCallback(
    async (row: AdminAttendanceCourseRow) => {
      setDetail(null);
      setDetailError(null);
      setDetailLoading(true);
      try {
        const res = await fetchAdminAttendanceCourse(row.sectionCourseId, {
          from: from || undefined,
          to: to || undefined,
        });
        setDetail(res);
      } catch (err) {
        setDetailError(err instanceof Error ? err.message : "Failed to load course attendance.");
      } finally {
        setDetailLoading(false);
      }
    },
    [from, to],
  );

  const applyFilters = () => {
    setPage(0);
    setDetail(null);
    void loadOverview();
  };

  const totals = overview?.totals;
  const courses = overview?.courses ?? [];

  return (
    <div className="space-y-6">
      <PageHeader
        kicker="Admin · Attendance oversight"
        title="Attendance"
        lede="Read-only oversight of faculty-marked attendance. Rates count held sessions only; cancelled classes have no attendance to count. Nothing on this page can change an attendance record."
      />

      {totals ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          {[
            { label: "Courses", value: String(totals.courses) },
            { label: "Sessions held", value: String(totals.sessionsHeld) },
            { label: "Sessions cancelled", value: String(totals.sessionsCancelled) },
            { label: "Present", value: String(totals.presentCount) },
            { label: "Absent", value: String(totals.absentCount) },
            { label: "Overall rate", value: pctLabel(totals.attendancePct) },
          ].map((s) => (
            <div key={s.label} className="rounded-lg border border-line bg-surface px-4 py-3">
              <p className="type-xs text-muted">{s.label}</p>
              <p className="mt-1 type-xl font-semibold tabular-nums text-fg">{s.value}</p>
            </div>
          ))}
        </div>
      ) : null}

      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 type-xs text-muted">
          Course
          <SelectInput
            value={courseFilter}
            onChange={(e) => setCourseFilter(e.target.value)}
            aria-label="Filter by course"
          >
            <option value="">All courses</option>
            {courses.map((c) => (
              <option key={c.sectionCourseId} value={c.sectionCourseId}>
                {c.courseCode} · {c.batchLabel} {c.sectionLabel}
              </option>
            ))}
          </SelectInput>
        </label>
        <label className="flex flex-col gap-1 type-xs text-muted">
          From
          <TextInput type="date" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="From date" />
        </label>
        <label className="flex flex-col gap-1 type-xs text-muted">
          To
          <TextInput type="date" value={to} onChange={(e) => setTo(e.target.value)} aria-label="To date" />
        </label>
        <Button type="button" onClick={applyFilters}>
          Apply filters
        </Button>
        <Button
          type="button"
          variant="secondary"
          onClick={() => {
            setCourseFilter("");
            setFrom("");
            setTo("");
            setPage(0);
            setDetail(null);
          }}
        >
          Reset
        </Button>
      </div>

      {loading ? (
        <p className="type-sm text-muted">Loading attendance…</p>
      ) : error ? (
        <p className="type-sm text-rose-700 dark:text-rose-400">{error}</p>
      ) : courses.length === 0 ? (
        <EmptyState
          title="No attendance yet"
          body="No section course has any attendance sessions in the selected range. Faculty mark attendance in their own module; courses appear here once their first class is held or cancelled."
        />
      ) : (
        <>
          <div className="overflow-x-auto rounded-lg border border-line bg-surface">
            <table className="w-full text-left type-sm">
              <thead>
                <tr className="border-b border-line text-muted">
                  <th className="px-4 py-3 font-medium">Course</th>
                  <th className="px-4 py-3 font-medium">Batch · Section</th>
                  <th className="px-4 py-3 font-medium">Faculty</th>
                  <th className="px-4 py-3 font-medium text-right">Held</th>
                  <th className="px-4 py-3 font-medium text-right">Cancelled</th>
                  <th className="px-4 py-3 font-medium text-right">Present</th>
                  <th className="px-4 py-3 font-medium text-right">Absent</th>
                  <th className="px-4 py-3 font-medium text-right">Rate</th>
                  <th className="px-4 py-3 font-medium">Last session</th>
                </tr>
              </thead>
              <tbody>
                {courses.map((c) => (
                  <tr
                    key={c.sectionCourseId}
                    className="cursor-pointer border-b border-line last:border-b-0 hover:bg-sunken"
                    onClick={() => void openCourse(c)}
                  >
                    <td className="px-4 py-3">
                      <span className="font-medium text-fg">{c.courseCode}</span>
                      <span className="block type-xs text-muted">{c.courseTitle}</span>
                      {!c.active ? (
                        <span className="mt-1 inline-flex rounded-full border border-line bg-sunken px-2 py-0.5 text-[11px] text-muted">
                          Inactive course
                        </span>
                      ) : null}
                    </td>
                    <td className="px-4 py-3">
                      {c.batchLabel} · {c.sectionLabel}
                    </td>
                    <td className="px-4 py-3">
                      {c.facultyName ?? "—"}
                      {c.facultyApprovalStatus ? (
                        <span
                          className={`ml-2 inline-flex rounded-full border px-2 py-0.5 text-[11px] font-medium ${statusBadge(c.facultyApprovalStatus)}`}
                        >
                          {statusLabel(c.facultyApprovalStatus)}
                        </span>
                      ) : null}
                      {c.facultyDesignation ? (
                        <span className="block type-xs text-muted">{c.facultyDesignation}</span>
                      ) : null}
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums">{c.sessionsHeld}</td>
                    <td className="px-4 py-3 text-right tabular-nums">{c.sessionsCancelled}</td>
                    <td className="px-4 py-3 text-right tabular-nums">{c.presentCount}</td>
                    <td className="px-4 py-3 text-right tabular-nums">{c.absentCount}</td>
                    <td className="px-4 py-3 text-right font-medium tabular-nums">{pctLabel(c.attendancePct)}</td>
                    <td className="px-4 py-3">{c.lastSessionDate ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="flex items-center gap-3">
            <Button
              type="button"
              variant="secondary"
              disabled={page === 0}
              onClick={() => setPage((p) => Math.max(0, p - 1))}
            >
              Previous
            </Button>
            <span className="type-sm text-muted">
              Page {page + 1}
              {overview ? ` · ${overview.total} course${overview.total === 1 ? "" : "s"}` : ""}
            </span>
            <Button
              type="button"
              variant="secondary"
              disabled={!overview || (page + 1) * PAGE_SIZE >= overview.total}
              onClick={() => setPage((p) => p + 1)}
            >
              Next
            </Button>
          </div>
        </>
      )}

      {detailLoading ? <p className="type-sm text-muted">Loading course detail…</p> : null}
      {detailError ? (
        <p className="type-sm text-rose-700 dark:text-rose-400">{detailError}</p>
      ) : null}
      {detail ? (
        <section className="space-y-4 rounded-lg border border-line bg-surface p-4 sm:p-6" aria-label="Course attendance detail">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 className="type-lg font-semibold text-fg">
                {detail.course.courseCode} — {detail.course.courseTitle}
              </h2>
              <p className="mt-1 type-sm text-muted">
                {detail.course.batchLabel} · {detail.course.sectionLabel}
                {detail.course.facultyName ? ` · ${detail.course.facultyName}` : ""}
                {" · "}
                {detail.course.sessionsHeld} held, {detail.course.sessionsCancelled} cancelled,{" "}
                {pctLabel(detail.course.attendancePct)} overall
              </p>
            </div>
            <Button type="button" variant="secondary" onClick={() => setDetail(null)}>
              Close detail
            </Button>
          </div>

          <h3 className="type-sm font-semibold text-fg">Sessions</h3>
          {detail.sessions.length === 0 ? (
            <EmptyState title="No sessions" body="This course has no attendance sessions in the selected range." />
          ) : (
            <div className="overflow-x-auto rounded-lg border border-line">
              <table className="w-full text-left type-sm">
                <thead>
                  <tr className="border-b border-line text-muted">
                    <th className="px-4 py-2 font-medium">Date</th>
                    <th className="px-4 py-2 font-medium">Status</th>
                    <th className="px-4 py-2 font-medium">Reason</th>
                    <th className="px-4 py-2 font-medium text-right">Present</th>
                    <th className="px-4 py-2 font-medium text-right">Absent</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.sessions.map((s) => (
                    <tr key={s.sessionId} className="border-b border-line last:border-b-0">
                      <td className="px-4 py-2 tabular-nums">{s.sessionDate}</td>
                      <td className="px-4 py-2">{s.status === "HELD" ? "Held" : "Cancelled"}</td>
                      <td className="px-4 py-2 text-muted">{s.cancelReason ?? "—"}</td>
                      <td className="px-4 py-2 text-right tabular-nums">{s.presentCount}</td>
                      <td className="px-4 py-2 text-right tabular-nums">{s.absentCount}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <h3 className="type-sm font-semibold text-fg">Per-student summary (held sessions)</h3>
          {detail.students.length === 0 ? (
            <EmptyState title="No attendance records" body="No student has a present/absent record for this course in the selected range." />
          ) : (
            <div className="overflow-x-auto rounded-lg border border-line">
              <table className="w-full text-left type-sm">
                <thead>
                  <tr className="border-b border-line text-muted">
                    <th className="px-4 py-2 font-medium">Student</th>
                    <th className="px-4 py-2 font-medium">Student ID</th>
                    <th className="px-4 py-2 font-medium text-right">Present</th>
                    <th className="px-4 py-2 font-medium text-right">Absent</th>
                    <th className="px-4 py-2 font-medium text-right">Rate</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.students.map((s) => (
                    <tr key={s.studentRef} className="border-b border-line last:border-b-0">
                      <td className="px-4 py-2">{s.studentName ?? "—"}</td>
                      <td className="px-4 py-2 tabular-nums">{s.studentId ?? "—"}</td>
                      <td className="px-4 py-2 text-right tabular-nums">{s.presentCount}</td>
                      <td className="px-4 py-2 text-right tabular-nums">{s.absentCount}</td>
                      <td className="px-4 py-2 text-right font-medium tabular-nums">{pctLabel(s.attendancePct)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      ) : null}
    </div>
  );
}
