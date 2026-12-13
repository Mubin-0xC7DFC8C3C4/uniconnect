/**
 * Admin faculty approval (Phase 2 Stage A).
 *
 * Adapted from the Faculty module's frontend/src/pages/AdminPages.tsx
 * (AdminFaculty) into UniConnect's layout (PageHeader, Tailwind, sonner).
 * A rejected faculty profile is FINAL (module assumption A9 — the
 * applicant must re-apply with a new account); suspension can be lifted
 * by re-approving.
 *
 * Stage B wires this page to /admin/faculty — see
 * hidden_files/stage-b-integration-notes.md.
 */
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { errMsg, facultyGet, facultyPost, fmtDate, useFacultyLoad } from "./faculty-api";

const BTN = "rounded-md bg-accent px-4 py-2 text-sm font-medium text-on-accent disabled:opacity-50";
const BTN_GHOST = "rounded-md border border-line px-4 py-2 text-sm font-medium disabled:opacity-50";
const BTN_DANGER = "rounded-md bg-danger px-4 py-2 text-sm font-medium text-on-danger disabled:opacity-50";
const INPUT = "w-full rounded-md border border-line bg-bg px-3 py-2 text-sm outline-none focus:border-accent";

interface FacultyRow {
  id: string;
  fullName: string;
  email: string;
  designation: string;
  department: string;
  phone: string | null;
  approvalStatus: string;
  createdAt: string;
  /** Routine short form derived from the name initials (admin-editable at approval); null when not derivable/set. */
  shortForm: string | null;
  /** Other approved faculty holding the same short form (>0 = duplicate: neither claims routine classes until the admin edits one). */
  shortFormSharedBy: number;
}

const STATUSES = ["PENDING", "APPROVED", "REJECTED", "SUSPENDED"];

