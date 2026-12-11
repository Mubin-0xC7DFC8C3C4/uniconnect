import { Filter, Search, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { EmptyState } from "@/components/empty-state";
import { formatDateLabel } from "@/lib/format";
import {
  fetchAdminStudentDetail,
  fetchAdminStudents,
  setStudentStatus,
  type StudentDetail,
  type StudentListResult,
} from "@/lib/admin/control-center";
import { fetchIdImage, fetchIdImageBytes, resolvePendingEnrollment } from "@/lib/admin-review";
import { auditActionLabel } from "@/lib/admin/audit-labels";

const STATUS_OPTIONS = [
  { value: "all", label: "All statuses" },
  { value: "pending_review", label: "Pending review" },
  { value: "active", label: "Active" },
  { value: "rejected", label: "Rejected" },
  { value: "suspended", label: "Suspended" },
];

function statusBadge(status: string): string {
  switch (status) {
    case "active":
      return "border-emerald-500/30 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400";
    case "pending_review":
      return "border-rose-500/30 bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-400";
    case "suspended":
      return "border-amber-500/30 bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-400";
    default:
      return "border-line bg-sunken text-muted";
  }
}

/**
 * Student management (Phase 2 Stage B): search by name / student ID /
 * email, filter by department / batch / status, full profiles with
 * registration history, front/back ID images (through the same audited
 * admin endpoint the Review tab uses), suspend / reactivate with a
 * recorded reason, enrollments and activity history. Approve/reject of
 * applications stays in the Review tab — this page never duplicates it.
 */
export function AdminStudents() {
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");
  const [department, setDepartment] = useState("");
  const [batch, setBatch] = useState("");
  const [page, setPage] = useState(1);
  const [result, setResult] = useState<StudentListResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<StudentDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [actionOpen, setActionOpen] = useState<null | "suspend" | "reactivate">(null);
  const [reason, setReason] = useState("");
  const [acting, setActing] = useState(false);
  const [resolvingEnrollment, setResolvingEnrollment] = useState(false);
  const [idImage, setIdImage] = useState<{ side: "front" | "back"; src: string } | null>(null);
  const [idImageLoading, setIdImageLoading] = useState(false);

  const load = useCallback(async (p: number, s: string, q: string, d: string, b: string) => {
    setLoading(true);
    setError(null);
    try {
      setResult(await fetchAdminStudents({ page: p, status: s, q, department: d, batch: b }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load students.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => void load(page, status, query, department, batch), 300);
    return () => clearTimeout(timer);
  }, [page, status, query, department, batch, load]);

  function openDetail(userId: string) {
    setDetailLoading(true);
    fetchAdminStudentDetail(userId)
      .then(setSelected)
      .catch((err: unknown) => toast.error(err instanceof Error ? err.message : "Failed to load the student."))
      .finally(() => setDetailLoading(false));
  }

  async function handleStatusAction() {
    if (!selected || !actionOpen) return;
    setActing(true);
    try {
      const res = await setStudentStatus(selected.userId, actionOpen, reason);
      toast.success(`Student ${res.status === "suspended" ? "suspended" : "reactivated"}.`);
      setActionOpen(null);
      setReason("");
      openDetail(selected.userId);
      void load(page, status, query, department, batch);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Action failed.");
    } finally {
      setActing(false);
    }
  }

  /**
   * Phase 2F (D-10): resolve a pending enrolment from the student
   * detail — enrol the student in every offering of the batch +
   * section on their latest application record, in the ACTIVE
   * session. Offered only while the student is pending enrolment
   * (and active — rejected/suspended students keep their lifecycle
   * untouched). A resolution that still creates nothing (no offering
   * yet) reports honestly and leaves the pending state in place.
   */
  async function handleResolveEnrollment() {
    if (!selected) return;
    setResolvingEnrollment(true);
    try {
      const result = await resolvePendingEnrollment(selected.userId);
      if (result.enrollmentPending) {
        toast.error(
          "Still no offering for this batch and section in the active session — enrolment stays pending.",
        );
      } else {
        toast.success(
          `Enrolment resolved — ${result.createdOfferingIds.length} course${result.createdOfferingIds.length === 1 ? "" : "s"} enrolled${result.alreadyEnrolledOfferingIds.length > 0 ? ` (${result.alreadyEnrolledOfferingIds.length} already enrolled)` : ""}.`,
        );
      }
      openDetail(selected.userId);
      void load(page, status, query, department, batch);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not resolve the enrolment.");
    } finally {
      setResolvingEnrollment(false);
    }
  }

  async function viewIdImage(side: "front" | "back") {
    if (!selected) return;
    // The detail's documents belong to a verification request; the ID
    // image endpoint needs the request id — find it from the requests.
    const requestId = selected.requests[0]?.id;
    if (!requestId) {
      toast.error("No registration application on file for this student, so no ID image can be shown.");
      return;
    }
    setIdImageLoading(true);
    try {
      const res = await fetchIdImage(requestId, side);
      if (res.signedUrl) {
        setIdImage({ side, src: res.signedUrl });
        return;
      }
      const bytes = await fetchIdImageBytes(requestId, side);
      setIdImage({ side, src: `data:${bytes.contentType};base64,${bytes.base64}` });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load the ID image.");
    } finally {
      setIdImageLoading(false);
    }
  }

  const totalPages = Math.max(1, Math.ceil((result?.total ?? 0) / (result?.pageSize ?? 20)));

  return (
    <div className="space-y-6">
      <div>
        <h2 className="type-xl font-semibold text-fg">Student Management</h2>
        <p className="type-sm text-muted">
          Search and manage real student records. Approving or rejecting an
          application happens in the Applications tab; this page handles
          profiles, enrolments, suspension and reactivation.
        </p>
      </div>

      <div className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4 sm:flex-row sm:items-center">
        <div className="relative flex-1">
          <Search size={16} className="absolute left-3.5 top-1/2 -translate-y-1/2 text-muted" />
          <input
            type="text"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setPage(1); }}
            placeholder="Search by name, student ID, or email…"
            className="w-full rounded-lg border border-line bg-bg pl-9.5 pr-4 py-2 type-sm text-fg placeholder:text-muted focus:border-fg focus:outline-none"
          />
          {query ? (
            <button type="button" onClick={() => setQuery("")} className="absolute right-3 top-1/2 -translate-y-1/2 text-muted hover:text-fg" aria-label="Clear search">
              <X size={14} />
            </button>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="flex items-center gap-1.5 type-xs text-muted"><Filter size={14} /> Status:</span>
          <select value={status} onChange={(e) => { setStatus(e.target.value); setPage(1); }} className="rounded-lg border border-line bg-bg px-2.5 py-1.5 type-sm text-fg focus:outline-none">
            {STATUS_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          <input type="text" value={department} onChange={(e) => { setDepartment(e.target.value); setPage(1); }} placeholder="Department" className="w-28 rounded-lg border border-line bg-bg px-2.5 py-1.5 type-sm text-fg placeholder:text-muted focus:outline-none" />
          <input type="text" value={batch} onChange={(e) => { setBatch(e.target.value); setPage(1); }} placeholder="Batch" className="w-20 rounded-lg border border-line bg-bg px-2.5 py-1.5 type-sm text-fg placeholder:text-muted focus:outline-none" />
        </div>
      </div>

      {error ? (
        <EmptyState title="Students could not be loaded." body={error} />
      ) : (
        <div className="overflow-hidden rounded-xl border border-line bg-surface shadow-xs">
          <div className="overflow-x-auto">
            <table className="w-full text-left type-sm border-collapse">
              <thead>
                <tr className="border-b border-line bg-sunken/60 text-xs font-semibold text-muted uppercase tracking-wider">
                  <th className="px-4 py-3.5">Student</th>
                  <th className="px-4 py-3.5 whitespace-nowrap">Student ID</th>
                  <th className="px-4 py-3.5">Department / Batch</th>
                  <th className="px-4 py-3.5 text-center">Status</th>
                  <th className="px-4 py-3.5 whitespace-nowrap">Registered</th>
                  <th className="px-4 py-3.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {loading && !result ? (
                  <tr><td colSpan={6} className="px-4 py-12 text-center text-muted">Loading students…</td></tr>
                ) : (result?.items.length ?? 0) === 0 ? (
                  <tr><td colSpan={6} className="px-4 py-12 text-center text-muted">No students found.</td></tr>
                ) : (
                  result?.items.map((s) => (
                    <tr key={s.userId} className="transition-ui hover:bg-sunken/40 cursor-pointer" onClick={() => openDetail(s.userId)}>
                      <td className="px-4 py-3.5 max-w-xs">
                        <span className="block font-medium text-fg truncate">{s.name ?? "—"}</span>
                        <span className="mt-0.5 block type-xs text-muted truncate">{s.email ?? "—"}</span>
                      </td>
                      <td className="px-4 py-3.5 whitespace-nowrap tabular-nums">{s.studentId ?? "—"}</td>
                      <td className="px-4 py-3.5 whitespace-nowrap"><span className="block text-fg">{s.department ?? "—"}</span><span className="mt-0.5 block type-xs text-muted">{s.batch ?? "—"}</span></td>
                      <td className="px-4 py-3.5 text-center whitespace-nowrap">
                        <span className={`inline-block rounded-full border px-2.5 py-0.5 text-[11px] font-medium capitalize ${statusBadge(s.status)}`}>{s.status.replace("_", " ")}</span>
                        {s.enrollmentPending ? (
                          <span className="mt-1 block text-[11px] font-medium text-amber-700 dark:text-amber-400">Enrolment pending</span>
                        ) : null}
                      </td>
                      <td className="px-4 py-3.5 text-xs text-muted whitespace-nowrap tabular-nums">{s.createdAt ? formatDateLabel(s.createdAt) : "—"}</td>
                      <td className="px-4 py-3.5 text-right whitespace-nowrap">
                        <Button variant="secondary" className="h-8 px-3 text-xs" onClick={(e) => { e.stopPropagation(); openDetail(s.userId); }}>View</Button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-4 py-3 text-xs text-muted">
            <span>Showing <strong className="text-fg">{result?.items.length ?? 0}</strong> of <strong className="text-fg">{result?.total ?? 0}</strong> students</span>
            <span className="flex items-center gap-2">
              <Button variant="secondary" className="h-8 px-3 text-xs" disabled={page <= 1 || loading} onClick={() => setPage((p) => Math.max(1, p - 1))}>Previous</Button>
              <span className="tabular-nums">Page {page} of {totalPages}</span>
              <Button variant="secondary" className="h-8 px-3 text-xs" disabled={page >= totalPages || loading} onClick={() => setPage((p) => p + 1)}>Next</Button>
            </span>
          </div>
        </div>
      )}

      {/* Detail modal */}
      <Modal
        open={Boolean(selected) || detailLoading}
        onOpenChange={(open) => { if (!open) { setSelected(null); setIdImage(null); } }}
        title={selected ? (selected.name ?? "Student") : "Loading student…"}
        description={selected ? `${selected.studentId ?? ""} · ${selected.email ?? ""}` : undefined}
        wide
      >
        {detailLoading && !selected ? (
          <p className="type-sm text-muted">Loading…</p>
        ) : selected ? (
          <div className="space-y-6">
            <dl className="grid grid-cols-2 gap-3 type-sm">
              <div><dt className="type-label">Status</dt><dd className="mt-1 font-medium capitalize text-fg">{selected.status.replace("_", " ")}</dd></div>
              <div><dt className="type-label">Department / Batch</dt><dd className="mt-1 text-fg">{selected.department ?? "—"} · {selected.batch ?? "—"}</dd></div>
              <div><dt className="type-label">Phone</dt><dd className="mt-1 text-fg">{selected.phone ?? "—"}</dd></div>
              <div><dt className="type-label">University</dt><dd className="mt-1 text-fg">{selected.university ?? "—"}</dd></div>
              <div className="col-span-2"><dt className="type-label">Address</dt><dd className="mt-1 text-fg">{selected.address ?? "—"}</dd></div>
              {selected.rejectionReason ? <div className="col-span-2"><dt className="type-label">Rejection reason</dt><dd className="mt-1 text-fg">{selected.rejectionReason}</dd></div> : null}
              <div><dt className="type-label">Published results</dt><dd className="mt-1 tabular-nums text-fg">{selected.publishedResultCount}</dd></div>
              <div><dt className="type-label">Activated</dt><dd className="mt-1 text-fg">{selected.activatedAt ? formatDateLabel(selected.activatedAt) : "—"}</dd></div>
            </dl>

            <section>
              <h3 className="type-sm font-medium text-fg">Registration history</h3>
              {selected.requests.length === 0 ? <p className="mt-1 type-sm text-muted">No registration requests on file.</p> : (
                <ul className="mt-2 space-y-2">
                  {selected.requests.map((r) => (
                    <li key={r.id} className="type-sm text-muted">
                      <span className="font-medium capitalize text-fg">{r.status.replace("_", " ")}</span>
                      {" · "}{r.submittedAt ? formatDateLabel(r.submittedAt) : "—"}
                      {r.reason ? <span className="block type-xs">Reason: {r.reason}</span> : null}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section>
              <h3 className="type-sm font-medium text-fg">ID card images</h3>
              <p className="mt-1 type-xs text-muted">This view is logged. Images expire and must not be shared.</p>
              <div className="mt-2 flex gap-2">
                <Button variant="secondary" className="h-9 px-3 text-xs" disabled={idImageLoading || selected.documents.length === 0} onClick={() => void viewIdImage("front")}>View front</Button>
                <Button variant="secondary" className="h-9 px-3 text-xs" disabled={idImageLoading || selected.documents.length === 0} onClick={() => void viewIdImage("back")}>View back</Button>
              </div>
              {idImage ? (
                <div className="mt-3">
                  <p className="type-xs text-muted">ID card — {idImage.side}</p>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={idImage.src} alt={`ID card ${idImage.side}`} className="mt-2 max-h-80 w-full rounded-lg border border-line object-contain bg-sunken" />
                </div>
              ) : null}
            </section>

            <section>
              <h3 className="type-sm font-medium text-fg">Enrolments</h3>
              {selected.enrollmentPending ? (
                <div className="mt-2 rounded-lg border border-amber-500/30 bg-amber-50 px-3 py-3 space-y-2 dark:bg-amber-950/40">
                  <p className="type-sm text-fg">
                    Enrolment pending — {selected.academicSelection ? `batch ${selected.academicSelection.batchLabel}` : "a batch and section is on file"} has no offering in the active session yet.
                  </p>
                  {selected.status === "active" ? (
                    <Button variant="secondary" className="h-9 px-3 text-xs" disabled={resolvingEnrollment} onClick={() => void handleResolveEnrollment()}>
                      {resolvingEnrollment ? "Resolving…" : "Resolve enrolment"}
                    </Button>
                  ) : (
                    <p className="type-xs text-muted">Resolve it once the student is active and the offering exists.</p>
                  )}
                </div>
              ) : null}
              {selected.enrollments.length === 0 && !selected.enrollmentPending ? <p className="mt-1 type-sm text-muted">No enrolments recorded.</p> : (
                <ul className="mt-2 space-y-2">
                  {selected.enrollments.map((e) => (
                    <li key={e.id} className="type-sm text-muted">
                      <span className="font-medium text-fg">{e.courseCode ?? "—"} — {e.courseTitle ?? "—"}</span>
                      {" · "}Batch {e.batchNo ?? "—"} Section {e.section ?? "—"} · {e.session ?? "—"} · <span className="capitalize">{e.status}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <section>
              <h3 className="type-sm font-medium text-fg">Activity history</h3>
              {selected.activity.length === 0 ? <p className="mt-1 type-sm text-muted">No activity recorded for this student.</p> : (
                <ul className="mt-2 space-y-2">
                  {selected.activity.slice(0, 10).map((a) => (
                    <li key={a.id} className="type-sm text-muted">
                      <span className="font-medium text-fg">{auditActionLabel(a.action)}</span>
                      {" · "}{a.createdAt ? formatDateLabel(a.createdAt) : "—"}
                    </li>
                  ))}
                </ul>
              )}
            </section>

            <div className="flex flex-wrap gap-2 border-t border-line pt-4">
              {selected.status === "active" ? (
                <Button variant="danger" className="h-9 px-3.5 text-xs" onClick={() => setActionOpen("suspend")}>Suspend student</Button>
              ) : null}
              {selected.status === "suspended" ? (
                <Button variant="secondary" className="h-9 px-3.5 text-xs" onClick={() => setActionOpen("reactivate")}>Reactivate student</Button>
              ) : null}
              {selected.status === "pending_review" ? (
                <p className="type-xs text-muted self-center">Pending applications are decided in the Applications tab.</p>
              ) : null}
            </div>
          </div>
        ) : null}
      </Modal>

      {/* Suspend / reactivate confirmation */}
      <Modal
        open={actionOpen !== null}
        onOpenChange={(open) => { if (!open) { setActionOpen(null); setReason(""); } }}
        title={actionOpen === "suspend" ? "Suspend student" : "Reactivate student"}
        description={actionOpen === "suspend"
          ? "The student loses access immediately and their sessions are revoked. The suspension is recorded in the audit log."
          : "The student regains access. They will need to sign in again."}
      >
        <div className="space-y-4">
          <label className="block">
            <span className="type-label">Reason (recorded in the audit log)</span>
            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows={3}
              maxLength={1000}
              className="mt-2 w-full rounded-lg border border-line bg-bg px-3 py-2 type-sm text-fg focus:border-fg focus:outline-none"
              placeholder="Why is this action being taken?"
            />
          </label>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" className="h-9 px-3.5 text-xs" disabled={acting} onClick={() => { setActionOpen(null); setReason(""); }}>Cancel</Button>
            <Button variant={actionOpen === "suspend" ? "danger" : "primary"} className="h-9 px-3.5 text-xs" disabled={acting} onClick={() => void handleStatusAction()}>
              {acting ? "Working…" : actionOpen === "suspend" ? "Suspend" : "Reactivate"}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
