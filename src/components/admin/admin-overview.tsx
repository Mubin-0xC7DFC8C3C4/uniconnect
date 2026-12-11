import { ArrowRight, TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { type AdminTab } from "./admin-header";
import { AdminTotpCard } from "./admin-totp-card";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/empty-state";
import { fetchAdminOverview, retryFailedNotification, type OverviewResult } from "@/lib/admin/control-center";
import { formatDateLabel } from "@/lib/format";

// Admin overview (Phase 2 Stage B): every figure is a REAL count from
// the database — students, faculty, academic records, published
// routines/results, pending approvals, failed notifications and
// background-job status. No sample data anywhere on this page.
export function AdminOverview({ onNavigateTab }: { onNavigateTab: (tab: AdminTab) => void }) {
  const [data, setData] = useState<OverviewResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);

  const load = () => {
    setLoading(true);
    setError(null);
    fetchAdminOverview()
      .then(setData)
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : "Failed to load the overview.";
        setError(message);
        toast.error(message);
      })
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load();
  }, []);

  async function retryNotification(id: string) {
    setRetryingId(id);
    try {
      await retryFailedNotification(id);
      toast.success("Notification queued for another send attempt.");
      load();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Could not retry the notification.");
    } finally {
      setRetryingId(null);
    }
  }

  if (loading) {
    return <p className="type-sm text-muted">Loading overview…</p>;
  }
  if (error || !data) {
    return (
      <EmptyState
        title="Overview could not be loaded."
        body={error ?? "The overview data is unavailable. The database tables may not be provisioned yet — try again, and if the error persists, check the deployment."}
      />
    );
  }
  const c = data.counts;
  const metrics: { label: string; value: number; note: string }[] = [
    { label: "Students", value: c.studentsTotal, note: `${c.studentsActive} active · ${c.studentsPending} pending · ${c.studentsRejected} rejected · ${c.studentsSuspended} suspended` },
    { label: "Faculty", value: c.facultyTotal, note: `${c.facultyActive} approved · ${c.facultyPending} pending approval` },
    { label: "Departments", value: c.departments, note: "Academic departments" },
    { label: "Batches", value: c.batches, note: "Student batches" },
    { label: "Sections", value: c.sections, note: "Batch sections" },
    { label: "Courses", value: c.courses, note: "Courses in the catalogue" },
    { label: "Academic sessions", value: c.academicSessions, note: "Terms on record" },
    { label: "Published routines", value: c.publishedRoutines, note: "Current routine versions" },
    { label: "Published results", value: c.publishedResults, note: "Current result publications" },
    { label: "Pending marks", value: c.pendingMarksSubmissions, note: "Marks sheets awaiting Admin review" },
    { label: "Pending approvals", value: c.pendingApprovals, note: "All workflows awaiting a decision" },
    { label: "Policies missing", value: data.policiesMissing.length, note: data.policiesMissing.length > 0 ? `CGPA blocked: ${data.policiesMissing.join(", ")}` : "Grading policies configured" },
  ];

  return (
    <div className="space-y-10">
      <div>
        <p className="type-label">System Overview</p>
        <h2 className="mt-1 type-2xl font-semibold tracking-tight text-fg">
          Administrative Control Dashboard
        </h2>
        <p className="mt-1 type-sm text-muted">
          Live figures from the university database. Nothing on this page is
          sample data — a zero means the table is empty, not that the figure
          is a placeholder.
        </p>
      </div>

      {data.warnings.length > 0 ? (
        <div className="space-y-2 rounded-xl border border-amber-500/30 bg-amber-50 p-4 dark:bg-amber-950/30">
          <p className="flex items-center gap-2 type-sm font-medium text-amber-800 dark:text-amber-300">
            <TriangleAlert size={16} /> Operational warnings
          </p>
          <ul className="list-disc pl-5 type-sm text-amber-800 dark:text-amber-300">
            {data.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      ) : null}

      <dl className="grid grid-cols-2 gap-px border border-line bg-line sm:grid-cols-3 lg:grid-cols-4">
        {metrics.map((m) => (
          <div key={m.label} className="bg-bg p-4 sm:p-5">
            <dt className="type-label">{m.label}</dt>
            <dd className="mt-2 type-2xl font-semibold tabular-nums text-fg">{m.value}</dd>
            <p className="mt-1 type-xs text-muted">{m.note}</p>
          </div>
        ))}
      </dl>

      <div className="grid gap-6 lg:grid-cols-2">
        {/* Recent activity */}
        <section className="border border-line bg-surface p-6 r-lg">
          <p className="type-label">Recent activity</p>
          <h3 className="mt-1 type-lg font-medium text-fg">Latest admin actions</h3>
          {data.recentActivity.length === 0 ? (
            <p className="mt-3 type-sm text-muted">No admin activity recorded yet.</p>
          ) : (
            <ul className="mt-4 space-y-3">
              {data.recentActivity.map((a) => (
                <li key={a.id} className="flex flex-wrap items-baseline justify-between gap-2 border-b border-line pb-3 last:border-0 last:pb-0">
                  <span className="type-sm font-medium text-fg">{a.action}</span>
                  <span className="type-xs text-muted tabular-nums">{a.createdAt ? formatDateLabel(a.createdAt) : "—"}</span>
                  {a.targetType ? <span className="w-full type-xs text-muted">{a.targetType} · {a.targetId ?? "—"}</span> : null}
                </li>
              ))}
            </ul>
          )}
          <div className="mt-4">
            <Button variant="secondary" className="h-9 px-3.5 text-xs font-medium" onClick={() => onNavigateTab("activity")}>
              Open full activity log <ArrowRight size={14} className="text-muted" />
            </Button>
          </div>
        </section>

        {/* Background jobs + failed notifications */}
        <section className="border border-line bg-surface p-6 r-lg">
          <p className="type-label">Background jobs &amp; notifications</p>
          <h3 className="mt-1 type-lg font-medium text-fg">Processing status</h3>
          <dl className="mt-4 space-y-2 type-sm">
            <div className="flex justify-between gap-2"><dt className="text-muted">Email outbox — queued</dt><dd className="font-medium tabular-nums text-fg">{data.jobStatus.outboxQueued}</dd></div>
            <div className="flex justify-between gap-2"><dt className="text-muted">Email outbox — sending</dt><dd className="font-medium tabular-nums text-fg">{data.jobStatus.outboxSending}</dd></div>
            <div className="flex justify-between gap-2"><dt className="text-muted">Email outbox — failed</dt><dd className={`font-medium tabular-nums ${data.jobStatus.outboxFailed > 0 ? "text-danger" : "text-fg"}`}>{data.jobStatus.outboxFailed}</dd></div>
            <div className="flex justify-between gap-2"><dt className="text-muted">Failed approval emails</dt><dd className={`font-medium tabular-nums ${data.approvalEmailFailures > 0 ? "text-danger" : "text-fg"}`}>{data.approvalEmailFailures}</dd></div>
            <div className="flex justify-between gap-2"><dt className="text-muted">Latest routine upload</dt><dd className="font-medium text-fg">{data.jobStatus.latestRoutineUpload ? `${data.jobStatus.latestRoutineUpload.status}` : "none yet"}</dd></div>
            <div className="flex justify-between gap-2"><dt className="text-muted">Latest result upload</dt><dd className="font-medium text-fg">{data.jobStatus.latestResultUpload ? `${data.jobStatus.latestResultUpload.status}` : "none yet"}</dd></div>
          </dl>
          {data.failedNotifications.length > 0 ? (
            <div className="mt-4 border-t border-line pt-4">
              <p className="type-sm font-medium text-danger">Failed notifications</p>
              <ul className="mt-2 space-y-2">
                {data.failedNotifications.map((n) => (
                  <li key={n.id} className="type-xs text-muted">
                    <span className="font-medium text-fg">{n.subject}</span> → {n.recipient}
                    {n.error ? <span className="block truncate">{n.error}</span> : null}
                    <button
                      type="button"
                      className="mt-1 block font-medium text-fg underline underline-offset-4 disabled:opacity-50"
                      disabled={retryingId === n.id}
                      onClick={() => void retryNotification(n.id)}
                    >
                      {retryingId === n.id ? "Retrying…" : "Retry sending"}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          <div className="mt-4 flex flex-wrap gap-2">
            <Button variant="secondary" className="h-9 px-3.5 text-xs font-medium" onClick={() => onNavigateTab("approvals")}>
              Open Approval Center <ArrowRight size={14} className="text-muted" />
            </Button>
            <Button variant="secondary" className="h-9 px-3.5 text-xs font-medium" onClick={() => onNavigateTab("review")}>
              Open Applications <ArrowRight size={14} className="text-muted" />
            </Button>
          </div>
        </section>
      </div>

      {/* Two-factor authentication (Q-006): the admin enrolls here;
          the code is then required on every new sign-in. */}
      <AdminTotpCard />
    </div>
  );
}