export function AdminFacultyPage() {
  const [status, setStatus] = useState("PENDING");
  const list = useFacultyLoad(() => facultyGet<FacultyRow[]>(`/admin/faculty?status=${status}`), [status]);
  const [sel, setSel] = useState<string | null>(null);
  const detail = useFacultyLoad(
    () =>
      sel
        ? facultyGet<{
            profile: FacultyRow;
            hostProfile: { id: string; shortForm: string | null; departmentId: string | null; approvalStatus: string } | null;
            history: { fromStatus: string | null; toStatus: string; actorUserId: string; reason: string | null; at: string }[];
          }>(`/admin/faculty/${sel}`)
        : Promise.resolve(null),
    [sel],
  );
  const [dlg, setDlg] = useState<null | { kind: "reject" | "suspend"; id: string }>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  // Last resend-activation outcome, shown in the detail panel so the
  // result is visible after the toast disappears (it otherwise lives
  // only in `audit_logs` as FACULTY_ACTIVATION_LINK_RESENT).
  const [resendNote, setResendNote] = useState<{ id: string; text: string } | null>(null);
  // The faculty short form (2–4 letters, optional trailing digit,
  // e.g. SAS) sent with an approval for the host profile — routine
  // matching keys faculty by it. It is derived from the faculty
  // member's name initials at registration (owner directive
  // 2026-12-12); the admin edits it here only to fix a mismatch with
  // the routine or a duplicate.
  const [shortForm, setShortForm] = useState("");
  const [shortFormError, setShortFormError] = useState("");

  // Prefill the approval short-form box with the derived value, so
  // approving as-is confirms it. Prefilled once per selected
  // profile, so the admin's own edits are never clobbered by a
  // detail reload.
  const lastPrefilledProfileId = useRef<string | null>(null);
  useEffect(() => {
    const profile = detail.data?.profile;
    if (!profile || profile.approvalStatus !== "PENDING") return;
    if (lastPrefilledProfileId.current === profile.id) return;
    lastPrefilledProfileId.current = profile.id;
    setShortForm(profile.shortForm ?? "");
  }, [detail.data]);

  async function decide(id: string, action: "approve" | "reject" | "suspend", r?: string, opts?: { shortForm?: string }) {
    if (action === "approve" && opts?.shortForm !== undefined) {
      const value = opts.shortForm.trim().toUpperCase();
      if (value !== "" && !/^[A-Za-z]{2,4}\d?$/.test(value)) {
        setShortFormError("Short form must be 2–4 letters with an optional trailing digit (for example SAS).");
        return;
      }
      setShortFormError("");
    }
    setBusy(true);
    try {
      const res = await facultyPost<{ emailSent?: boolean; hostProfileId?: string | null; departmentUnmapped?: boolean; shortForm?: string | null; shortFormSharedBy?: number }>(`/admin/faculty/${id}/${action}`, { reason: r, shortForm: opts?.shortForm });
      toast(
        action === "approve"
          ? res.shortForm && (res.shortFormSharedBy ?? 0) > 0
            ? `Approved — but short form ${res.shortForm} is also held by ${res.shortFormSharedBy} other approved faculty. Neither will claim the routine classes until you edit one.`
            : res.emailSent
            ? res.departmentUnmapped
              ? "Approved — email sent. The department could not be matched, so the faculty record needs admin review."
              : "Approved — email sent"
            : "Approved — email could not be sent"
          : `Faculty ${action}ed`,
      );
      setDlg(null);
      setReason("");
      setShortForm("");
      await list.reload();
      if (sel === id) await detail.reload();
    } catch (e) {
      toast(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  /**
   * Re-issue the activation link for an APPROVED-but-unverified
   * faculty member (`POST /admin/faculty/:id/resend-activation`,
   * admin-only, audited as FACULTY_ACTIVATION_LINK_RESENT). The
   * endpoint returns 409 for non-APPROVED profiles and
   * `{ alreadyActive: true, emailSent: false }` when the member can
   * already sign in — no email is sent in that case.
   */
  async function resendActivation(id: string, email: string) {
    setBusy(true);
    try {
      const res = await facultyPost<{
        profileId: string;
        emailSent: boolean;
        alreadyActive?: boolean;
        error?: string;
      }>(`/admin/faculty/${id}/resend-activation`, {});
      const text = res.alreadyActive
        ? "Already active — no email sent. The faculty member can already sign in."
        : res.emailSent
          ? `Activation link resent — email sent to ${email}.`
          : res.error
            ? `Activation link could not be sent: ${res.error}`
            : "Activation link could not be sent.";
      toast(text);
      setResendNote({ id, text });
      await list.reload();
      if (sel === id) await detail.reload();
    } catch (e) {
      toast(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader kicker="Admin" title="Faculty approval" lede="Review faculty registrations and manage approval status." />
      <div className="flex flex-wrap gap-2" role="tablist" aria-label="Status filter">
        {STATUSES.map((s) => (
          <button
            key={s}
            role="tab"
            aria-selected={status === s}
            className={status === s ? BTN : BTN_GHOST}
            onClick={() => {
              setStatus(s);
              setSel(null);
            }}
          >
            {s[0] + s.slice(1).toLowerCase()}
          </button>
        ))}
      </div>
      <div className="grid gap-6 lg:grid-cols-[1.6fr_1fr]">
        <section className="rounded-md border border-line bg-surface p-5">
          {list.loading && !list.data ? (
            <p className="text-sm text-muted">Loading…</p>
          ) : list.error ? (
            <p className="text-sm text-danger">
              {list.error}{" "}
              <button className="underline" onClick={() => void list.reload()}>
                Retry
              </button>
            </p>
          ) : !list.data || list.data.length === 0 ? (
            <EmptyState title={`No ${status.toLowerCase()} faculty`} body="" />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-muted">
                    <th className="py-2 pr-2">Name</th>
                    <th className="py-2 pr-2">Email</th>
                    <th className="py-2 pr-2">Department</th>
                    <th className="py-2 pr-2">Short form</th>
                    <th className="py-2 pr-2">Applied</th>
                    <th className="py-2 pr-2">Status</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {list.data.map((f) => (
                    <tr key={f.id} className="border-t border-line">
                      <td className="py-2 pr-2">{f.fullName}</td>
                      <td className="py-2 pr-2">{f.email}</td>
                      <td className="py-2 pr-2">{f.department}</td>
                      <td className="py-2 pr-2">
                        {f.shortForm ?? "—"}
                        {f.shortForm && f.shortFormSharedBy > 0 ? (
                          <span className="ml-2 rounded-md border border-line bg-bg px-2 py-0.5 text-xs font-medium text-danger">
                            Duplicate — shared with {f.shortFormSharedBy} approved{" "}
                            {f.shortFormSharedBy === 1 ? "faculty member" : "faculty members"}
                          </span>
                        ) : null}
                      </td>
                      <td className="py-2 pr-2">{fmtDate(f.createdAt)}</td>
                      <td className="py-2 pr-2">{f.approvalStatus}</td>
                      <td className="py-2">
                        <div className="flex gap-2">
                          <button className={BTN_GHOST} onClick={() => setSel(f.id)}>
                            Details
                          </button>
                          {f.approvalStatus === "PENDING" ? (
                            <>
                              <button className={BTN} disabled={busy} onClick={() => decide(f.id, "approve")}>
                                Approve
                              </button>
                              <button className={BTN_DANGER} onClick={() => setDlg({ kind: "reject", id: f.id })}>
                                Reject
                              </button>
                            </>
                          ) : null}
                          {f.approvalStatus === "APPROVED" ? (
                            <>
                              <button className={BTN_GHOST} disabled={busy} onClick={() => void resendActivation(f.id, f.email)}>
                                Resend activation link
                              </button>
                              <button className={BTN_DANGER} onClick={() => setDlg({ kind: "suspend", id: f.id })}>
                                Suspend
                              </button>
                            </>
                          ) : null}
                          {f.approvalStatus === "SUSPENDED" ? (
                            <button className={BTN} disabled={busy} onClick={() => decide(f.id, "approve")}>
                              Reinstate
                            </button>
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
        <section className="rounded-md border border-line bg-surface p-5">
          <h2 className="mb-3 text-base font-semibold">Profile & history</h2>
          {!sel ? (
            <EmptyState title="Select “Details” on a row" body="" />
          ) : detail.loading && !detail.data ? (
            <p className="text-sm text-muted">Loading…</p>
          ) : detail.data ? (
            <>
              <dl className="mb-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                <dt className="text-muted">Name</dt>
                <dd>{detail.data.profile.fullName}</dd>
                <dt className="text-muted">Email</dt>
                <dd>{detail.data.profile.email}</dd>
                <dt className="text-muted">Designation</dt>
                <dd>{detail.data.profile.designation}</dd>
                <dt className="text-muted">Department</dt>
                <dd>{detail.data.profile.department}</dd>
                <dt className="text-muted">Phone</dt>
                <dd>{detail.data.profile.phone ?? "—"}</dd>
                <dt className="text-muted">Status</dt>
                <dd>{detail.data.profile.approvalStatus}</dd>
                {/* The short form derived from the name initials,
                    shown next to the assigned host value so the admin
                    can confirm or correct it in the approval box
                    below. */}
                <dt className="text-muted">Short form (derived from name)</dt>
                <dd>
                  {detail.data.profile.shortForm ?? "—"}
                  {detail.data.profile.shortForm &&
                  detail.data.profile.shortFormSharedBy > 0 ? (
                    <span className="ml-2 rounded-md border border-line bg-bg px-2 py-0.5 text-xs font-medium text-danger">
                      Duplicate — shared with{" "}
                      {detail.data.profile.shortFormSharedBy} approved{" "}
                      {detail.data.profile.shortFormSharedBy === 1
                        ? "faculty member"
                        : "faculty members"}
                      ; neither claims the routine classes until one is edited
                    </span>
                  ) : null}
                </dd>
                {/* Phase 2a (A3/D-1): the host profile's assigned short
                    form, when one exists. */}
                <dt className="text-muted">Short form</dt>
                <dd>{detail.data.hostProfile?.shortForm ?? "—"}</dd>
              </dl>
              {detail.data.profile.approvalStatus === "PENDING" ? (
                <div className="mb-4">
                  <label className="mb-3 block text-sm font-medium">
                    Short form (optional, for the routine)
                    <input
                      value={shortForm}
                      onChange={(e) => setShortForm(e.target.value)}
                      maxLength={5}
                      placeholder="e.g. SAS"
                      className={INPUT}
                    />
                  </label>
                  <p className="mb-3 text-sm text-muted">
                    Derived from the faculty member's name initials.
                    Routine matching keys faculty by this code — edit
                    it only if it does not match the routine or another
                    approved faculty member already holds it.
                  </p>
                  {shortFormError ? (
                    <p className="mb-3 text-sm text-danger">{shortFormError}</p>
                  ) : null}
                  <button
                    className={BTN}
                    disabled={busy}
                    onClick={() => decide(detail.data!.profile.id, "approve", undefined, { shortForm })}
                  >
                    Approve with this short form
                  </button>
                </div>
              ) : null}
              <h3 className="mb-2 font-semibold">History</h3>
              {resendNote && sel === resendNote.id ? (
                <p className="mb-3 rounded-md border border-line bg-bg px-3 py-2 text-sm">{resendNote.text}</p>
              ) : null}
              <ol className="flex flex-col gap-2 text-sm">
                {detail.data.history.map((h, i) => (
                  <li key={i}>
                    <strong>{h.fromStatus ? `${h.fromStatus} → ${h.toStatus}` : h.toStatus}</strong>
                    <span className="text-muted"> {fmtDate(h.at)}</span>
                    {h.reason ? <div>{h.reason}</div> : null}
                  </li>
                ))}
              </ol>
            </>
          ) : null}
        </section>
      </div>
      {dlg ? (
        <section className="rounded-md border border-line bg-surface p-5" role="dialog" aria-label={dlg.kind === "reject" ? "Reject application" : "Suspend faculty"}>
          <h2 className="mb-2 text-base font-semibold">{dlg.kind === "reject" ? "Reject application" : "Suspend faculty"}</h2>
          {dlg.kind === "reject" ? (
            <p className="mb-3 text-sm text-muted">
              Rejection is final — the applicant must re-apply with a new account.
            </p>
          ) : null}
          <label className="mb-3 block text-sm font-medium">
            Reason (required, kept in history)
            <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} className={INPUT} />
          </label>
          <div className="flex gap-2">
            <button className={BTN_GHOST} onClick={() => setDlg(null)}>
              Cancel
            </button>
            <button
              className={BTN_DANGER}
              disabled={busy || reason.trim().length < 3}
              onClick={() => decide(dlg.id, dlg.kind, reason)}
            >
              {dlg.kind === "reject" ? "Reject" : "Suspend"}
            </button>
          </div>
        </section>
      ) : null}
    </div>
  );
}

export default AdminFacultyPage;
