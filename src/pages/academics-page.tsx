// Academic overview — real server data (no demo data, no CGPA).
//
// Reads the student's own dashboard payload: enrolment standing,
// enrolled courses, published results grouped by semester, and
// attendance per course. CGPA is deliberately never rendered here
// (Q-001 unresolved): the payload may carry an overall CGPA, but
// this page ignores it.
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";
import { AcademicCompletionPrompt } from "@/components/student/academic-completion-prompt";
import { fetchMyDashboard, type MyDashboard } from "@/lib/student/client";

export function AcademicsPage() {
  const [data, setData] = useState<MyDashboard | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetchMyDashboard()
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const message =
          err instanceof Error ? err.message : "Failed to load your academic record.";
        setError(message);
        toast.error(message);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  const profile = data?.profile;
  const courses = data?.courses;
  const results = data?.results;
  const attendance = data?.attendance;

  const totalConducted =
    attendance?.courses.reduce((sum, c) => sum + c.totalConducted, 0) ?? 0;
  const totalAttended =
    attendance?.courses.reduce((sum, c) => sum + c.attended, 0) ?? 0;
  const overallAttendance =
    totalConducted > 0
      ? Math.round((totalAttended / totalConducted) * 1000) / 10
      : null;

  return (
    <div className="flex flex-col gap-10">
      <PageHeader
        kicker="Academics"
        title="Academic overview"
        lede="Your enrolment standing, enrolled courses, published results, and attendance — from your own academic record."
      />

      <AcademicCompletionPrompt />

      {loading ? (
        <p className="type-sm text-muted">Loading your academic record…</p>
      ) : error || !data ? (
        <div className="space-y-4">
          <EmptyState
            title="Your academic record could not be loaded."
            body={error ?? "Try again shortly."}
          />
          <button
            type="button"
            onClick={() => setReloadKey((k) => k + 1)}
            className="inline-flex h-9 items-center rounded-full border border-line bg-surface px-4 type-xs font-medium text-fg transition-ui hover:bg-sunken"
          >
            Try again
          </button>
        </div>
      ) : (
        <>
          {/* Enrolment standing */}
          <section aria-label="Enrolment standing">
            <h2 className="type-lg text-fg">Enrolment standing</h2>
            <dl className="mt-4 grid grid-cols-2 gap-4 rounded-xl border border-line bg-surface p-5 type-sm sm:grid-cols-3">
              <div>
                <dt className="type-label">Student</dt>
                <dd className="mt-1 font-medium text-fg">{profile?.name ?? "—"}</dd>
              </div>
              <div>
                <dt className="type-label">Student ID</dt>
                <dd className="mt-1 tabular-nums text-fg">{profile?.studentId ?? "—"}</dd>
              </div>
              <div>
                <dt className="type-label">Status</dt>
                <dd className="mt-1 text-fg">{profile?.status ?? "—"}</dd>
              </div>
              <div>
                <dt className="type-label">Enrolled</dt>
                <dd className="mt-1 text-fg">{profile?.enrolled ? "Yes" : "Not enrolled"}</dd>
              </div>
              <div>
                <dt className="type-label">Department</dt>
                <dd className="mt-1 text-fg">{profile?.department ?? "—"}</dd>
              </div>
              <div>
                <dt className="type-label">Batch / Section</dt>
                <dd className="mt-1 text-fg">
                  {profile?.batch ?? "—"}
                  {profile?.section ? ` · Section ${profile.section}` : ""}
                </dd>
              </div>
              <div>
                <dt className="type-label">Session</dt>
                <dd className="mt-1 text-fg">{profile?.sessionName ?? "—"}</dd>
              </div>
            </dl>
            {!profile?.enrolled ? (
              <div className="mt-4">
                <EmptyState
                  title="You are not enrolled yet."
                  body="Once the registrar enrols you in a batch and section, your courses, results, and attendance will appear here."
                />
              </div>
            ) : null}
          </section>

          {/* Enrolled courses */}
          <section aria-label="Enrolled courses">
            <h2 className="type-lg text-fg">Enrolled courses</h2>
            {!courses || courses.courses.length === 0 ? (
              <div className="mt-4">
                <EmptyState
                  title="No courses enrolled yet."
                  body="You have no enrolled courses for the current session. Courses will appear here once the registrar enrols you."
                />
              </div>
            ) : (
              <div className="mt-4">
                <p className="mb-3 type-sm text-muted">
                  {courses.courses.length} course{courses.courses.length === 1 ? "" : "s"} ·{" "}
                  {courses.totalCredits} credits enrolled
                </p>
                <div className="overflow-x-auto rounded-xl border border-line bg-surface shadow-xs">
                  <table className="w-full min-w-[640px] border-collapse text-left type-sm">
                    <thead>
                      <tr className="border-b border-line text-xs font-semibold uppercase tracking-wider text-muted">
                        <th className="px-3 py-3">Code</th>
                        <th className="px-3 py-3">Course</th>
                        <th className="px-3 py-3">Credits</th>
                        <th className="px-3 py-3">Faculty</th>
                        <th className="px-3 py-3">Room</th>
                        <th className="px-3 py-3">Semester</th>
                      </tr>
                    </thead>
                    <tbody>
                      {courses.courses.map((course) => (
                        <tr key={course.code} className="border-b border-line last:border-b-0">
                          <td className="px-3 py-3 font-medium text-fg">{course.code}</td>
                          <td className="px-3 py-3 text-fg">{course.title}</td>
                          <td className="px-3 py-3 tabular-nums text-fg">
                            {course.credit ?? "—"}
                          </td>
                          <td className="px-3 py-3 text-muted">{course.facultyName ?? "—"}</td>
                          <td className="px-3 py-3 text-muted">{course.room ?? "—"}</td>
                          <td className="px-3 py-3 text-muted">
                            {course.semesterName ?? course.sessionName ?? "—"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>

          {/* Published results by semester */}
          <section aria-label="Published results">
            <h2 className="type-lg text-fg">Published results</h2>
            {!results || results.semesters.length === 0 ? (
              <div className="mt-4">
                <EmptyState
                  title="No published results yet."
                  body="Your semester results will appear here once the registrar publishes them for your account."
                />
              </div>
            ) : (
              <div className="mt-4 space-y-8">
                {results.semesters.map((semester) => (
                  <div key={semester.semesterId ?? semester.semesterName ?? "unknown"}>
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <h3 className="type-base font-medium text-fg">
                        {semester.semesterName ?? "Semester"}
                        {semester.sessionName ? ` · ${semester.sessionName}` : ""}
                      </h3>
                      <p className="type-sm text-muted">
                        {semester.records.length} record
                        {semester.records.length === 1 ? "" : "s"} ·{" "}
                        {semester.creditsAttempted} credits attempted ·{" "}
                        {semester.creditsCompleted} credits completed
                        {semester.finalized ? " · Finalised" : " · Not finalised"}
                      </p>
                    </div>
                    <div className="mt-3 overflow-x-auto rounded-xl border border-line bg-surface shadow-xs">
                      <table className="w-full min-w-[640px] border-collapse text-left type-sm">
                        <thead>
                          <tr className="border-b border-line text-xs font-semibold uppercase tracking-wider text-muted">
                            <th className="px-3 py-3">Code</th>
                            <th className="px-3 py-3">Course</th>
                            <th className="px-3 py-3">Grade</th>
                            <th className="px-3 py-3">Status</th>
                            <th className="px-3 py-3">Attempt</th>
                          </tr>
                        </thead>
                        <tbody>
                          {semester.records.map((record, index) => (
                            <tr
                              key={`${record.courseCode ?? "course"}-${record.attemptNo}-${index}`}
                              className="border-b border-line last:border-b-0"
                            >
                              <td className="px-3 py-3 font-medium text-fg">
                                {record.courseCode ?? "—"}
                              </td>
                              <td className="px-3 py-3 text-fg">{record.courseTitle ?? "—"}</td>
                              <td className="px-3 py-3 text-fg">{record.letterGrade ?? "—"}</td>
                              <td className="px-3 py-3 text-muted">{record.status}</td>
                              <td className="px-3 py-3 tabular-nums text-muted">
                                {record.attemptNo}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                ))}
                <p className="type-sm text-muted">
                  Total credits completed:{" "}
                  <strong className="text-fg tabular-nums">
                    {results.totalCreditsCompleted}
                  </strong>
                </p>
              </div>
            )}
          </section>

          {/* Attendance per course */}
          <section aria-label="Attendance">
            <h2 className="type-lg text-fg">Attendance</h2>
            {!attendance || attendance.courses.length === 0 ? (
              <div className="mt-4">
                <EmptyState
                  title="No attendance records yet."
                  body="Attendance will appear here once your faculty members record classes for your enrolled courses."
                />
              </div>
            ) : (
              <div className="mt-4">
                <p className="mb-3 type-sm text-muted">
                  Overall attendance:{" "}
                  <strong className="text-fg tabular-nums">
                    {overallAttendance === null
                      ? "No classes held yet"
                      : `${overallAttendance}%`}
                  </strong>{" "}
                  ({totalAttended} of {totalConducted} classes attended)
                </p>
                <div className="overflow-x-auto rounded-xl border border-line bg-surface shadow-xs">
                  <table className="w-full min-w-[640px] border-collapse text-left type-sm">
                    <thead>
                      <tr className="border-b border-line text-xs font-semibold uppercase tracking-wider text-muted">
                        <th className="px-3 py-3">Code</th>
                        <th className="px-3 py-3">Course</th>
                        <th className="px-3 py-3">Held</th>
                        <th className="px-3 py-3">Attended</th>
                        <th className="px-3 py-3">Missed</th>
                        <th className="px-3 py-3">Attendance</th>
                      </tr>
                    </thead>
                    <tbody>
                      {attendance.courses.map((course) => (
                        <tr
                          key={course.sectionCourseId}
                          className="border-b border-line last:border-b-0"
                        >
                          <td className="px-3 py-3 font-medium text-fg">{course.courseCode}</td>
                          <td className="px-3 py-3 text-fg">{course.courseTitle}</td>
                          <td className="px-3 py-3 tabular-nums text-fg">
                            {course.totalConducted}
                          </td>
                          <td className="px-3 py-3 tabular-nums text-fg">{course.attended}</td>
                          <td className="px-3 py-3 tabular-nums text-fg">{course.missed}</td>
                          <td className="px-3 py-3 tabular-nums text-fg">
                            {course.percentage === null
                              ? "No classes held yet"
                              : `${course.percentage}%`}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
