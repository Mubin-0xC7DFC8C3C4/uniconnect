/**
 * Admin course assignments (Phase 2 Stage A).
 *
 * Adapted from the Faculty module's frontend/src/pages/AdminPages.tsx
 * (AdminAssignments) into UniConnect's layout (PageHeader, Tailwind,
 * sonner). The four marks maxima are REQUIRED with no defaults (module
 * assumption A1); the batch/section must already exist in UniConnect
 * (the API validates them against the academic DB).
 *
 * Stage B wires this page to /admin/assignments — see
 * hidden_files/stage-b-integration-notes.md.
 */
import { type FormEvent, useState } from "react";
import { toast } from "sonner";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { errMsg, facultyGet, facultyPost, useFacultyLoad } from "./faculty-api";

const BTN = "rounded-md bg-accent px-4 py-2 text-sm font-medium text-on-accent disabled:opacity-50";
const INPUT = "w-full rounded-md border border-line bg-bg px-3 py-2 text-sm outline-none focus:border-accent";
const LABEL = "flex flex-col gap-1 text-sm font-medium";

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday"];

export function AdminAssignmentsPage() {
  const list = useFacultyLoad(
    () =>
      facultyGet<{
        id: string;
        courseCode: string;
        courseTitle: string;
        batch: string;
        section: string;
        maximums: { assignment: string; project: string; others: string; attendance: string };
      }[]>("/admin/assignments"),
    [],
  );
  const fac = useFacultyLoad(
    () => facultyGet<{ id: string; fullName: string; department: string }[]>("/admin/faculty?status=APPROVED"),
    [],
  );
  const [slots, setSlots] = useState([{ dayOfWeek: 0, startTime: "09:00", endTime: "10:30", room: "" }]);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    setBusy(true);
    try {
      await facultyPost("/admin/assignments", { ...f, schedules: slots.filter((s) => s.room) });
      toast("Course assigned");
      await list.reload();
    } catch (err) {
      toast(errMsg(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader kicker="Admin" title="Course assignments" lede="Assign approved faculty to a course, batch and section." />
      <section className="rounded-md border border-line bg-surface p-5">
        <h2 className="mb-3 text-base font-semibold">Assign a course</h2>
        <form className="flex max-w-3xl flex-col gap-4" onSubmit={submit}>
          <label className={LABEL}>
            Faculty
            <select name="facultyProfileId" required className={INPUT}>
              {(fac.data ?? []).map((x) => (
                <option key={x.id} value={x.id}>
                  {x.fullName} — {x.department}
                </option>
              ))}
            </select>
          </label>
          <div className="grid grid-cols-2 gap-4">
            <label className={LABEL}>
              Course code
              <input name="courseCode" required className={INPUT} />
            </label>
            <label className={LABEL}>
              Course title
              <input name="courseTitle" required className={INPUT} />
            </label>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <label className={LABEL}>
              Batch ID (UniConnect)
              <input name="batchRef" required className={INPUT} />
            </label>
            <label className={LABEL}>
              Batch label
              <input name="batchLabel" required placeholder="60 Batch" className={INPUT} />
            </label>
          </div>
          <div className="grid grid-cols-2 gap-4">
            <label className={LABEL}>
              Section ID (UniConnect)
              <input name="sectionRef" required className={INPUT} />
            </label>
            <label className={LABEL}>
              Section label
              <input name="sectionLabel" required placeholder="C" className={INPUT} />
            </label>
          </div>
          <div className="grid grid-cols-4 gap-4">
            <label className={LABEL}>
              Max assignment
              <input name="maxAssignmentMarks" required inputMode="decimal" className={INPUT} />
            </label>
            <label className={LABEL}>
              Max project
              <input name="maxProjectMarks" required inputMode="decimal" className={INPUT} />
            </label>
            <label className={LABEL}>
              Max others
              <input name="maxOthersMarks" required inputMode="decimal" className={INPUT} />
            </label>
            <label className={LABEL}>
              Max attendance
              <input name="maxAttendanceMarks" required inputMode="decimal" className={INPUT} />
            </label>
          </div>
          <fieldset>
            <legend className="mb-2 text-sm font-medium">Weekly schedule</legend>
            {slots.map((s, i) => (
              <div className="mb-2 grid grid-cols-4 gap-4" key={i}>
                <label className={LABEL}>
                  Day
                  <select
                    value={s.dayOfWeek}
                    className={INPUT}
                    onChange={(e) =>
                      setSlots((x) => x.map((y, j) => (j === i ? { ...y, dayOfWeek: Number(e.target.value) } : y)))
                    }
                  >
                    {DAYS.map((d, n) => (
                      <option key={d} value={n}>
                        {d}
                      </option>
                    ))}
                  </select>
                </label>
                <label className={LABEL}>
                  Start
                  <input
                    type="time"
                    value={s.startTime}
                    className={INPUT}
                    onChange={(e) => setSlots((x) => x.map((y, j) => (j === i ? { ...y, startTime: e.target.value } : y)))}
                  />
                </label>
                <label className={LABEL}>
                  End
                  <input
                    type="time"
                    value={s.endTime}
                    className={INPUT}
                    onChange={(e) => setSlots((x) => x.map((y, j) => (j === i ? { ...y, endTime: e.target.value } : y)))}
                  />
                </label>
                <label className={LABEL}>
                  Room
                  <input
                    value={s.room}
                    className={INPUT}
                    onChange={(e) => setSlots((x) => x.map((y, j) => (j === i ? { ...y, room: e.target.value } : y)))}
                  />
                </label>
              </div>
            ))}
            <button
              type="button"
              className="rounded-md border border-line px-3 py-1 text-sm"
              onClick={() => setSlots((x) => [...x, { dayOfWeek: 0, startTime: "09:00", endTime: "10:30", room: "" }])}
            >
              + Add slot
            </button>
          </fieldset>
          <div>
            <button className={BTN} disabled={busy}>
              {busy ? "Saving…" : "Assign course"}
            </button>
          </div>
        </form>
      </section>
      <section className="rounded-md border border-line bg-surface p-5">
        <h2 className="mb-3 text-base font-semibold">Existing assignments</h2>
        {list.loading && !list.data ? (
          <p className="text-sm text-muted">Loading…</p>
        ) : !list.data || list.data.length === 0 ? (
          <EmptyState title="No assignments yet" body="" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-muted">
                  <th className="py-2 pr-2">Course</th>
                  <th className="py-2 pr-2">Batch / Section</th>
                  <th className="py-2 text-right">Max A / P / O / Att</th>
                </tr>
              </thead>
              <tbody>
                {list.data.map((c) => (
                  <tr key={c.id} className="border-t border-line">
                    <td className="py-2 pr-2">
                      {c.courseCode} {c.courseTitle}
                    </td>
                    <td className="py-2 pr-2">
                      {c.batch} / {c.section}
                    </td>
                    <td className="py-2 text-right">
                      {c.maximums.assignment} / {c.maximums.project} / {c.maximums.others} / {c.maximums.attendance}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}

export default AdminAssignmentsPage;
