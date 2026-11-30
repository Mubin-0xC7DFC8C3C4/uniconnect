import { Search, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/empty-state";
import { formatDateLabel } from "@/lib/format";
import {
  fetchAdminActivity,
  fetchAdminOverview,
  type ActivityEntry,
  type OverviewResult,
} from "@/lib/admin/control-center";

/**
 * System monitoring (Phase 2 Stage B): a searchable, timestamped
 * activity log drawn from the real `audit_logs` table (student/faculty
 * activity, registration/activation/login events, routine/result
 * uploads, academic changes, approval history) plus live background
 * job status and notification failures from the overview endpoint.
 * External integration failures surface here as failed outbox rows
 * and failed activation emails — never as invented log lines.
 */
export function AdminActivity() {
  const [query, setQuery] = useState("");
  const [action, setAction] = useState("");
  const [page, setPage] = useState(1);
  const [items, setItems] = useState<ActivityEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [pageSize, setPageSize] = useState(30);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [overview, setOverview] = useState<OverviewResult | null>(null);

  const load = useCallback(async (p: number, q: string, a: string) => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchAdminActivity({ page: p, q, action: a });
      setItems(res.items);
      setTotal(res.total);
      setPageSize(res.pageSize);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load the activity log.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => void load(page, query, action), 300);
    return () => clearTimeout(timer);
  }, [page, query, action, load]);

  useEffect(() => {
    fetchAdminOverview()
      .then(setOverview)
      .catch((err: unknown) => toast.error(err instanceof Error ? err.message : "Failed to load job status."));
  }, []);

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  return (
    <div className="space-y-6">
      <div>
        <h2 className="type-xl font-semibold text-fg">System Monitoring</h2>
        <p className="type-sm text-muted">
          Searchable, timestamped activity from the audit log, plus
          background processing and notification-delivery status. Every
          row below is a real recorded event.
        </p>
      </div>

      {overview ? (
        <dl className="grid grid-cols-2 gap-px border border-line bg-line sm:grid-cols-4">
          <div className="bg-bg p-4">
            <dt className="type-label">Outbox queued</dt>
            <dd className="mt-2 type-2xl font-semibold tabular-nums text-fg">{overview.jobStatus.outboxQueued}</dd>
          </div>
          <div className="bg-bg p-4">
            <dt className="type-label">Outbox sending</dt>
            <dd className="mt-2 type-2xl font-semibold tabular-nums text-fg">{overview.jobStatus.outboxSending}</dd>
          </div>
          <div className="bg-bg p-4">
            <dt className="type-label">Outbox failed</dt>
            <dd className={`mt-2 type-2xl font-semibold tabular-nums ${overview.jobStatus.outboxFailed > 0 ? "text-danger" : "text-fg"}`}>{overview.jobStatus.outboxFailed}</dd>
          </div>
          <div className="bg-bg p-4">
            <dt className="type-label">Failed activation emails</dt>
            <dd className={`mt-2 type-2xl font-semibold tabular-nums ${overview.activationEmailFailures > 0 ? "text-danger" : "text-fg"}`}>{overview.activationEmailFailures}</dd>
          </div>
          <div className="bg-bg p-4">
            <dt className="type-label">Routine uploads</dt>
            <dd className="mt-2 type-sm font-medium text-fg">
              {overview.jobStatus.routineUploads.length === 0
                ? "none yet"
                : overview.jobStatus.routineUploads.map((s) => `${s.status}: ${s.count}`).join(" · ")}
            </dd>
          </div>
          <div className="bg-bg p-4">
            <dt className="type-label">Result uploads</dt>
            <dd className="mt-2 type-sm font-medium text-fg">
              {overview.jobStatus.resultUploads.length === 0
                ? "none yet"
                : overview.jobStatus.resultUploads.map((s) => `${s.status}: ${s.count}`).join(" · ")}
            </dd>
          </div>
          <div className="bg-bg p-4 sm:col-span-2">
            <dt className="type-label">Failed notifications</dt>
            <dd className="mt-2 type-sm text-fg">
              {overview.failedNotifications.length === 0
                ? "No failed notifications."
                : overview.failedNotifications.map((n) => `${n.subject} → ${n.recipient}`).join("; ")}
            </dd>
          </div>
        </dl>
      ) : null}

      <div className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4 sm:flex-row sm:items-center">
        <div className="relative flex-1">
          <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-muted" />
          <input
            type="text"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setPage(1); }}
            placeholder="Search actions, targets, or types…"
            className="w-full rounded-lg border border-line bg-bg pl-9.5 pr-4 py-2 type-sm text-fg placeholder:text-muted focus:border-fg focus:outline-none"
          />
          {query ? (
            <button type="button" onClick={() => setQuery("")} className="absolute right-3 top-1/2 -translate-y-1/2 text-muted hover:text-fg" aria-label="Clear search">
              <X size={14} />
            </button>
          ) : null}
        </div>
        <input
          type="text"
          value={action}
          onChange={(e) => { setAction(e.target.value); setPage(1); }}
          placeholder="Exact action, e.g. routine.published"
          className="w-full max-w-xs rounded-lg border border-line bg-bg px-3.5 py-2 type-sm text-fg placeholder:text-muted focus:outline-none"
        />
      </div>

      {error ? (
        <EmptyState title="Activity log could not be loaded." body={error} />
      ) : (
        <div className="overflow-hidden rounded-xl border border-line bg-surface shadow-xs">
          <div className="overflow-x-auto">
            <table className="w-full text-left type-sm border-collapse">
              <thead>
                <tr className="border-b border-line bg-sunken/60 text-xs font-semibold text-muted uppercase tracking-wider">
                  <th className="px-4 py-3.5 whitespace-nowrap">When</th>
                  <th className="px-4 py-3.5">Action</th>
                  <th className="px-4 py-3.5">Target</th>
                  <th className="px-4 py-3.5">Actor</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {loading && items.length === 0 ? (
                  <tr><td colSpan={4} className="px-4 py-12 text-center text-muted">Loading activity…</td></tr>
                ) : items.length === 0 ? (
                  <tr><td colSpan={4} className="px-4 py-12 text-center text-muted">No activity matches this search.</td></tr>
                ) : (
                  items.map((a) => (
                    <tr key={a.id} className="transition-ui hover:bg-sunken/40">
                      <td className="px-4 py-3.5 text-xs text-muted whitespace-nowrap tabular-nums">{a.createdAt ? formatDateLabel(a.createdAt) : "—"}</td>
                      <td className="px-4 py-3.5 font-medium text-fg">{a.action}</td>
                      <td className="px-4 py-3.5 type-xs text-muted">{a.targetType ?? "—"}{a.targetId ? ` · ${a.targetId}` : ""}</td>
                      <td className="px-4 py-3.5 type-xs text-muted truncate max-w-40">{a.actorId ?? "—"}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-4 py-3 text-xs text-muted">
            <span>Showing <strong className="text-fg">{items.length}</strong> of <strong className="text-fg">{total}</strong> events</span>
            <span className="flex items-center gap-2">
              <Button variant="secondary" className="h-8 px-3 text-xs" disabled={page <= 1 || loading} onClick={() => setPage((p) => Math.max(1, p - 1))}>Previous</Button>
              <span className="tabular-nums">Page {page} of {totalPages}</span>
              <Button variant="secondary" className="h-8 px-3 text-xs" disabled={page >= totalPages || loading} onClick={() => setPage((p) => p + 1)}>Next</Button>
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
