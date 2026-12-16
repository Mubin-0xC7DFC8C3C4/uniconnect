// Results & transcript — real published data (Phase 2 Stage B).
//
// The page reads only the authenticated student's own published
// results (no student parameter exists to manipulate) and renders the
// seven-column result table in the official sheet's field order:
// serial number, Student ID, Course Code, Course Title, Letter Grade,
// Grade Point, Status. The downloadable transcript is generated from
// these same published records — never from sample data.
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { fetchMyResults, type MyResults } from "@/lib/results/results-client";
import { AcademicCompletionPrompt } from "@/components/student/academic-completion-prompt";
import { buildTranscriptCsv, TRANSCRIPT_DISCLAIMER } from "@/lib/results/transcript-csv";
import { downloadMyResultPdf } from "@/lib/downloads/downloads-client";
import { GpaBySemesterChart, GradeDistributionChart } from "@/components/charts/charts";
import { gpaPoints, gradeDistribution } from "@/components/charts/chart-data";

export { TRANSCRIPT_DISCLAIMER };

export function ResultsPage() {
  const [data, setData] = useState<MyResults | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [downloadingPdf, setDownloadingPdf] = useState(false);

  useEffect(() => {
    fetchMyResults()
      .then(setData)
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : "Failed to load your results.";
        setError(message);
        toast.error(message);
      })
      .finally(() => setLoading(false));
  }, []);

  function downloadTranscript() {
    if (!data) return;
    // P-9 (NEW-1): the CSV is built by the shared, formula-neutralized
    // builder — every untrusted text field is neutralized + quoted,
    // so the file can never be interpreted as formulas on open.
    const blob = new Blob([buildTranscriptCsv(data)], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `transcript-${data.studentId ?? "student"}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="flex flex-col gap-10">
      <PageHeader
        kicker="Academic Records"
        title="Results &amp; Transcript"
        lede="Official semester grade reports from results published by the Registrar — only your own published records are shown."
        actions={
          data && data.semesters.length > 0 ? (
            <>
              <Button
                variant="secondary"
                className="h-9 px-3.5 text-xs font-medium"
                disabled={downloadingPdf}
                onClick={() => {
                  setDownloadingPdf(true);
                  downloadMyResultPdf()
                    .catch((err: unknown) =>
                      toast.error(err instanceof Error ? err.message : "Download failed."),
                    )
                    .finally(() => setDownloadingPdf(false));
                }}
              >
                {downloadingPdf ? "Downloading…" : "Download result (PDF)"}
              </Button>
              <Button variant="secondary" className="h-9 px-3.5 text-xs font-medium" onClick={downloadTranscript}>
                Download transcript (CSV)
              </Button>
            </>
          ) : undefined
        }
      />

      {/* Phase 2F (D-9): non-blocking prompt for students approved
          before Batch/Section collection existed — they have no
          enrolment yet. */}
      <AcademicCompletionPrompt />

      {loading ? (
        <p className="type-sm text-muted">Loading your results…</p>
      ) : error || !data ? (
        <EmptyState title="Your results could not be loaded." body={error ?? "Try again shortly."} />
      ) : data.semesters.length === 0 ? (
        <EmptyState
          title="No results connected yet."
          body="Your semester grades and transcript will appear here once the registrar publishes results for your account. No transcript download is available until then."
        />
      ) : (
        <div className="space-y-10">
          {/* Student info + overall CGPA */}
          <section className="rounded-xl border border-line bg-surface p-6">
            <dl className="grid grid-cols-2 gap-4 type-sm sm:grid-cols-4">
              <div><dt className="type-label">Student</dt><dd className="mt-1 font-medium text-fg">{data.name ?? "—"}</dd></div>
              <div><dt className="type-label">Student ID</dt><dd className="mt-1 tabular-nums text-fg">{data.studentId ?? "—"}</dd></div>
              <div><dt className="type-label">Department / Batch / Section</dt><dd className="mt-1 text-fg">{data.department ?? "—"} · {data.batch ?? "—"}{data.section ? ` · Section ${data.section}` : ""}</dd></div>
              <div>
                <dt className="type-label">Overall CGPA</dt>
                <dd className="mt-1 type-xl font-semibold tabular-nums text-fg">
                  {data.overallCgpa === null ? "—" : data.overallCgpa.toFixed(2)}
                </dd>
                {data.cgpaNote ? <p className="mt-1 type-xs text-muted">{data.cgpaNote}</p> : null}
                {data.cgpaBlockedReason ? <p className="mt-1 type-xs text-muted">{data.cgpaBlockedReason}</p> : null}
              </div>
            </dl>
            <p className="mt-4 type-sm text-muted">
              Total credits completed: <strong className="text-fg tabular-nums">{data.totalCreditsCompleted}</strong>
            </p>
          </section>

          {/* Graphical summary of the same published records (D11) */}
          <div className="grid gap-6 lg:grid-cols-2">
            <GpaBySemesterChart points={gpaPoints(data.semesters)} />
            <GradeDistributionChart
              counts={gradeDistribution(
                data.semesters.flatMap((sem) => sem.records.map((r) => r.letterGrade)),
              )}
            />
          </div>

          {/* Per-semester tables */}
          {data.semesters.map((sem) => (
            <section key={sem.semesterId ?? sem.semesterName ?? "unknown"} className="space-y-3">
              <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-line pb-3">
                <h2 className="type-lg font-medium text-fg">
                  {sem.semesterName ?? "Semester"}
                  {sem.sessionName ? <span className="text-muted"> · {sem.sessionName}</span> : null}
                </h2>
                <p className="type-sm text-muted">
                  GPA: <strong className="text-fg tabular-nums">{sem.gpa === null ? "—" : sem.gpa.toFixed(2)}</strong>
                  {" · "}Credits completed: <strong className="text-fg tabular-nums">{sem.creditsCompleted}</strong>
                  {sem.finalized ? " · Finalised" : " · Not finalised"}
                </p>
              </div>
              <div className="overflow-x-auto rounded-xl border border-line bg-surface shadow-xs">
                <table className="w-full text-left type-sm border-collapse">
                  <thead>
                    <tr className="border-b border-line bg-sunken/60 text-xs font-semibold text-muted uppercase tracking-wider">
                      <th className="px-4 py-3.5 w-12">Sl No</th>
                      <th className="px-4 py-3.5 whitespace-nowrap">Student ID</th>
                      <th className="px-4 py-3.5 whitespace-nowrap">Course Code</th>
                      <th className="px-4 py-3.5">Course Title</th>
                      <th className="px-4 py-3.5">Credit</th>
                      <th className="px-4 py-3.5">Letter Grade</th>
                      <th className="px-4 py-3.5">Grade Point</th>
                      <th className="px-4 py-3.5">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {sem.records.map((r, i) => (
                      <tr key={`${r.courseCode}-${r.attemptNo}`} className="transition-ui hover:bg-sunken/40">
                        <td className="px-4 py-3.5 tabular-nums text-muted">{i + 1}</td>
                        <td className="px-4 py-3.5 whitespace-nowrap tabular-nums">{r.studentId}</td>
                        <td className="px-4 py-3.5 whitespace-nowrap font-medium text-fg">{r.courseCode ?? "—"}</td>
                        <td className="px-4 py-3.5">{r.courseTitle ?? "—"}</td>
                        <td className="px-4 py-3.5 tabular-nums">{r.credit === null ? "—" : r.credit.toFixed(2)}</td>
                        <td className="px-4 py-3.5 font-medium text-fg">{r.letterGrade ?? "—"}</td>
                        <td className="px-4 py-3.5 tabular-nums">{r.gradePoint === null ? "—" : r.gradePoint.toFixed(2)}</td>
                        <td className="px-4 py-3.5 capitalize">
                          {r.status}
                          {r.attemptNo > 1 ? ` (attempt ${r.attemptNo})` : ""}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          ))}

          <p className="type-xs text-muted">{TRANSCRIPT_DISCLAIMER}</p>
        </div>
      )}
    </div>
  );
}

export default ResultsPage;
