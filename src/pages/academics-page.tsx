// Academic overview — honest empty state (2026-11-28).
//
// The hardcoded semester GPA trend, course-metrics presets, sample CGPA,
// 75%-eligibility verdict, degree-progress totals, and academic-calendar
// events that used to live here were fabricated demo data, not a real
// academic record. They were removed; the page keeps its header chrome
// and shows an empty state until registrar data is connected.
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";

export function AcademicsPage() {
  return (
    <div className="flex flex-col gap-10">
      <PageHeader
        kicker="Academics"
        title="Academic overview"
        lede="Enrollment standing, GPA analytics, degree progress, and attendance metrics — once your academic record is connected."
      />

      <EmptyState
        title="Your academic record is not connected yet."
        body="CGPA, semester grades, attendance, and degree progress will appear here once the registrar record is connected. Nothing on this page is a real grade or standing until then."
      />
    </div>
  );
}
