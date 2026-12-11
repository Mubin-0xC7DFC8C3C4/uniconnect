/**
 * Admin deletion-request review (Phase 2g, A8).
 *
 * Faculty account-deletion requests, decided here — approve (ANONYMIZE,
 * never delete) or reject (reactivate). Reuses the admin review-detail
 * pattern (list + detail panel + decision dialog with a recorded
 * reason, as in `src/pages/faculty/admin-faculty-page.tsx` and
 * `src/components/admin/admin-review-detail.tsx`).
 *
 * What approve does is shown on the detail before the admin confirms:
 * the personal data cleared (name, email, phone, ID images, sessions,
 * OTP tokens, Google tokens) and the academic history preserved
 * verbatim (attendance, marks, courses, routines, applications,
 * audit, notifications). What reject does is shown too: the account
 * returns to APPROVED and the faculty member can sign in again.
 *
 * Platform admin only (enforced server-side in
 * `src/lib/admin/deletion-requests.server.ts`). Student self-deletion
 * (Part 2, 2026-12-12) is immediate and needs no admin decision; only
 * an extra self-deletion cycle is granted from this page.
 */
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { statusLabel } from "@/lib/admin/audit-labels";
import {
  decideDeletionRequest,
  fetchDeletionRequest,
  fetchDeletionRequests,
  type DeletionRequestDetail,
  type DeletionRequestListItem,
} from "@/lib/admin-review";
import {
  resolveIdentityReference,
  revokeIdentityReference,
} from "@/lib/admin/identity-references.functions";
import { grantSelfDeletionCycle } from "@/lib/registration/self-deletion-client";

const BTN = "rounded-md bg-accent px-4 py-2 text-sm font-medium text-on-accent disabled:opacity-50";
const BTN_GHOST = "rounded-md border border-line px-4 py-2 text-sm font-medium disabled:opacity-50";
const BTN_DANGER = "rounded-md bg-danger px-4 py-2 text-sm font-medium text-white disabled:opacity-50";
const INPUT = "w-full rounded-md border border-line bg-bg px-3 py-2 text-sm outline-none focus:border-accent";

type Filter = "all" | "pending" | "approved" | "rejected";
const FILTERS: Filter[] = ["all", "pending", "approved", "rejected"];

function fmtDate(value: string | null): string {
  if (!value) return "—";
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleString();
}

