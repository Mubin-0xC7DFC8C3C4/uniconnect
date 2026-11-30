/**
 * Admin submitted marks sheets (Phase 2 Stage A).
 *
 * Adapted from the Faculty module's frontend/src/pages/AdminPages.tsx
 * (AdminMarks) into UniConnect's layout (PageHeader, Tailwind, sonner).
 * Admins see only sheets submitted at least once (module assumption
 * A13 — drafts are 404). Returning a sheet requires a reason (5–1000
 * chars, A5) and unlocks it for the faculty member.
 *
 * Stage B wires this page to /admin/marks-sheets — see
 * hidden_files/stage-b-integration-notes.md.
 */
import { useState } from "react";
import { toast } from "sonner";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { errMsg, facultyDownload, facultyGet, facultyPost, fmtDate, useFacultyLoad } from "./faculty-api";

const BTN = "rounded-md bg-accent px-4 py-2 text-sm font-medium text-on-accent disabled:opacity-50";
const BTN_GHOST = "rounded-md border border-line px-4 py-2 text-sm font-medium disabled:opacity-50";
const BTN_DANGER = "rounded-md bg-danger px-4 py-2 text-sm font-medium text-white disabled:opacity-50";
const INPUT = "w-full rounded-md border border-line bg-bg px-3 py-2 text-sm outline-none focus:border-accent";
const LABEL = "flex flex-col gap-1 text-sm font-medium";

interface SheetRow {
  sheetId: string;
  courseCode: string;
  courseTitle: string;
  batch: string;
  section: string;
  facultyName: string;
  department: string;
  studentCount: number;
  submittedAt: string | null;
  status: string;
}

