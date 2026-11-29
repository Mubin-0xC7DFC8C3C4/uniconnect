// Master class routine — honest empty state (2026-11-28).
//
// The hardcoded full-year routines, the sample .ics export built from
// them, and the faculty directory that used to live here were fabricated
// demo data, not a real timetable. They were removed; the page keeps its
// header chrome and shows an empty state until the registrar publishes
// a routine. There is deliberately no .ics download or print action:
// an export must never be generated from a sample timetable.
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";

export function RoutinePage() {
  return (
    <div className="flex flex-col gap-10">
      <PageHeader
        kicker="Routine"
        title="Master Class Routine"
        lede="Department of Computer Science &amp; Engineering · Metropolitan University. Your weekly academic schedule — once a routine is published."
      />

      <EmptyState
        title="No routine connected yet."
        body="Your class timetable is not connected yet. Once the registrar publishes a routine for your batch and section, it will appear here."
      />
    </div>
  );
}

export default RoutinePage;