function StatusBadge({ status }: { status: string }) {
  const tone =
    status === "pending"
      ? "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200"
      : status === "approved"
        ? "bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-200"
        : "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300";
  return (
    <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-medium ${tone}`}>{status}</span>
  );
}

export function AdminDeletionRequestsPage() {
  const [filter, setFilter] = useState<Filter>("pending");
  const [items, setItems] = useState<DeletionRequestListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [detail, setDetail] = useState<DeletionRequestDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [dlg, setDlg] = useState<null | { kind: "approve" | "reject"; id: string }>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  // Q-007: restricted identity reference — minted on approval, shown
  // in the toast so the admin can record it; resolve/revoke live in
  // the section at the bottom of this page (platform-admin-only,
  // per-reveal audit, purpose required, no bulk reveal).
  const [lastReference, setLastReference] = useState<string | null>(null);
  const [resolveRef, setResolveRef] = useState("");
  const [resolvePurpose, setResolvePurpose] = useState("");
  const [resolveResult, setResolveResult] = useState<string | null>(null);
  const [resolveBusy, setResolveBusy] = useState(false);
  // Part 2 (2026-12-12): student self-deletion grants — a student who
  // used all 5 self-deletions cannot sign up again until the platform
  // admin grants one extra cycle for their email + student ID pair.
  const [grantEmail, setGrantEmail] = useState("");
  const [grantStudentId, setGrantStudentId] = useState("");
  const [grantReason, setGrantReason] = useState("");
  const [grantResult, setGrantResult] = useState<string | null>(null);
  const [grantBusy, setGrantBusy] = useState(false);

  const loadList = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setItems(await fetchDeletionRequests(filter));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load deletion requests.");
    } finally {
      setLoading(false);
    }
  }, [filter]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const loadDetail = useCallback(async (id: string) => {
    setDetailLoading(true);
    setDetailError(null);
    try {
      setDetail(await fetchDeletionRequest(id));
    } catch (e) {
      setDetailError(e instanceof Error ? e.message : "Failed to load the request.");
      setDetail(null);
    } finally {
      setDetailLoading(false);
    }
  }, []);

  useEffect(() => {
    if (sel) void loadDetail(sel);
    else setDetail(null);
  }, [sel, loadDetail]);

  async function decide() {
    if (!dlg) return;
    if (dlg.kind === "reject" && !reason.trim()) {
      toast("A reason is required to reject a deletion request.");
      return;
    }
    setBusy(true);
    try {
      const res = await decideDeletionRequest(dlg.id, { decision: dlg.kind, reason });
      if (dlg.kind === "approve" && res.identityReference) {
        setLastReference(res.identityReference);
      }
      toast(
        dlg.kind === "approve"
          ? `Account anonymized. Academic history preserved.${res.identityReference ? ` Identity reference: ${res.identityReference} — record it; it is the only handle for this person now.` : ""}`
          : "Deletion request rejected — the account is active again.",
      );
      setDlg(null);
      setReason("");
      setSel(null);
      await loadList();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Decision failed.");
    } finally {
      setBusy(false);
    }
  }

  async function resolveReference() {
    if (!resolveRef.trim()) {
      toast("Enter an identity reference to resolve.");
      return;
    }
    if (!resolvePurpose.trim()) {
      toast("A purpose is required — every reveal is audited.");
      return;
    }
    setResolveBusy(true);
    setResolveResult(null);
    try {
      const res = await resolveIdentityReference({ data: { reference: resolveRef.trim(), purpose: resolvePurpose.trim() } });
      // Part 4: the resolved account is anonymized — there is no name
      // to show, and the raw user id is not usable anywhere in the
      // panel, so it is not rendered. The kind is what the admin needs.
      setResolveResult(`Resolved: ${res.subjectKind} account. This reveal has been audited.`);
    } catch (e) {
      setResolveResult(e instanceof Error ? e.message : "Could not resolve the reference.");
    } finally {
      setResolveBusy(false);
    }
  }

  async function revokeReference() {
    if (!resolveRef.trim()) {
      toast("Enter an identity reference to revoke.");
      return;
    }
    if (!resolvePurpose.trim()) {
      toast("Enter the revocation reason in the purpose field.");
      return;
    }
    setResolveBusy(true);
    try {
      const res = await revokeIdentityReference({ data: { reference: resolveRef.trim(), reason: resolvePurpose.trim() } });
      setResolveResult(res.revoked ? "Reference revoked. It no longer resolves to a person; the row is kept for audit." : "Reference was already revoked.");
    } catch (e) {
      setResolveResult(e instanceof Error ? e.message : "Could not revoke the reference.");
    } finally {
      setResolveBusy(false);
    }
  }

  async function grantCycle() {
    if (!grantEmail.trim() || !grantStudentId.trim()) {
      toast("Enter the student's email and student ID.");
      return;
    }
    if (!grantReason.trim()) {
      toast("A reason is required — every grant is audited.");
      return;
    }
    setGrantBusy(true);
    setGrantResult(null);
    try {
      const res = await grantSelfDeletionCycle({
        email: grantEmail.trim(),
        studentId: grantStudentId.trim(),
        reason: grantReason.trim(),
      });
      setGrantResult(
        `One extra self-deletion cycle granted for this email and student ID. They can sign up again; ${res.cyclesRemaining} cycle${res.cyclesRemaining === 1 ? "" : "s"} remaining after this grant.`,
      );
      toast("Extra self-deletion cycle granted.");
    } catch (e) {
      setGrantResult(e instanceof Error ? e.message : "Could not grant the extra cycle.");
    } finally {
      setGrantBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        kicker="Admin"
        title="Deletion requests"
        lede="Faculty account-deletion requests. Approve anonymizes the account and preserves all academic history; reject reactivates it."
      />

      <div className="flex flex-wrap gap-2" role="tablist" aria-label="Status filter">
        {FILTERS.map((f) => (
          <button
            key={f}
            role="tab"
            aria-selected={filter === f}
            className={filter === f ? BTN : BTN_GHOST}
            onClick={() => {
              setFilter(f);
              setSel(null);
            }}
          >
            {f[0].toUpperCase() + f.slice(1)}
          </button>
        ))}
      </div>

      <div className="grid gap-6 lg:grid-cols-[1.6fr_1fr]">
        <section className="rounded-md border border-line bg-surface p-5">
          {loading && items.length === 0 ? (
            <p className="text-sm text-muted">Loading…</p>
          ) : error ? (
            <p className="text-sm text-danger">
              {error}{" "}
              <button className="underline" onClick={() => void loadList()}>
                Retry
              </button>
            </p>
          ) : items.length === 0 ? (
            <EmptyState
              title={`No ${filter === "all" ? "" : `${filter} `}deletion requests`}
              body={
                filter === "pending"
                  ? "No faculty member is waiting for a deletion decision right now."
                  : "Nothing in this state."
              }
            />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-muted">
                    <th className="py-2 pr-2">Requester</th>
                    <th className="py-2 pr-2">Department</th>
                    <th className="py-2 pr-2">Requested</th>
                    <th className="py-2 pr-2">Status</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {items.map((item) => (
                    <tr key={item.id} className="border-t border-line">
                      <td className="py-2 pr-2">
                        <span className="block font-medium">{item.requesterName}</span>
                        <span className="block text-xs text-muted">{item.requesterEmail}</span>
                      </td>
                      <td className="py-2 pr-2">{item.department ?? "—"}</td>
                      <td className="py-2 pr-2">{fmtDate(item.requestedAt)}</td>
                      <td className="py-2 pr-2">
                        <StatusBadge status={item.status} />
                      </td>
                      <td className="py-2">
                        <div className="flex gap-2">
                          <button className={BTN_GHOST} onClick={() => setSel(item.id)}>
                            Details
                          </button>
                          {item.status === "pending" ? (
                            <>
                              <button
                                className={BTN}
                                disabled={busy}
                                onClick={() => setDlg({ kind: "approve", id: item.id })}
                              >
                                Approve
                              </button>
                              <button
                                className={BTN_DANGER}
                                onClick={() => setDlg({ kind: "reject", id: item.id })}
                              >
                                Reject
                              </button>
                            </>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        <section className="rounded-md border border-line bg-surface p-5" aria-label="Request detail">
          {!sel ? (
            <EmptyState title="No request selected" body="Choose a request to review it." />
          ) : detailLoading && !detail ? (
            <p className="text-sm text-muted">Loading…</p>
          ) : detailError || !detail ? (
            <p className="text-sm text-danger">
              {detailError ?? "Request could not be loaded."}{" "}
              <button className="underline" onClick={() => void loadDetail(sel)}>
                Retry
              </button>
            </p>
          ) : (
            <div className="flex flex-col gap-4 text-sm">
              <div>
                <h2 className="text-base font-semibold">{detail.requesterName}</h2>
                <p className="text-muted">{detail.requesterEmail}</p>
                <p className="mt-1 text-muted">
                  {detail.designation ?? "Faculty"}
                  {detail.department ? ` · ${detail.department}` : ""} · {statusLabel(detail.profileStatus)}
                </p>
                <p className="mt-2">
                  <StatusBadge status={detail.status} />{" "}
                  <span className="text-muted">requested {fmtDate(detail.requestedAt)}</span>
                </p>
              </div>

              {detail.reason ? (
                <div>
                  <h3 className="font-medium">Faculty member&apos;s reason</h3>
                  <p className="text-muted">{detail.reason}</p>
                </div>
              ) : null}

              {detail.status !== "pending" ? (
                <div>
                  <h3 className="font-medium">Decision</h3>
                  <p className="text-muted">
                    {detail.status === "approved" ? "Approved" : "Rejected"}
                    {detail.reviewedAt ? ` · ${fmtDate(detail.reviewedAt)}` : ""}
                  </p>
                  {detail.reviewReason ? <p className="text-muted">{detail.reviewReason}</p> : null}
                </div>
              ) : null}

              <div>
                <h3 className="font-medium">Preserved verbatim on approve</h3>
                <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted">
                  <li>{detail.counts.attendanceRecords} attendance record(s)</li>
                  <li>{detail.counts.marksSheetEntries} marks-sheet entries</li>
                  <li>{detail.counts.sectionCourses} assigned course(s)</li>
                  <li>{detail.counts.routineEntries} routine entries</li>
                  <li>{detail.counts.verificationRequests} application record(s)</li>
                  <li>{detail.counts.notifications} notification(s)</li>
                </ul>
              </div>

              <div>
                <h3 className="font-medium">Removed on approve</h3>
                <ul className="mt-1 list-disc space-y-0.5 pl-5 text-muted">
                  <li>Name, email, phone and profile photo (account kept as an anonymized record)</li>
                  <li>{detail.counts.idDocuments} ID image(s) — bytes and rows</li>
                  <li>{detail.counts.sessions} live session(s)</li>
                  <li>{detail.counts.otpCodes} OTP code(s)</li>
                  {detail.counts.googleConnected ? <li>Google Classroom connection and tokens</li> : null}
                </ul>
              </div>

              {detail.status === "pending" ? (
                <div className="flex flex-wrap gap-2">
                  <button
                    className={BTN}
                    disabled={busy}
                    onClick={() => setDlg({ kind: "approve", id: detail.id })}
                  >
                    Approve — anonymize
                  </button>
                  <button
                    className={BTN_DANGER}
                    onClick={() => setDlg({ kind: "reject", id: detail.id })}
                  >
                    Reject — reactivate
                  </button>
                </div>
              ) : null}
            </div>
          )}
        </section>
      </div>

      {dlg ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
          role="dialog"
          aria-modal="true"
          aria-label={dlg.kind === "approve" ? "Confirm anonymization" : "Reject deletion request"}
        >
          <div className="w-full max-w-md rounded-md border border-line bg-surface p-5">
            <h2 className="mb-2 text-base font-semibold">
              {dlg.kind === "approve" ? "Approve — anonymize this account" : "Reject — reactivate this account"}
            </h2>
            {dlg.kind === "approve" ? (
              <p className="mb-3 text-sm text-muted">
                This is irreversible. The faculty member&apos;s name, email, phone and ID images are removed;
                the account is kept only as an anonymized record, and all teaching history (attendance, marks,
                courses, routines, audit) is preserved exactly as it is.
              </p>
            ) : (
              <p className="mb-3 text-sm text-muted">
                The account returns to active and the faculty member can sign in again. They will see your
                reason in Faculty Settings.
              </p>
            )}
            <label className="mb-3 flex flex-col gap-1 text-sm">
              <span className="font-medium">
                Reason {dlg.kind === "reject" ? "(required)" : "(optional)"}
              </span>
              <textarea
                id="deletion-decision-reason"
                className={INPUT}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                maxLength={1000}
                rows={3}
              />
            </label>
            <div className="flex gap-2">
              <button
                className={dlg.kind === "approve" ? BTN : BTN_DANGER}
                disabled={busy}
                onClick={() => void decide()}
              >
                {busy ? "Deciding…" : dlg.kind === "approve" ? "Confirm approve" : "Confirm reject"}
              </button>
              <button
                className={BTN_GHOST}
                disabled={busy}
                onClick={() => {
                  setDlg(null);
                  setReason("");
                }}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {/* Q-007: restricted identity reference resolve / revoke.
          One reference per call, purpose required, every reveal
          audited server-side. There is no list or bulk reveal. */}
      <section className="rounded-lg border border-line bg-surface p-5">
        <h2 className="text-base font-semibold">Identity references</h2>
        <p className="mt-1 text-sm text-muted">
          An approved deletion mints a restricted reference (`rir_…`) — the only handle
          for that person afterwards. Resolving one requires a purpose and is audited;
          revoking keeps the row but stops it resolving.
          {lastReference ? ` Most recent reference minted here: ${lastReference}` : ""}
        </p>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <label className="block">
            <span className="text-sm font-medium">Reference</span>
            <input
              className={INPUT}
              value={resolveRef}
              onChange={(e) => setResolveRef(e.target.value)}
              placeholder="rir_…"
              autoComplete="off"
            />
          </label>
          <label className="block">
            <span className="text-sm font-medium">Purpose (resolve) / reason (revoke)</span>
            <input
              className={INPUT}
              value={resolvePurpose}
              onChange={(e) => setResolvePurpose(e.target.value)}
              placeholder="e.g. responding to a student appeal"
            />
          </label>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <button className={BTN} disabled={resolveBusy} onClick={() => void resolveReference()}>
            {resolveBusy ? "Working…" : "Resolve reference"}
          </button>
          <button className={BTN_DANGER} disabled={resolveBusy} onClick={() => void revokeReference()}>
            {resolveBusy ? "Working…" : "Revoke reference"}
          </button>
        </div>
        {resolveResult ? (
          <p role="status" className="mt-3 text-sm">{resolveResult}</p>
        ) : null}
      </section>

      <section className="rounded-lg border border-line bg-surface p-5" aria-label="Student self-deletion grants">
        <h2 className="text-base font-semibold">Student self-deletion grants</h2>
        <p className="mt-1 text-sm text-muted">
          A student may delete their own account and sign up again up to 5 times. After the 5th
          deletion, signing up again requires an extra cycle granted here — one grant allows one
          more sign-up for that email and student ID. The grant is audited.
        </p>
        <div className="mt-3 grid gap-3 sm:grid-cols-3">
          <label className="block">
            <span className="text-sm font-medium">Student email</span>
            <input
              className={INPUT}
              value={grantEmail}
              onChange={(e) => setGrantEmail(e.target.value)}
              placeholder="student@example.com"
              autoComplete="off"
            />
          </label>
          <label className="block">
            <span className="text-sm font-medium">Student ID</span>
            <input
              className={INPUT}
              value={grantStudentId}
              onChange={(e) => setGrantStudentId(e.target.value)}
              placeholder="e.g. 232-115-310"
              autoComplete="off"
            />
          </label>
          <label className="block">
            <span className="text-sm font-medium">Reason (required)</span>
            <input
              className={INPUT}
              value={grantReason}
              onChange={(e) => setGrantReason(e.target.value)}
              placeholder="e.g. appeal approved"
            />
          </label>
        </div>
        <div className="mt-3 flex flex-wrap gap-2">
          <button className={BTN} disabled={grantBusy} onClick={() => void grantCycle()}>
            {grantBusy ? "Working…" : "Grant one extra cycle"}
          </button>
        </div>
        {grantResult ? (
          <p role="status" className="mt-3 text-sm">{grantResult}</p>
        ) : null}
      </section>
    </div>
  );
}
