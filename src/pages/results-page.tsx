// Results & transcript — honest empty state (2026-11-28).
//
// The hardcoded semester GPA trend, transcript semesters, sample CGPA,
// and the "official-record" JSON download that used to live here were
// fabricated demo data, not a real transcript. They were removed; the
// page keeps its header chrome and shows an empty state until registrar
// results are connected. There is deliberately no transcript download:
// a file labelled "official-record" must never be generated from
// sample data.
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";

export function ResultsPage() {
  return (
    <div className="flex flex-col gap-10">
      <PageHeader
        kicker="Academic Records"
        title="Results &amp; Transcript"
        lede="Official semester grade reports, cumulative GPA analytics, and course evaluation history — once your results are connected."
      />

      <EmptyState
        title="No results connected yet."
        body="Your semester grades and transcript will appear here once the registrar publishes results for your account. No transcript download is available until then."
      />
    </div>
  );
}

export default ResultsPage;
