import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { EmptyState } from "@/components/empty-state";
import { formatDateLabel } from "@/lib/format";
import { fetchAdminApprovals, type ApprovalItem } from "@/lib/admin/control-center";
import type { AdminTab } from "./admin-header";

const KIND_LABEL: Record<ApprovalItem["kind"], string> = {
  registration: "Registration",
  faculty_approval: "Faculty approval",
  routine_publication: "Routine publication",
  result_publication: "Result publication",
  marks_submission: "Marks submission",
  result_correction: "Result correction",
};

function kindBadge(kind: ApprovalItem["kind"]): string {
  switch (kind) {
    case "registration":
      return "border-rose-500/30 bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-400";
    case "faculty_approval":
      return "border-amber-500/30 bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-400";
    case "routine_publication":
    case "result_publication":
      return "border-sky-500/30 bg-sky-50 text-sky-700 dark:bg-sky-950/40 dark:text-sky-400";
    case "marks_submission":
      return "border-violet-500/30 bg-violet-50 text-violet-700 dark:bg-violet-950/40 dark:text-violet-400";
    default:
      return "border-line bg-sunken text-muted";
  }
}

/**
 * Central Approval Center (Phase 2 Stage B): ONLY real workflows —
 * registrations, faculty approvals, routine publication, result
 * publication, marks submissions and recorded result corrections.
 * Each row links to the place the decision is actually made (the
 * Applications queue for registrations, the Faculty page, the Routine
 * and Results admin pages). Marks submissions stay listed for
 * visibility but have no review screen since the Marks Sheets page
 * was removed (2026-12-12), so they render no Open button. Nothing
 * here is a placeholder approval.
 */
export function AdminApprovals({ onNavigateTab }: { onNavigateTab: (tab: AdminTab) => void }) {
  const [items, setItems] = useState<ApprovalItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<ApprovalItem["kind"] | "all">("all");

  useEffect(() => {
    fetchAdminApprovals()
      .then((res) => setItems(res.items))
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : "Failed to load approvals.";
        setError(message);
        toast.error(message);
      })
      .finally(() => setLoading(false));
  }, []);

  const shown = filter === "all" ? items : items.filter((i) => i.kind === filter);
  const pending = items.filter(
    (i) =>
      i.status === "pending_review" ||
      i.status === "manual_review" ||
      i.status === "PENDING" ||
      i.status === "extracted" ||
      i.status === "validated" ||
      i.status === "SUBMITTED_TO_ADMIN",
  ).length;

  return (
    <div className="space-y-6">
      <div>
        <h2 className="type-xl font-semibold text-fg">Approval Center</h2>
        <p className="type-sm text-muted">
          Every workflow awaiting a decision, in one place. {pending} item{pending === 1 ? "" : "s"} currently pending. Decisions are made in the
          workflow&apos;s own screen — this center never duplicates a decision form.
        </p>
      </div>

      <div className="flex flex-wrap gap-1.5">
        <button
          type="button"
          onClick={() => setFilter("all")}
          className={`rounded-full border px-3 py-1.5 text-xs font-medium transition-ui ${filter === "all" ? "border-fg bg-fg text-bg" : "border-line bg-surface text-muted hover:text-fg"}`}
        >
          All
        </button>
        {(Object.keys(KIND_LABEL) as ApprovalItem["kind"][]).map((k) => (
          <button
            key={k}
            type="button"
            onClick={() => setFilter(k)}
            className={`rounded-full border px-3 py-1.5 text-xs font-medium transition-ui ${filter === k ? "border-fg bg-fg text-bg" : "border-line bg-surface text-muted hover:text-fg"}`}
          >
            {KIND_LABEL[k]}
          </button>
        ))}
      </div>

      {loading ? (
        <p className="type-sm text-muted">Loading approvals…</p>
      ) : error ? (
        <EmptyState title="Approvals could not be loaded." body={error} />
      ) : shown.length === 0 ? (
        <EmptyState title="Nothing awaiting approval." body="No pending items in this workflow right now. Decided registrations still appear in the Applications tab." />
      ) : (
        <div className="overflow-hidden rounded-xl border border-line bg-surface shadow-xs">
          <div className="overflow-x-auto">
            <table className="w-full text-left type-sm border-collapse">
              <thead>
                <tr className="border-b border-line bg-sunken/60 text-xs font-semibold text-muted uppercase tracking-wider">
                  <th className="px-4 py-3.5">Item</th>
                  <th className="px-4 py-3.5">Workflow</th>
                  <th className="px-4 py-3.5">Submitted</th>
                  <th className="px-4 py-3.5 text-center">Status</th>
                  <th className="px-4 py-3.5 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {shown.map((item) => (
                  <tr key={`${item.kind}-${item.id}`} className="transition-ui hover:bg-sunken/40">
                    <td className="px-4 py-3.5 max-w-md">
                      <span className="block font-medium text-fg">{item.title}</span>
                      <span className="mt-0.5 block type-xs text-muted">{item.detail}</span>
                      {item.submitter ? <span className="mt-0.5 block type-xs text-muted">{item.submitter}</span> : null}
                      {item.context ? <span className="mt-0.5 block type-xs text-muted">{item.context}</span> : null}
                    </td>
                    <td className="px-4 py-3.5 whitespace-nowrap">
                      <span className={`inline-block rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${kindBadge(item.kind)}`}>
                        {KIND_LABEL[item.kind]}
                      </span>
                    </td>
                    <td className="px-4 py-3.5 text-xs text-muted whitespace-nowrap tabular-nums">
                      {item.createdAt ? formatDateLabel(item.createdAt) : "—"}
                    </td>
                    <td className="px-4 py-3.5 text-center whitespace-nowrap">
                      <span className="inline-block rounded-full border border-line bg-sunken px-2.5 py-0.5 text-[11px] font-medium capitalize text-muted">
                        {item.status.replace("_", " ")}
                      </span>
                    </td>
                    <td className="px-4 py-3.5 text-right whitespace-nowrap">
                      {item.kind === "marks_submission" ? (
                        <span className="type-xs text-muted">—</span>
                      ) : item.kind === "registration" ? (
                        <Button variant="secondary" className="h-8 px-3 text-xs" onClick={() => onNavigateTab("review")}>
                          Review application
                        </Button>
                      ) : (
                        <Button variant="secondary" className="h-8 px-3 text-xs" asChild>
                          <a href={item.link}>Open</a>
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}
