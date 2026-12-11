import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { EmptyState } from "@/components/empty-state";
import {
  deleteAcademicRecord,
  fetchAcademicRecords,
  fetchAdminPolicies,
  saveAcademicRecord,
  setAdminPolicy,
  type AcademicKind,
} from "@/lib/admin/control-center";
import { displaySessionStatus, normalizeSessionStatus } from "@/lib/admin/session-status";
import { policyLabel } from "@/lib/admin/audit-labels";

/** A value that looks like a database UUID is never shown in the panel. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Plain-language label for a record field name (`batch_no` → "Batch no"). */
function fieldLabel(key: string): string {
  const cleaned = key.replace(/_/g, " ").trim().toLowerCase();
  return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : key;
}

const KINDS: { kind: AcademicKind; label: string }[] = [
  { kind: "department", label: "Departments" },
  { kind: "program", label: "Programs" },
  { kind: "batch", label: "Batches" },
  { kind: "section", label: "Sections" },
  { kind: "session", label: "Sessions" },
  { kind: "semester", label: "Semesters" },
  { kind: "course", label: "Courses" },
  { kind: "offering", label: "Offerings" },
  { kind: "enrollment", label: "Enrolments" },
  { kind: "policy", label: "Policies" },
];

/** Fields shown in the create/edit form per kind (subset of the columns). */
const FORM_FIELDS: Record<AcademicKind, { key: string; label: string; type: "text" | "number" }[]> = {
  department: [
    { key: "name", label: "Name", type: "text" },
    { key: "code", label: "Code", type: "text" },
  ],
  program: [
    { key: "department_id", label: "Department ID", type: "text" },
    { key: "name", label: "Name", type: "text" },
    { key: "code", label: "Code", type: "text" },
    { key: "degree", label: "Degree", type: "text" },
    { key: "duration_years", label: "Duration (years)", type: "number" },
  ],
  batch: [
    { key: "program_id", label: "Program ID", type: "text" },
    { key: "batch_no", label: "Batch no.", type: "number" },
    { key: "name", label: "Name", type: "text" },
    { key: "academic_year", label: "Academic year", type: "text" },
    { key: "status", label: "Status (active/completed)", type: "text" },
  ],
  section: [
    { key: "batch_id", label: "Batch ID", type: "text" },
    { key: "name", label: "Name", type: "text" },
    { key: "capacity", label: "Capacity", type: "number" },
  ],
  session: [
    { key: "name", label: "Name", type: "text" },
    { key: "term", label: "Term (Autumn/Spring/Summer)", type: "text" },
    { key: "year", label: "Year", type: "number" },
    { key: "start_date", label: "Start date", type: "text" },
    { key: "end_date", label: "End date", type: "text" },
    { key: "status", label: "Status (draft/upcoming/active/closed)", type: "text" },
  ],
  semester: [
    { key: "academic_session_id", label: "Academic session ID", type: "text" },
    { key: "name", label: "Name", type: "text" },
    { key: "year_no", label: "Year no.", type: "number" },
    { key: "term_no", label: "Term no.", type: "number" },
  ],
  course: [
    { key: "code", label: "Code", type: "text" },
    { key: "title", label: "Title", type: "text" },
    { key: "short_form", label: "Short form (routine key)", type: "text" },
    { key: "credit", label: "Credit", type: "number" },
    { key: "type", label: "Type (theory/lab/project)", type: "text" },
    { key: "department_id", label: "Department ID", type: "text" },
  ],
  offering: [
    { key: "course_id", label: "Course ID", type: "text" },
    { key: "academic_session_id", label: "Academic session ID", type: "text" },
    { key: "semester_id", label: "Semester ID", type: "text" },
    { key: "batch_id", label: "Batch ID", type: "text" },
    { key: "section_id", label: "Section ID", type: "text" },
    { key: "faculty_profile_id", label: "Faculty profile ID", type: "text" },
    { key: "room", label: "Room", type: "text" },
    { key: "status", label: "Status", type: "text" },
  ],
  enrollment: [
    { key: "student_user_id", label: "Student user ID", type: "text" },
    { key: "course_offering_id", label: "Course offering ID", type: "text" },
    { key: "batch_id", label: "Batch ID", type: "text" },
    { key: "section_id", label: "Section ID", type: "text" },
    { key: "status", label: "Status (enrolled/dropped/completed)", type: "text" },
  ],
  policy: [],
};

