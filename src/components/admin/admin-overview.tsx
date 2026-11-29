import { ArrowRight } from "lucide-react";
import { type AdminTab } from "./admin-header";
import { Button } from "@/components/ui/button";

// Admin overview, rewritten 2026-11-28: the old copy claimed
// "Real-time registrar operations" and linked to nine demo-only CRUD
// tabs whose edits never reached a real record. Those tabs are gone.
// The counts below are SAMPLE counts — they count the bundled demo set
// in this browser, not registrar records — and the only real admin work
// in this console is the Applications (review) queue.
interface AdminOverviewProps {
  onNavigateTab: (tab: AdminTab) => void;
  coursesCount: number;
  noticesCount: number;
  studentsCount: number;
  sessionsCount: number;
  eventsCount: number;
  complaintsCount: number;
}

export function AdminOverview({
  onNavigateTab,
  coursesCount,
  noticesCount,
  studentsCount,
  sessionsCount,
  eventsCount,
  complaintsCount,
}: AdminOverviewProps) {
  return (
    <div className="space-y-10">
      {/* Editorial Title */}
      <div>
        <p className="type-label">System Overview</p>
        <h2 className="mt-1 type-2xl font-semibold tracking-tight text-fg">
          Administrative Control Dashboard
        </h2>
        <p className="mt-1 type-sm text-muted">
          Sample data in this browser only. The counts below come from the bundled demo set,
          not from registrar records — nothing on this page is a live university figure. The
          only real admin work in this console is reviewing applications.
        </p>
      </div>

      {/* Sample-data metrics — labelled as sample, not registrar figures */}
      <dl className="grid grid-cols-2 gap-px border border-line bg-line sm:grid-cols-3 lg:grid-cols-6">
        <div className="bg-bg p-4 sm:p-5">
          <dt className="type-label">Courses</dt>
          <dd className="mt-2 type-2xl font-semibold tabular-nums text-fg">{coursesCount}</dd>
          <p className="mt-1 type-xs text-muted">Sample courses in this browser</p>
        </div>
        <div className="bg-bg p-4 sm:p-5">
          <dt className="type-label">Notices</dt>
          <dd className="mt-2 type-2xl font-semibold tabular-nums text-fg">{noticesCount}</dd>
          <p className="mt-1 type-xs text-muted">Sample notices in this browser</p>
        </div>
        <div className="bg-bg p-4 sm:p-5">
          <dt className="type-label">Students</dt>
          <dd className="mt-2 type-2xl font-semibold tabular-nums text-fg">{studentsCount}</dd>
          <p className="mt-1 type-xs text-muted">Sample students in this browser</p>
        </div>
        <div className="bg-bg p-4 sm:p-5">
          <dt className="type-label">Sessions</dt>
          <dd className="mt-2 type-2xl font-semibold tabular-nums text-fg">{sessionsCount}</dd>
          <p className="mt-1 type-xs text-muted">Sample timetable sessions</p>
        </div>
        <div className="bg-bg p-4 sm:p-5">
          <dt className="type-label">Events</dt>
          <dd className="mt-2 type-2xl font-semibold tabular-nums text-fg">{eventsCount}</dd>
          <p className="mt-1 type-xs text-muted">Sample events in this browser</p>
        </div>
        <div className="bg-bg p-4 sm:p-5">
          <dt className="type-label">Complaints</dt>
          <dd className="mt-2 type-2xl font-semibold tabular-nums text-fg">{complaintsCount}</dd>
          <p className="mt-1 type-xs text-muted">Sample inquiries in this browser</p>
        </div>
      </dl>

      {/* No "Portal Active Student" card here: the admin portal must not
          display student identities or link into a student's personal
          portal/dashboard (it previously linked to /profile), and admins
          must not impersonate students. The only real admin work in this
          console is the Applications (review) queue below. */}

      {/* The real admin work: the Applications (review) queue */}
      <div className="border border-line bg-surface p-6 r-lg">
        <p className="type-label">Applications</p>
        <h3 className="mt-1 type-lg font-medium text-fg">Review applications</h3>
        <p className="mt-1 type-sm text-muted">
          Registration applications awaiting a decision live in the review queue — approve
          or reject them there, and the decision email is sent from the outbox.
        </p>
        <div className="mt-4">
          <Button
            type="button"
            variant="secondary"
            className="h-9 px-3.5 text-xs font-medium"
            onClick={() => onNavigateTab("review")}
          >
            <span>Open Applications</span>
            <ArrowRight size={14} className="text-muted" />
          </Button>
        </div>
      </div>
    </div>
  );
}