export function AdminMarksPage() {
  const [f, setF] = useState<Record<string, string>>({ status: "SUBMITTED_TO_ADMIN" });
  const qs = new URLSearchParams(Object.entries(f).filter(([, v]) => v)).toString();
  const list = useFacultyLoad(() => facultyGet<SheetRow[]>(`/admin/marks-sheets?${qs}`), [qs]);
  const [sel, setSel] = useState<string | null>(null);
  const detail = useFacultyLoad(
    () =>
      sel
        ? facultyGet<{
            course: { courseCode: string; batch: string; section: string };
            sheet: { status: string };
            entries: { studentRef: string; studentId: string; studentName: string; assignment: string | null; project: string | null; others: string | null; attendance: string | null; total: string }[];
            history: { action: string; actorUserId: string; reason: string | null; at: string }[];
          }>(`/admin/marks-sheets/${sel}`)
        : Promise.resolve(null),
    [sel],
  );
  const [dlg, setDlg] = useState<null | "return" | "reopen">(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const d = detail.data;
  const set = (k: string) => (e: { target: { value: string } }) => setF((x) => ({ ...x, [k]: e.target.value }));

  async function ret() {
    setBusy(true);
    try {
      if (dlg === "reopen") {
        await facultyPost(`/admin/marks-sheets/${sel}/reopen`, { reason });
        toast("Reopened for correction");
      } else {
        await facultyPost(`/admin/marks-sheets/${sel}/return`, { reason });
        toast("Returned to faculty for correction");
      }
      setDlg(null);
      setReason("");
      await Promise.all([list.reload(), detail.reload()]);
    } catch (e) {
      toast(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  async function approve() {
    setBusy(true);
    try {
      await facultyPost(`/admin/marks-sheets/${sel}/approve`, {});
      toast("Marks sheet approved — the faculty member has been notified");
      await Promise.all([list.reload(), detail.reload()]);
    } catch (e) {
      toast(errMsg(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader kicker="Admin" title="Submitted marks sheets" lede="Review marks sheets submitted by faculty." />
      <section className="flex flex-wrap gap-4 rounded-md border border-line bg-surface p-5">
        <label className={LABEL}>
          Status
          <select value={f.status} onChange={set("status")} className={INPUT}>
            <option value="SUBMITTED_TO_ADMIN">Submitted</option>
            <option value="RETURNED_FOR_CORRECTION">Returned for correction</option>
            <option value="APPROVED">Approved</option>
            <option value="ALL">All</option>
          </select>
        </label>
        <label className={LABEL}>
          Department
          <input value={f.department ?? ""} onChange={set("department")} placeholder="e.g. CSE" className={INPUT} />
        </label>
        <label className={LABEL}>
          Course code
          <input value={f.courseCode ?? ""} onChange={set("courseCode")} placeholder="e.g. CSE 421" className={INPUT} />
        </label>
        <label className={LABEL}>
          Batch ID
          <input value={f.batchRef ?? ""} onChange={set("batchRef")} className={INPUT} />
        </label>
        <label className={LABEL}>
          Section ID
          <input value={f.sectionRef ?? ""} onChange={set("sectionRef")} className={INPUT} />
        </label>
        <label className={LABEL}>
          Faculty profile ID
          <input value={f.facultyProfileId ?? ""} onChange={set("facultyProfileId")} className={INPUT} />
        </label>
      </section>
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
          <EmptyState title="No marks sheets match" body="" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-muted">
                  <th className="py-2 pr-2">Course</th>
                  <th className="py-2 pr-2">Batch / Section</th>
                  <th className="py-2 pr-2">Faculty</th>
                  <th className="py-2 pr-2">Department</th>
                  <th className="py-2 text-right">Students</th>
                  <th className="py-2 pr-2">Submitted</th>
                  <th className="py-2 pr-2">Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {list.data.map((r) => (
                  <tr key={r.sheetId} className="border-t border-line">
                    <td className="py-2 pr-2">
                      {r.courseCode} <small className="text-muted">{r.courseTitle}</small>
                    </td>
                    <td className="py-2 pr-2">
                      {r.batch} / {r.section}
                    </td>
                    <td className="py-2 pr-2">{r.facultyName}</td>
                    <td className="py-2 pr-2">{r.department}</td>
                    <td className="py-2 text-right">{r.studentCount}</td>
                    <td className="py-2 pr-2">{fmtDate(r.submittedAt)}</td>
                    <td className="py-2 pr-2">{r.status}</td>
                    <td className="py-2">
                      <div className="flex gap-2">
                        <button className={BTN_GHOST} onClick={() => setSel(r.sheetId)}>
                          View
                        </button>
                        <button
                          className={BTN_GHOST}
                          onClick={() => facultyDownload(`/admin/marks-sheets/${r.sheetId}/csv`, "marks.csv").catch((e) => toast(errMsg(e)))}
                        >
                          CSV
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {sel ? (
        <section className="rounded-md border border-line bg-surface p-5">
          <div className="mb-3 flex flex-wrap items-center gap-3">
            <h2 className="text-base font-semibold">
              {d ? `${d.course.courseCode} — ${d.course.batch} / ${d.course.section}` : "Marks sheet"}
            </h2>
            {d ? <span className="text-sm text-muted">{d.sheet.status}</span> : null}
            {d?.sheet.status === "SUBMITTED_TO_ADMIN" ? (
              <>
                <button className={BTN} disabled={busy} onClick={() => void approve()}>
                  Approve
                </button>
                <button className={BTN_DANGER} onClick={() => setDlg("return")}>
                  Return for correction…
                </button>
              </>
            ) : null}
            {d?.sheet.status === "APPROVED" ? (
              <button className={BTN_DANGER} onClick={() => setDlg("reopen")}>
                Reopen for correction…
              </button>
            ) : null}
            <button className={BTN_GHOST} onClick={() => setSel(null)}>
              Close
            </button>
          </div>
          {detail.loading && !d ? (
            <p className="text-sm text-muted">Loading…</p>
          ) : d ? (
            <>
              <div className="mb-4 overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-muted">
                      <th className="py-2 pr-2">Student ID</th>
                      <th className="py-2 pr-2">Student Name</th>
                      <th className="py-2 text-right">Assignment</th>
                      <th className="py-2 text-right">Project</th>
                      <th className="py-2 text-right">Others</th>
                      <th className="py-2 text-right">Attendance (Auto)</th>
                      <th className="py-2 text-right">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.entries.map((e) => (
                      <tr key={e.studentRef} className="border-t border-line">
                        <td className="py-2 pr-2">{e.studentId}</td>
                        <td className="py-2 pr-2">{e.studentName}</td>
                        <td className="py-2 text-right">{e.assignment ?? "—"}</td>
                        <td className="py-2 text-right">{e.project ?? "—"}</td>
                        <td className="py-2 text-right">{e.others ?? "—"}</td>
                        <td className="py-2 text-right">{e.attendance ?? "—"}</td>
                        <td className="py-2 text-right">
                          <strong>{e.total}</strong>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <h3 className="mb-2 font-semibold">Submission history</h3>
              <ol className="flex flex-col gap-2 text-sm">
                {d.history.map((h, i) => (
                  <li key={i}>
                    <strong>
                      {h.action === "SUBMITTED"
                        ? "Submitted by faculty"
                        : h.action === "APPROVED"
                          ? "Approved by Admin"
                          : h.action === "REOPENED"
                            ? "Reopened for correction"
                            : "Returned for correction"}
                    </strong>
                    <span className="text-muted"> {fmtDate(h.at)}</span>
                    {h.reason ? <div>{h.reason}</div> : null}
                  </li>
                ))}
              </ol>
            </>
          ) : null}
          {dlg ? (
            <section className="mt-4 rounded-md border border-line p-4" role="dialog" aria-label={dlg === "reopen" ? "Reopen sheet for correction" : "Return sheet for correction"}>
              <h3 className="mb-2 font-semibold">{dlg === "reopen" ? "Reopen approved sheet for correction" : "Return sheet for correction"}</h3>
              <p className="mb-3 text-sm text-muted">
                {dlg === "reopen"
                  ? "The approved sheet becomes editable by the faculty member again. This is recorded in the history as a reopen."
                  : "The faculty member will be able to edit and resubmit. This is recorded in the history."}
              </p>
              <label className="mb-3 block text-sm font-medium">
                Reason (required)
                <textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} className={INPUT} />
              </label>
              <div className="flex gap-2">
                <button className={BTN_GHOST} onClick={() => setDlg(null)}>
                  Cancel
                </button>
                <button className={BTN_DANGER} disabled={busy || reason.trim().length < 5} onClick={ret}>
                  {dlg === "reopen" ? "Reopen sheet" : "Return to faculty"}
                </button>
              </div>
            </section>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}

export default AdminMarksPage;