function displayValue(v: unknown): string {
  if (v === null || v === undefined) return "—";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/**
 * Academic management (Phase 2 Stage B): real CRUD against the 0014
 * tables. Sessions, semesters and batches are historical and can never
 * be deleted; every create/update/delete is audited. Grading policies
 * live on the Policies tab — the grading scale, pass mark and retake
 * policy are configured by the Admin here, never invented by the app.
 */
export function AdminAcademic() {
  const [kind, setKind] = useState<AcademicKind>("department");
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<Record<string, unknown>[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Record<string, unknown> | null>(null);
  const [form, setForm] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const [policies, setPolicies] = useState<{ key: string; value: unknown }[]>([]);
  const [policiesMissing, setPoliciesMissing] = useState<string[]>([]);
  const [policyDrafts, setPolicyDrafts] = useState<Record<string, string>>({});
  const [policySaving, setPolicySaving] = useState<string | null>(null);

  const load = useCallback(async (k: AcademicKind, q: string) => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchAcademicRecords(k, q);
      setItems(res.items);
      setTotal(res.total);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load records.");
    } finally {
      setLoading(false);
    }
  }, []);

  const loadPolicies = useCallback(async () => {
    try {
      const res = await fetchAdminPolicies();
      setPolicies(res.policies);
      setPoliciesMissing(res.missing);
      const drafts: Record<string, string> = {};
      for (const p of res.policies) {
        drafts[p.key] = JSON.stringify(p.value, null, 2);
      }
      setPolicyDrafts(drafts);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load policies.");
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => void load(kind, query), 300);
    return () => clearTimeout(timer);
  }, [kind, query, load]);

  useEffect(() => {
    if (kind === "policy") void loadPolicies();
  }, [kind, loadPolicies]);

  function openCreate() {
    setEditing({});
    setForm({});
  }

  // Record IDs are the foreign keys the create/edit forms ask for
  // (Department ID, Program ID, Batch ID, …). They were never shown
  // anywhere, so a linked record could not be created from this UI.
  // Copying the ID here makes those fields usable.
  async function copyId(id: string) {
    try {
      await navigator.clipboard.writeText(id);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = id;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    setCopiedId(id);
    toast.success("Record ID copied — paste it into the linked record's ID field.");
    window.setTimeout(() => setCopiedId((c) => (c === id ? null : c)), 2000);
  }

  function openEdit(item: Record<string, unknown>) {
    setEditing(item);
    const f: Record<string, string> = {};
    for (const field of FORM_FIELDS[kind]) {
      const v = item[field.key];
      // The session status is stored lowercase ("draft") but shown in
      // readable form ("Draft"); handleSave normalises it back. A
      // missing status stays empty (skipped on save), never "—".
      f[field.key] =
        kind === "session" && field.key === "status"
          ? v === null || v === undefined
            ? ""
            : displaySessionStatus(String(v))
          : v === null || v === undefined
            ? ""
            : typeof v === "object"
              ? JSON.stringify(v)
              : String(v);
    }
    setForm(f);
  }

  async function handleSave() {
    setSaving(true);
    try {
      const fields: Record<string, unknown> = {};
      for (const field of FORM_FIELDS[kind]) {
        const raw = (form[field.key] ?? "").trim();
        if (raw === "") continue;
        // The session status is shown in readable form ("Draft") but
        // stored lowercase ("draft") — normalise it back here.
        fields[field.key] =
          kind === "session" && field.key === "status"
            ? normalizeSessionStatus(raw)
            : field.type === "number"
              ? Number(raw)
              : raw;
      }
      const id = editing && typeof editing.id === "string" ? editing.id : null;
      await saveAcademicRecord(kind, fields, id);
      toast.success(id ? "Record updated." : "Record created.");
      setEditing(null);
      void load(kind, query);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Save failed.");
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete(id: string) {
    setDeletingId(id);
    try {
      await deleteAcademicRecord(kind, id);
      toast.success("Record deleted.");
      void load(kind, query);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Delete failed.");
    } finally {
      setDeletingId(null);
    }
  }

  async function handlePolicySave(key: string) {
    const raw = policyDrafts[key] ?? "";
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      toast.error("Policy value must be valid JSON.");
      return;
    }
    setPolicySaving(key);
    try {
      await setAdminPolicy(key, parsed);
      toast.success(`Policy ${key} saved.`);
      void loadPolicies();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Policy save failed.");
    } finally {
      setPolicySaving(null);
    }
  }

  const policyHelp: Record<string, string> = {
    grading_scale:
      'Example: {"scale":[{"grade":"A+","point":4},{"grade":"F","point":0}],"passing_grades":["A+","A","A-","B+","B","B-","C+","C","D"],"retake":"latest","max_point":4}. The scale, passing grades and retake rule come from the university — the app never invents them.',
    pass_mark: 'Example: {"minimum_grade":"D"}. The minimum passing grade, as set by the university.',
    retake_policy: 'Example: {"mode":"latest"}. How a retake counts toward the CGPA — "latest" or "best" — as set by the university.',
  };

  return (
    <div className="space-y-6">
      <div>
        <h2 className="type-xl font-semibold text-fg">Academic Management</h2>
        <p className="type-sm text-muted">
          Departments, programs, batches, sections, sessions, semesters,
          courses, offerings, enrolments and grading policies — all real
          records. Sessions, semesters and batches are historical and are
          never deleted.
        </p>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {KINDS.map((k) => (
          <button
            key={k.kind}
            type="button"
            onClick={() => { setKind(k.kind); setQuery(""); }}
            className={`rounded-full border px-3 py-1.5 text-xs font-medium transition-ui ${
              kind === k.kind ? "border-fg bg-fg text-bg" : "border-line bg-surface text-muted hover:text-fg"
            }`}
          >
            {k.label}
          </button>
        ))}
      </div>

      {kind === "policy" ? (
        <div className="space-y-6">
          {policiesMissing.length > 0 ? (
            <div className="rounded-xl border border-amber-500/30 bg-amber-50 p-4 text-sm text-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
              CGPA finalisation is blocked until all three policies are configured. Missing: {policiesMissing.join(", ")}.
            </div>
          ) : (
            <p className="type-sm text-muted">All three grading policies are configured — CGPA finalisation is unblocked.</p>
          )}
          {["grading_scale", "pass_mark", "retake_policy"].map((key) => (
            <section key={key} className="rounded-xl border border-line bg-surface p-5">
              <h3 className="type-sm font-medium text-fg">{policyLabel(key)}</h3>
              <p className="mt-1 type-xs text-muted">{policyHelp[key]}</p>
              <textarea
                value={policyDrafts[key] ?? (policies.find((p) => p.key === key) ? JSON.stringify(policies.find((p) => p.key === key)?.value, null, 2) : "")}
                onChange={(e) => setPolicyDrafts((d) => ({ ...d, [key]: e.target.value }))}
                rows={8}
                spellCheck={false}
                className="mt-3 w-full rounded-lg border border-line bg-bg px-3 py-2 font-mono text-xs text-fg focus:border-fg focus:outline-none"
                placeholder={policyHelp[key]}
              />
              <div className="mt-3 flex items-center gap-3">
                <Button className="h-9 px-3.5 text-xs" disabled={policySaving === key} onClick={() => void handlePolicySave(key)}>
                  {policySaving === key ? "Saving…" : "Save policy"}
                </Button>
                {!policiesMissing.includes(key) ? <span className="type-xs text-muted">Configured</span> : <span className="type-xs text-danger">Not configured</span>}
              </div>
            </section>
          ))}
        </div>
      ) : (
        <>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`Search ${KINDS.find((k) => k.kind === kind)?.label.toLowerCase() ?? "records"}…`}
              className="w-full max-w-sm rounded-lg border border-line bg-surface px-3.5 py-2 type-sm text-fg placeholder:text-muted focus:border-fg focus:outline-none"
            />
            <Button className="h-9 px-3.5 text-xs self-start" onClick={openCreate}>Create new</Button>
          </div>

          {error ? (
            <EmptyState title="Records could not be loaded." body={error} />
          ) : loading ? (
            <p className="type-sm text-muted">Loading…</p>
          ) : items.length === 0 ? (
            <EmptyState title="No records yet." body={`No ${KINDS.find((k) => k.kind === kind)?.label.toLowerCase() ?? "records"} exist yet. Create the first one above.`} />
          ) : (
            <div className="overflow-hidden rounded-xl border border-line bg-surface shadow-xs">
              <div className="overflow-x-auto">
                <table className="w-full text-left type-sm border-collapse">
                  <thead>
                    <tr className="border-b border-line bg-sunken/60 text-xs font-semibold text-muted uppercase tracking-wider">
                      <th className="px-4 py-3.5">Record</th>
                      <th className="px-4 py-3.5">Details</th>
                      {/* Sessions carry a status (Draft / Upcoming /
                          Active / Closed) that used to hide in the
                          Details text — it has its own column now. */}
                      {kind === "session" ? <th className="px-4 py-3.5">Status</th> : null}
                      <th className="px-4 py-3.5 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-line">
                    {items.map((item) => {
                      const id = String(item.id ?? "");
                      const title = displayValue(item.name ?? item.code ?? item.key ?? item.id);
                      // Part 4: the Details column used to render raw DB
                      // column names and raw UUID values
                      // (`department_id: <uuid> · …`). UUID values and
                      // JSON blobs are hidden; the remaining keys get
                      // plain-language labels.
                      const details = Object.entries(item)
                        .filter(([k]) => !["id", "name", "code", "key", "created_at", "updated_at"].includes(k))
                        .filter(([, v]) => typeof v !== "object" && !(typeof v === "string" && UUID_RE.test(v)))
                        .slice(0, 4)
                        .map(([k, v]) => `${fieldLabel(k)}: ${displayValue(v)}`)
                        .join(" · ");
                      return (
                        <tr key={id} className="transition-ui hover:bg-sunken/40">
                          <td className="px-4 py-3.5 font-medium text-fg">
                            {title}
                            <button
                              type="button"
                              title={id}
                              onClick={() => void copyId(id)}
                              className="mt-0.5 block font-mono text-[11px] font-normal text-muted hover:text-fg"
                            >
                              {copiedId === id ? "Copied ✓" : `ID ${id.slice(0, 8)}… · copy`}
                            </button>
                          </td>
                          <td className="px-4 py-3.5 type-xs text-muted">{details || "—"}</td>
                          {kind === "session" ? (
                            <td className="px-4 py-3.5 type-xs font-medium text-fg">
                              {displaySessionStatus(typeof item.status === "string" ? item.status : "")}
                            </td>
                          ) : null}
                          <td className="px-4 py-3.5 text-right whitespace-nowrap">
                            <Button variant="secondary" className="h-8 px-3 text-xs mr-2" onClick={() => openEdit(item)}>Edit</Button>
                            <Button
                              variant="danger"
                              className="h-8 px-3 text-xs"
                              disabled={deletingId === id || ["session", "semester", "batch"].includes(kind)}
                              title={["session", "semester", "batch"].includes(kind) ? "Historical records are never deleted" : undefined}
                              onClick={() => void handleDelete(id)}
                            >
                              {deletingId === id ? "Deleting…" : "Delete"}
                            </Button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div className="border-t border-line px-4 py-3 text-xs text-muted">
                Showing <strong className="text-fg">{items.length}</strong> of <strong className="text-fg">{total}</strong> records
              </div>
            </div>
          )}
        </>
      )}

      <Modal
        open={editing !== null}
        onOpenChange={(open) => { if (!open) setEditing(null); }}
        title={editing && typeof editing.id === "string" ? "Edit record" : "Create record"}
        description={KINDS.find((k) => k.kind === kind)?.label}
      >
        <div className="space-y-4">
          {FORM_FIELDS[kind].map((field) => (
            <label key={field.key} className="block">
              <span className="type-label">{field.label}</span>
              <input
                type={field.type}
                value={form[field.key] ?? ""}
                onChange={(e) => setForm((f) => ({ ...f, [field.key]: e.target.value }))}
                className="mt-2 w-full rounded-lg border border-line bg-bg px-3 py-2 type-sm text-fg focus:border-fg focus:outline-none"
              />
            </label>
          ))}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" className="h-9 px-3.5 text-xs" disabled={saving} onClick={() => setEditing(null)}>Cancel</Button>
            <Button className="h-9 px-3.5 text-xs" disabled={saving} onClick={() => void handleSave()}>
              {saving ? "Saving…" : "Save"}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
