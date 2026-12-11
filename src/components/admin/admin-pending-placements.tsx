/**
 * Pending-placement queue (Admin-visible; no migration).
 *
 * Students whose latest application carries a batch + section but
 * who hold no enrollment in the ACTIVE session — the students the
 * admin cannot see in any other queue, because nothing about them
 * has failed: they are simply waiting. Each row carries the derived
 * reason:
 *
 * - `no_active_session` — no ACTIVE session exists, so nothing can
 *   be placed yet;
 * - `no_offerings` — the active session has no schedulable offering
 *   for this batch + section; the admin must create the offering
 *   first, and resolving now would be a no-op;
 * - `unresolved` — offerings exist and the student simply has no
 *   enrollment in them yet; "Resolve enrolment" places them (the
 *   existing D-10 action, audited as `enrollment.resolved`).
 *
 * Rejected and suspended students never appear (their lifecycle is
 * untouched by placement). Oldest application first: the
 * longest-waiting student is the one to place first.
 */
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";
import { SelectInput } from "@/components/ui/field";
import { statusLabel } from "@/lib/admin/audit-labels";
import {
  fetchPendingPlacements,
  resolvePendingEnrollment,
  type ListPendingPlacementsResult,
  type PendingPlacementReason,
} from "@/lib/admin-review";

function reasonLabel(reason: PendingPlacementReason): string {
  switch (reason) {
    case "no_active_session":
      return "No active session";
    case "no_offerings":
      return "No offering yet";
    case "unresolved":
      return "Ready to resolve";
  }
}

function reasonBadge(reason: PendingPlacementReason): string {
  switch (reason) {
    case "no_active_session":
      return "border-rose-500/30 bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-400";
    case "no_offerings":
      return "border-amber-500/30 bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-400";
    case "unresolved":
      return "border-emerald-500/30 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400";
  }
}

export function AdminPendingPlacementsPage() {
  const [result, setResult] = useState<ListPendingPlacementsResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState<"all" | PendingPlacementReason>("all");
  const [page, setPage] = useState(0);
  const [resolving, setResolving] = useState<string | null>(null);

  const PAGE_SIZE = 50;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchPendingPlacements({
        reason,
        limit: PAGE_SIZE,
        offset: page * PAGE_SIZE,
      });
      setResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load pending placements.");
    } finally {
      setLoading(false);
    }
  }, [reason, page]);

  useEffect(() => {
    void load();
  }, [load]);

  async function handleResolve(studentUserId: string, studentName: string) {
    setResolving(studentUserId);
    try {
      const res = await resolvePendingEnrollment(studentUserId);
      if (res.enrollmentPending) {
        toast.error(
          "Still no offering for this batch and section in the active session — enrolment stays pending.",
        );
      } else {
        toast.success(
          `${studentName} enrolled — ${res.createdOfferingIds.length} course${res.createdOfferingIds.length === 1 ? "" : "s"}${res.alreadyEnrolledOfferingIds.length > 0 ? ` (${res.alreadyEnrolledOfferingIds.length} already enrolled)` : ""}.`,
        );
      }
      await load();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not resolve the enrolment.");
    } finally {
      setResolving(null);
    }
  }

  const items = result?.items ?? [];

  return (
    <div className="space-y-6">
      <PageHeader
        kicker="Admin · Academic placement"
        title="Pending placements"
        lede="Students with a batch and section on file but no enrolment in the active session. Nothing here has failed — these students are waiting on a session, an offering, or a single click."
      />

      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 type-xs text-muted">
          Reason
          <SelectInput
            value={reason}
            onChange={(e) => {
              setReason(e.target.value as "all" | PendingPlacementReason);
              setPage(0);
            }}
            aria-label="Filter by reason"
          >
            <option value="all">All reasons</option>
            <option value="no_active_session">No active session</option>
            <option value="no_offerings">No offering yet</option>
            <option value="unresolved">Ready to resolve</option>
          </SelectInput>
        </label>
        <Button type="button" variant="secondary" onClick={() => void load()}>
          Refresh
        </Button>
      </div>

      {loading ? (
        <p className="type-sm text-muted">Loading pending placements…</p>
      ) : error ? (
        <p className="type-sm text-rose-700 dark:text-rose-400">{error}</p>
      ) : items.length === 0 ? (
        <EmptyState
          title="No pending placements"
          body="Every student with a batch and section on file holds an enrolment in the active session. When a student is approved before their batch and section has any offering, they appear here with the reason why."
        />
      ) : (
        <>
          <div className="overflow-x-auto rounded-lg border border-line bg-surface">
            <table className="w-full text-left type-sm">
              <thead>
                <tr className="border-b border-line text-muted">
                  <th className="px-4 py-3 font-medium">Student</th>
                  <th className="px-4 py-3 font-medium">Batch · Section</th>
                  <th className="px-4 py-3 font-medium">Reason</th>
                  <th className="px-4 py-3 font-medium text-right">Offerings</th>
                  <th className="px-4 py-3 font-medium">Waiting since</th>
                  <th className="px-4 py-3 font-medium text-right">Action</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.studentUserId} className="border-b border-line last:border-b-0">
                    <td className="px-4 py-3">
                      <span className="font-medium text-fg">{item.studentName}</span>
                      <span className="block type-xs tabular-nums text-muted">
                        {item.studentId} · {statusLabel(item.profileStatus)}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      {item.departmentName ? `${item.departmentName} · ` : ""}
                      {item.batchName ?? "—"} · {item.sectionName ?? "—"}
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-medium ${reasonBadge(item.reason)}`}
                      >
                        {reasonLabel(item.reason)}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums">{item.activeOfferingCount}</td>
                    <td className="px-4 py-3 tabular-nums">
                      {item.latestApplicationAt ? item.latestApplicationAt.slice(0, 10) : "—"}
                    </td>
                    <td className="px-4 py-3 text-right">
                      {item.reason === "unresolved" ? (
                        <Button
                          type="button"
                          disabled={resolving === item.studentUserId}
                          onClick={() => void handleResolve(item.studentUserId, item.studentName)}
                        >
                          {resolving === item.studentUserId ? "Resolving…" : "Resolve enrolment"}
                        </Button>
                      ) : (
                        <span className="type-xs text-muted">
                          {item.reason === "no_active_session"
                            ? "Set an active session first"
                            : "Create the offering first"}
                        </span>
                      )}
                    </td>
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
              {result ? ` · ${result.total} student${result.total === 1 ? "" : "s"} pending` : ""}
            </span>
            <Button
              type="button"
              variant="secondary"
              disabled={!result || (page + 1) * PAGE_SIZE >= result.total}
              onClick={() => setPage((p) => p + 1)}
            >
              Next
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
