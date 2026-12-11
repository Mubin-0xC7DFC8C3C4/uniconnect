import { Filter, Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { formatDateLabel } from "@/lib/format";
import {
  drainEmailOutbox,
  fetchAdminAccess,
  fetchApplication,
  fetchReviewQueue,
  type ApplicationDetail,
  type ReviewQueueResult,
  type ReviewStatus,
} from "@/lib/admin-review";
import { AdminReviewDetail } from "@/components/admin/admin-review-detail";
import {
  applyDecisionToQueue,
  type QueueDecision,
} from "@/lib/admin/review-queue-update";

type StatusFilter = ReviewStatus | "all";

const STATUS_OPTIONS: Array<{ value: StatusFilter; label: string }> = [
  { value: "all", label: "All Statuses" },
  { value: "pending_review", label: "Pending" },
  { value: "manual_review", label: "In Review" },
  { value: "auto_verified", label: "Auto Verified" },
  { value: "verification_failed", label: "Verification Failed" },
  { value: "approved", label: "Approved" },
  { value: "rejected", label: "Rejected" },
];

function getStatusBadge(status: ReviewStatus): string {
  switch (status) {
    case "pending_review":
      return "border-rose-500/30 bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-400";
    case "manual_review":
      return "border-amber-500/30 bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-400";
    case "approved":
    case "auto_verified":
      return "border-emerald-500/30 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400";
    case "rejected":
    case "verification_failed":
      return "border-line bg-sunken text-muted";
    default:
      return "border-line bg-sunken text-muted";
  }
}

export function AdminReview({ onPendingCountChange }: { onPendingCountChange?: (count: number) => void }) {
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<ReviewQueueResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [accessDenied, setAccessDenied] = useState(false);
  const [accessChecked, setAccessChecked] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<ApplicationDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [draining, setDraining] = useState(false);

  const loadQueue = useCallback(
    async (nextPage: number, nextStatus: StatusFilter, nextQuery: string) => {
      setLoading(true);
      setError(null);
      try {
        const data = await fetchReviewQueue({ status: nextStatus, page: nextPage, q: nextQuery });
        setResult(data);
        onPendingCountChange?.(data.counts.pending);
      } catch (err) {
        const message = err instanceof Error ? err.message : "Failed to load the review queue.";
        // The server refuses non-admins with 403 and signed-out users with 401.
        if (/forbidden/i.test(message)) {
          setAccessDenied(true);
        } else {
          setError(message);
        }
      } finally {
        setLoading(false);
      }
    },
    [onPendingCountChange],
  );

  // Defence in depth only: the route-level guard in `routes/admin/index.tsx`
  // (`beforeLoad` + `classifyGate`) already refuses non-admins before this
  // component renders. This check hides the queue if the route guard is
  // ever bypassed or the admin role is revoked mid-session. The server
  // functions refuse non-admins regardless, so no application data leaks.
  useEffect(() => {
    fetchAdminAccess()
      .then(() => {
        setAccessDenied(false);
      })
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : "";
        if (/forbidden|unauthorized/i.test(message)) {
          setAccessDenied(true);
        } else {
          setError(message || "Failed to verify admin access.");
        }
      })
      .finally(() => {
        setAccessChecked(true);
        setLoading(false);
      });
  }, []);

  useEffect(() => {
    if (!accessChecked || accessDenied) return;
    const timer = setTimeout(() => {
      void loadQueue(page, statusFilter, query);
    }, 300);
    return () => clearTimeout(timer);
  }, [query, statusFilter, page, accessChecked, accessDenied, loadQueue]);

  const counts = result?.counts ?? null;

  const totalPages = useMemo(() => {
    if (!result) return 1;
    return Math.max(1, Math.ceil(result.total / result.pageSize));
  }, [result]);

  function openDetail(id: string) {
    setSelectedId(id);
    setDetail(null);
    setDetailLoading(true);
    fetchApplication(id)
      .then((app) => setDetail(app))
      .catch((err: unknown) => {
        toast.error(err instanceof Error ? err.message : "Failed to load application.");
        setSelectedId(null);
      })
      .finally(() => setDetailLoading(false));
  }

  /**
   * After a decision the list used to stay stale ("Pending Review")
   * until the async refetch returned (2026-12-11). Patch the decided
   * item + counts in local state immediately from the server-returned
   * status, then refetch to confirm the server state (the refetch also
   * re-applies the status filter, which the patch deliberately does
   * not — the row briefly shows its new status in place).
   */
  function handleDecided(decision?: QueueDecision) {
    if (decision && result) {
      const next = applyDecisionToQueue(result, decision.id, decision.from, decision.to);
      if (next !== result) {
        setResult(next);
        onPendingCountChange?.(next.counts.pending);
      }
    }
    void loadQueue(page, statusFilter, query);
  }

  async function handleDrainOutbox() {
    setDraining(true);
    try {
      const result = await drainEmailOutbox();
      // Part 4: plain language — no "outbox" plumbing jargon, and the
      // log-only dev adapter is never mentioned to the admin.
      toast.success(
        result.failed > 0
          ? `${result.sent} email(s) sent, ${result.failed} could not be sent.`
          : `${result.sent} email(s) sent.`,
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to send the queued emails.");
    } finally {
      setDraining(false);
    }
  }

  if (accessDenied) {
    return (
      <div className="space-y-6">
        <div>
          <h2 className="type-xl font-semibold text-fg">Application Review</h2>
          <p className="type-sm text-muted">
            Review student registration applications and their ID verification.
          </p>
        </div>
        <div className="rounded-xl border border-line bg-surface p-6 text-center">
          <p className="type-sm font-medium text-fg">Admin access required</p>
          <p className="mt-1 type-sm text-muted">
            Your account does not have an admin role. Ask a platform admin to
            grant you access before you can review applications.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Top Header */}
      <div>
        <h2 className="type-xl font-semibold text-fg">Application Review</h2>
        <p className="type-sm text-muted">
          Review student registration applications, inspect both ID card images,
          and approve or reject with a recorded reason.
        </p>
      </div>

      {/* Metrics Row */}
      <dl className="grid grid-cols-2 gap-px border border-line bg-line sm:grid-cols-4 r-lg overflow-hidden">
        <div className="bg-bg p-4">
          <dt className="type-label">Pending</dt>
          <dd className="mt-1.5 type-2xl font-semibold tabular-nums text-rose-600 dark:text-rose-400">
            {counts?.pending ?? "—"}
          </dd>
          <p className="mt-0.5 type-xs text-muted">Awaiting administrative review</p>
        </div>
        <div className="bg-bg p-4">
          <dt className="type-label">In Review</dt>
          <dd className="mt-1.5 type-2xl font-semibold tabular-nums text-amber-600 dark:text-amber-400">
            {counts?.inReview ?? "—"}
          </dd>
          <p className="mt-0.5 type-xs text-muted">Claimed by an admin</p>
        </div>
        <div className="bg-bg p-4">
          <dt className="type-label">Approved</dt>
          <dd className="mt-1.5 type-2xl font-semibold tabular-nums text-emerald-600 dark:text-emerald-400">
            {counts?.approved ?? "—"}
          </dd>
          <p className="mt-0.5 type-xs text-muted">Approved or auto-verified</p>
        </div>
        <div className="bg-bg p-4">
          <dt className="type-label">Rejected</dt>
          <dd className="mt-1.5 type-2xl font-semibold tabular-nums text-fg">
            {counts?.rejected ?? "—"}
          </dd>
          <p className="mt-0.5 type-xs text-muted">Rejected applications</p>
        </div>
      </dl>

      {/* Search and Filters */}
      <div className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4 sm:flex-row sm:items-center">
        <div className="relative flex-1">
          <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-muted" />
          <input
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setPage(1);
            }}
            placeholder="Search by name, student ID, email, or department…"
            className="w-full rounded-lg border border-line bg-bg pl-9.5 pr-4 py-2 type-sm text-fg placeholder:text-muted focus:border-fg focus:outline-none"
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery("")}
              className="absolute right-3 top-1/2 -translate-y-1/2 text-muted hover:text-fg"
              aria-label="Clear search"
            >
              <X size={14} />
            </button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-1.5 type-xs text-muted">
            <Filter size={14} />
            <span>Status:</span>
          </div>
          <select
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value as StatusFilter);
              setPage(1);
            }}
            className="rounded-lg border border-line bg-bg px-2.5 py-1.5 type-sm text-fg focus:outline-none"
          >
            {STATUS_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <Button
            variant="secondary"
            className="h-8 px-3 text-xs"
            disabled={draining}
            onClick={() => void handleDrainOutbox()}
            title="Send any queued decision emails now (the worker also runs after each decision)"
          >
            {draining ? "Sending…" : "Send queued emails"}
          </Button>
        </div>
      </div>

      {/* Applications Table */}
      <div className="overflow-hidden rounded-xl border border-line bg-surface shadow-xs">
        <div className="overflow-x-auto">
          <table className="w-full text-left type-sm border-collapse">
            <thead>
              <tr className="border-b border-line bg-sunken/60 text-xs font-semibold text-muted uppercase tracking-wider">
                <th className="px-4 py-3.5 whitespace-nowrap">Submitted</th>
                <th className="px-4 py-3.5">Applicant</th>
                <th className="px-4 py-3.5">Department / Batch</th>
                <th className="px-4 py-3.5 whitespace-nowrap">Student ID</th>
                <th className="px-4 py-3.5 text-center">Status</th>
                <th className="px-4 py-3.5 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {loading && !result ? (
                <tr>
                  <td colSpan={6} className="px-4 py-12 text-center text-muted">
                    Loading applications…
                  </td>
                </tr>
              ) : error ? (
                <tr>
                  <td colSpan={6} className="px-4 py-12 text-center">
                    <p className="text-danger type-sm">{error}</p>
                    <p className="mt-1 type-xs text-muted">
                      Please try again.
                    </p>
                    <Button
                      variant="secondary"
                      className="mt-4 h-8 px-3 text-xs"
                      onClick={() => void loadQueue(page, statusFilter, query)}
                    >
                      Retry
                    </Button>
                  </td>
                </tr>
              ) : (result?.items.length ?? 0) === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-12 text-center text-muted">
                    No applications found.
                  </td>
                </tr>
              ) : (
                result?.items.map((item) => (
                  <tr
                    key={item.id}
                    className="transition-ui hover:bg-sunken/40 cursor-pointer"
                    onClick={() => openDetail(item.id)}
                  >
                    <td className="px-4 py-3.5 text-xs text-muted whitespace-nowrap tabular-nums">
                      {formatDateLabel(item.submittedAt)}
                    </td>
                    <td className="px-4 py-3.5 max-w-xs">
                      <span className="block font-medium text-fg truncate">
                        {item.name ?? "—"}
                      </span>
                      <span className="mt-0.5 block type-xs text-muted truncate">
                        {item.email ?? "—"}
                      </span>
                    </td>
                    <td className="px-4 py-3.5 whitespace-nowrap">
                      <span className="block text-fg">{item.department ?? "—"}</span>
                      <span className="mt-0.5 block type-xs text-muted">
                        {item.batch ?? "—"}
                      </span>
                    </td>
                    <td className="px-4 py-3.5 whitespace-nowrap tabular-nums">
                      {item.studentId ?? "—"}
                    </td>
                    <td className="px-4 py-3.5 text-center whitespace-nowrap">
                      <span
                        className={`inline-block rounded-full border px-2.5 py-0.5 text-[11px] font-medium capitalize ${getStatusBadge(item.status)}`}
                      >
                        {item.status.replace("_", " ")}
                      </span>
                    </td>
                    <td className="px-4 py-3.5 text-right whitespace-nowrap">
                      <Button
                        variant="secondary"
                        className="h-8 px-3 text-xs"
                        onClick={(e) => {
                          e.stopPropagation();
                          openDetail(item.id);
                        }}
                      >
                        Review
                      </Button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-4 py-3 text-xs text-muted">
          <span>
            Showing <strong className="text-fg">{result?.items.length ?? 0}</strong> of{" "}
            <strong className="text-fg">{result?.total ?? 0}</strong> applications
          </span>
          <span className="flex items-center gap-2">
            <Button
              variant="secondary"
              className="h-8 px-3 text-xs"
              disabled={page <= 1 || loading}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              Previous
            </Button>
            <span className="tabular-nums">
              Page {page} of {totalPages}
            </span>
            <Button
              variant="secondary"
              className="h-8 px-3 text-xs"
              disabled={page >= totalPages || loading}
              onClick={() => setPage((p) => p + 1)}
            >
              Next
            </Button>
          </span>
        </div>
      </div>

      {/* Detail modal — shows a spinner while the application loads */}
      <Modal
        open={Boolean(selectedId) && detailLoading && !detail}
        onOpenChange={(open) => {
          if (!open) setSelectedId(null);
        }}
        title="Loading application…"
        description="Fetching the application details."
      >
        <p className="type-sm text-muted">Loading…</p>
      </Modal>
      <AdminReviewDetail
        application={detail}
        open={Boolean(selectedId) && Boolean(detail)}
        onOpenChange={(open) => {
          if (!open) {
            setSelectedId(null);
            setDetail(null);
          }
        }}
        onDecided={handleDecided}
      />
    </div>
  );
}
