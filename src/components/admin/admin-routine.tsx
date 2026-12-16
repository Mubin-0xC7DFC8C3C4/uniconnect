import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";
import { formatDateLabel } from "@/lib/format";
import { formatTimeRange12h } from "@/lib/time-format";
import {
  correctRoutineEntry,
  fetchRoutineUpload,
  fetchRoutineUploads,
  fileToBase64,
  publishRoutine,
  resolveRoutineConflict,
  restoreRoutine,
  startRoutineExtraction,
  uploadRoutinePdf,
  type RoutinePreview,
  type RoutineUploadRow,
} from "@/lib/routine/routine-client";
import { displayServerError } from "@/lib/routine/routine-errors";
import {
  routineAccountingLine,
  routinePublishedSummary,
} from "@/lib/publish-accounting";
import {
  fetchExtractionJobStatus,
  resumeExtractionJob,
  type ExtractionJobStatus,
} from "@/lib/jobs/extraction-jobs-client";

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday"];

/** Plain-language label for an entry's match status. */
function matchLabel(status: string): string {
  switch (status) {
    case "matched":
      return "matched";
    case "unknown_course":
      return "unknown course";
    case "unknown_faculty":
      return "teacher not linked yet";
    case "ambiguous":
      return "ambiguous teacher";
    case "missing_batch_section":
      return "missing batch/section";
    case "removed":
      return "removed";
    default:
      return status.replaceAll("_", " ");
  }
}

function matchBadge(status: string): string {
  switch (status) {
    case "matched":
      return "border-emerald-500/30 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400";
    case "ambiguous":
      return "border-amber-500/30 bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-400";
    case "removed":
      return "border-line bg-sunken text-muted";
    default:
      return "border-rose-500/30 bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-400";
  }
}

/**
 * Routine Admin (Phase 2 Stage B): upload a master Routine PDF →
 * background extraction (polled, never blocking the request) → preview
 * as a visual timetable with each entry's match status → Admin
 * correction of unknown entries → validation (the supplied
 * Autumn 2026 routine genuinely contains 8 conflicts; publication
 * stays blocked until Admin resolves them) → publish as a new
 * `routine_versions` row. Nothing is auto-published. Extraction runs
 * as a background job (see `src/lib/jobs/extraction-jobs.server.ts`):
 * the page polls the derived job status every 5 s while queued or
 * processing; a stalled or failed job shows Resume, which re-runs
 * extraction from the start.
 */
export function AdminRoutinePage() {
  const [uploads, setUploads] = useState<RoutineUploadRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [preview, setPreview] = useState<RoutinePreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [batchFilter, setBatchFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState("all");
  // CB-3 (same as admin-results): the entries table used to render only
  // the first 100 rows, so entries past row 100 could never be
  // corrected. The server already returns every entry; this paginates
  // the render so every filtered entry is reachable.
  const [entriesPage, setEntriesPage] = useState(0);
  const ENTRIES_PER_PAGE = 50;
  const [correcting, setCorrecting] = useState<string | null>(null);
  const [correctForm, setCorrectForm] = useState({ course: "", room: "", faculty: "", reason: "" });
  // The error list is paginated (20 per page) so every error is
  // reachable: the 8 genuine conflicts in the Autumn 2026 routine
  // used to sit past the first-20 cutoff with no category at all.
  const [errorsPage, setErrorsPage] = useState(0);
  const ERRORS_PER_PAGE = 20;
  const [conflictEntry, setConflictEntry] = useState<{ id: string; label: string } | null>(null);
  const [conflictAction, setConflictAction] = useState<"delete_entry" | "change_room">("change_room");
  const [newRoom, setNewRoom] = useState("");
  const [conflictReason, setConflictReason] = useState("");
  const [publishing, setPublishing] = useState(false);
  // D6: restore an archived (non-current) version. The confirmation
  // modal explains what will happen; a failed restore shows the
  // server's reason in the modal so the admin can act on it.
  const [restoreVersion, setRestoreVersion] = useState<{ id: string; versionNo: number } | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [job, setJob] = useState<ExtractionJobStatus | null>(null);
  const [resuming, setResuming] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const loadUploads = useCallback(async () => {
    try {
      const res = await fetchRoutineUploads();
      setUploads(res.uploads);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load routine uploads.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadUploads();
  }, [loadUploads]);

  const loadJob = useCallback(async (id: string) => {
    try {
      const status = await fetchExtractionJobStatus("routine", id);
      setJob(status);
      return status;
    } catch {
      return null;
    }
  }, []);

  const loadPreview = useCallback(async (id: string) => {
    setPreviewLoading(true);
    try {
      setPreview(await fetchRoutineUpload(id));
      await loadJob(id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to load the upload.");
    } finally {
      setPreviewLoading(false);
    }
  }, [loadJob]);

  // Poll the derived job status every 5 s while the selected upload's
  // extraction is queued or processing (contract in
  // `src/lib/jobs/extraction-jobs.server.ts`). When the job leaves
  // queued/processing, reload the full preview once and stop polling.
  const jobState = job?.jobState ?? null;
  useEffect(() => {
    if (pollRef.current) clearInterval(pollRef.current);
    const active =
      selectedId !== null &&
      (jobState === "queued" ||
        jobState === "processing" ||
        (job === null &&
          (preview?.upload.status === "processing" || preview?.upload.status === "uploaded")));
    if (active && selectedId) {
      pollRef.current = setInterval(async () => {
        const status = await loadJob(selectedId);
        if (status && status.jobState !== "queued" && status.jobState !== "processing") {
          void loadPreview(selectedId);
        }
      }, 5000);
    }
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
    };
  }, [selectedId, job, jobState, preview?.upload.status, loadJob, loadPreview]);

  useEffect(() => {
    if (selectedId) {
      setJob(null);
      void loadPreview(selectedId);
    }
  }, [selectedId, loadPreview]);

  // CB-3: back to page 1 whenever the entry set changes.
  useEffect(() => {
    setEntriesPage(0);
    setErrorsPage(0);
  }, [batchFilter, statusFilter, selectedId]);

  async function handleUpload() {
    if (!file) {
      toast.error("Choose a Routine PDF first.");
      return;
    }
    setUploading(true);
    try {
      const base64 = await fileToBase64(file);
      const { uploadId } = await uploadRoutinePdf(file.name, base64);
      toast.success("Routine uploaded — reading has started.");
      setFile(null);
      await loadUploads();
      setSelectedId(uploadId);
      await startRoutineExtraction(uploadId);
      void loadPreview(uploadId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Upload failed.");
    } finally {
      setUploading(false);
    }
  }

  async function handleResumeExtraction(id: string) {
    setResuming(true);
    try {
      await resumeExtractionJob("routine", id);
      toast.success("Reading resumed — starting from the beginning.");
      void loadPreview(id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not read the file again.");
    } finally {
      setResuming(false);
    }
  }

  async function handleCorrect(entryId: string) {
    try {
      const res = await correctRoutineEntry(entryId, {
        courseShortForm: correctForm.course || undefined,
        room: correctForm.room === "" ? undefined : correctForm.room || null,
        facultyShortForm: correctForm.faculty || undefined,
        reason: correctForm.reason,
      });
      toast.success(`Entry corrected — now ${res.matchStatus}.`);
      setCorrecting(null);
      if (selectedId) void loadPreview(selectedId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Correction failed.");
    }
  }

  async function handleResolveConflict() {
    if (!conflictEntry) return;
    try {
      await resolveRoutineConflict(conflictEntry.id, conflictAction, newRoom || undefined, conflictReason);
      toast.success("Conflict resolved.");
      setConflictEntry(null);
      setNewRoom("");
      setConflictReason("");
      if (selectedId) void loadPreview(selectedId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Resolution failed.");
    }
  }

  async function handlePublish() {
    if (!selectedId) return;
    setPublishing(true);
    try {
      const res = await publishRoutine(selectedId);
      toast.success(
        res.forcePublished
          ? `${routinePublishedSummary(res.accounting, res.versionNo)} Published over ${res.conflictsOverridden.total} conflict warning(s).`
          : routinePublishedSummary(res.accounting, res.versionNo),
      );
      void loadUploads();
      void loadPreview(selectedId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Publishing failed.");
    } finally {
      setPublishing(false);
    }
  }

  async function handleRestore() {
    if (!restoreVersion || !selectedId) return;
    setRestoring(true);
    try {
      const res = await restoreRoutine(restoreVersion.id);
      toast.success(`Routine restored as version ${res.versionNo}.`);
      setRestoreVersion(null);
      setRestoreError(null);
      void loadUploads();
      void loadPreview(selectedId);
    } catch (err) {
      setRestoreError(displayServerError(err));
    } finally {
      setRestoring(false);
    }
  }

  const batches = preview
    ? [...new Set(preview.entries.map((e) => e.batchLabel ?? "—"))].sort()
    : [];
  const slots = preview?.upload.summary.slots as
    | { index: number; startTime: string; endTime: string; label: string }[]
    | undefined;
  const shownEntries = (preview?.entries ?? []).filter(
    (e) =>
      (batchFilter === "all" || (e.batchLabel ?? "—") === batchFilter) &&
      (statusFilter === "all" || e.matchStatus === statusFilter),
  );
  const entryPages = Math.max(1, Math.ceil(shownEntries.length / ENTRIES_PER_PAGE));
  const safeEntriesPage = Math.min(entriesPage, entryPages - 1);
  const pageEntries = shownEntries.slice(
    safeEntriesPage * ENTRIES_PER_PAGE,
    (safeEntriesPage + 1) * ENTRIES_PER_PAGE,
  );
  const progress =
    job !== null
      ? job.progress
      : typeof preview?.upload.summary.progress === "number"
        ? (preview.upload.summary.progress as number)
        : null;
  const extractError =
    job?.error ??
    (typeof preview?.upload.summary.error === "string"
      ? (preview.upload.summary.error as string)
      : null);
  const isStalled = jobState === "stalled";
  const isFailed = jobState === "failed" || preview?.upload.status === "failed";
  const displayStatus = jobState ?? preview?.upload.status ?? "—";
  // The session is derived from inside the PDF (owner ruling
  // 2026-12-11) and stored on the upload summary — the page never
  // showed it, so the admin could not tell which session an upload
  // belonged to.
  const sessionName =
    typeof preview?.upload.summary.sessionName === "string"
      ? (preview.upload.summary.sessionName as string)
      : null;
  const errorIssues = (preview?.validation.issues ?? []).filter((i) => i.severity === "error");
  // Double-booking conflicts are warnings (owner ruling
  // 2026-12-12): shown as badges, never blocking — the Publish
  // button becomes "Publish Anyway" while any are present.
  const conflictIssues = (preview?.validation.issues ?? []).filter(
    (i) => i.type === "duplicate" || i.type.startsWith("overlap_"),
  );
  const conflictCount = conflictIssues.length;
  const errorPages = Math.max(1, Math.ceil(errorIssues.length / ERRORS_PER_PAGE));
  const safeErrorsPage = Math.min(errorsPage, errorPages - 1);
  const pageErrorIssues = errorIssues.slice(
    safeErrorsPage * ERRORS_PER_PAGE,
    (safeErrorsPage + 1) * ERRORS_PER_PAGE,
  );

  return (
    <div className="flex flex-col gap-8">
      <PageHeader
        kicker="Admin · Routine"
        title="Routine Administration"
        lede="Upload the master Routine PDF, review the timetable, and publish. Courses, batches and sections in the PDF are added automatically; conflicts and teachers not linked yet are warnings and do not block publishing."
      />

      {/* Upload */}
      <section className="rounded-xl border border-line bg-surface p-5">
        <h2 className="type-sm font-medium text-fg">Upload a Routine PDF</h2>
        <p className="mt-1 type-xs text-muted">
          The routine is read from the PDF, and the courses, batches and
          sections it names are added automatically. If reading fails, the
          reason is shown here and nothing is saved.
        </p>
        <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end">
          <label className="block flex-1">
            <span className="type-label">Routine PDF</span>
            <input
              type="file"
              accept="application/pdf"
              onChange={(e) => setFile(e.target.files?.[0] ?? null)}
              className="mt-2 w-full rounded-lg border border-line bg-bg px-3 py-2 type-sm text-fg focus:outline-none"
            />
          </label>
          <Button className="h-10 px-4 text-sm" disabled={!file || uploading} onClick={() => void handleUpload()}>
            {uploading ? "Uploading…" : "Upload & read"}
          </Button>
        </div>
      </section>

      {/* Upload list */}
      {loading ? (
        <p className="type-sm text-muted">Loading uploads…</p>
      ) : error ? (
        <EmptyState title="Routine uploads could not be loaded." body={error} />
      ) : uploads.length === 0 ? (
        <EmptyState title="No routine uploads yet." body="Upload the master Routine PDF above to begin." />
      ) : (
        <div className="overflow-hidden rounded-xl border border-line bg-surface shadow-xs">
          <div className="overflow-x-auto">
            <table className="w-full text-left type-sm border-collapse">
              <thead>
                <tr className="border-b border-line bg-sunken/60 text-xs font-semibold text-muted uppercase tracking-wider">
                  <th className="px-4 py-3.5">File</th>
                  <th className="px-4 py-3.5">Session</th>
                  <th className="px-4 py-3.5">Status</th>
                  <th className="px-4 py-3.5">Entries</th>
                  <th className="px-4 py-3.5 whitespace-nowrap">Uploaded</th>
                  <th className="px-4 py-3.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {uploads.map((u) => (
                  <tr key={u.id} className={`transition-ui hover:bg-sunken/40 cursor-pointer ${selectedId === u.id ? "bg-sunken/40" : ""}`} onClick={() => setSelectedId(u.id)}>
                    <td className="px-4 py-3.5 font-medium text-fg">{u.originalFilename}</td>
                    <td className="px-4 py-3.5 whitespace-nowrap">{typeof u.summary.sessionName === "string" && u.summary.sessionName ? u.summary.sessionName : "—"}</td>
                    <td className="px-4 py-3.5"><span className="inline-block rounded-full border border-line bg-sunken px-2.5 py-0.5 text-[11px] font-medium capitalize text-muted">{u.status}</span></td>
                    <td className="px-4 py-3.5 tabular-nums">{typeof u.summary.total === "number" ? String(u.summary.total) : "—"}</td>
                    <td className="px-4 py-3.5 text-xs text-muted whitespace-nowrap tabular-nums">{u.createdAt ? formatDateLabel(u.createdAt) : "—"}</td>
                    <td className="px-4 py-3.5 text-right whitespace-nowrap">
                      <Button variant="secondary" className="h-8 px-3 text-xs" onClick={(e) => { e.stopPropagation(); setSelectedId(u.id); }}>Preview</Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Preview */}
      {selectedId && previewLoading && !preview ? <p className="type-sm text-muted">Loading preview…</p> : null}
      {selectedId && preview ? (
        <section className="space-y-6">
          <div className="rounded-xl border border-line bg-surface p-5">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="type-lg font-medium text-fg">{preview.upload.originalFilename}</h2>
                <p className="mt-1 type-sm text-muted">
                  Status: <strong className="text-fg capitalize">{displayStatus}</strong>
                  {sessionName ? ` · Session: ${sessionName}` : ""}
                  {/* The counts come from the live match summary, not
                      the stored extraction summary: the stored one is
                      written once at extraction time and never updated
                      by corrections, so on an older upload it
                      disagrees with the per-entry notes. The conflict
                      groups come from the same re-validation as the
                      error box below, so the header and the error box
                      always agree on them. No counts before extraction
                      (no entries yet). */}
                  {preview.entries.length > 0
                    ? ` · ${preview.matchSummary.total} entries · ${preview.matchSummary.matched} matched · ${preview.matchSummary.unknownCourse} unknown course · ${preview.matchSummary.missingBatchSection} missing batch/section${preview.matchSummary.removed > 0 ? ` · ${preview.matchSummary.removed} removed` : ""}`
                    : ""}
                  {preview.conflictTypes.length > 0
                    ? ` · ${preview.conflictTypes.map((t) => `${t.count} ${t.label}`).join(" · ")}`
                    : ""}
                </p>
                {preview.entries.length > 0 && (preview.matchSummary.unknownFaculty > 0 || preview.matchSummary.ambiguous > 0) ? (
                  <p className="mt-1 type-sm text-muted">
                    {preview.matchSummary.unknownFaculty > 0
                      ? `${preview.matchSummary.unknownFaculty} ${preview.matchSummary.unknownFaculty === 1 ? "class has a teacher" : "classes have teachers"} not linked yet`
                      : ""}
                    {preview.matchSummary.unknownFaculty > 0 && preview.matchSummary.ambiguous > 0 ? " · " : ""}
                    {preview.matchSummary.ambiguous > 0
                      ? `${preview.matchSummary.ambiguous} ${preview.matchSummary.ambiguous === 1 ? "class has an ambiguous teacher initial" : "classes have ambiguous teacher initials"}`
                      : ""}
                    {" — this does not block publishing."}
                  </p>
                ) : null}
                {jobState === "processing" || jobState === "queued" ? (
                  <div className="mt-3">
                    <div className="h-2 w-full max-w-md overflow-hidden rounded-full bg-sunken">
                      <div className="h-full bg-accent transition-all" style={{ width: `${progress ?? 10}%` }} />
                    </div>
                    <p className="mt-1 type-xs text-muted">
                      Reading… this page updates automatically.
                    </p>
                  </div>
                ) : null}
                {isStalled ? (
                  <p className="mt-3 type-sm text-amber-700 dark:text-amber-400">
                    Reading stopped part-way — try again. No records were published.
                  </p>
                ) : null}
                {extractError ? (
                  <p className="mt-3 type-sm text-danger">The file could not be read. Please try again, or check the file and upload it again.</p>
                ) : null}
                {preview.validation.warnings > 0 ? (
                  <p className="mt-2 type-sm text-muted">{preview.validation.warnings} warning(s) — conflicts and teachers not linked yet need review but do not block publishing.</p>
                ) : null}
                {preview.entries.length > 0 ? (
                  <p className="mt-2 type-sm text-muted">
                    {routineAccountingLine(preview.accounting)}
                    {preview.accounting.removed > 0 ? " — removed classes stay listed below and are never published." : ""}
                  </p>
                ) : null}
              </div>
              <div className="flex flex-wrap gap-2">
                {isStalled || isFailed || preview.upload.status === "extracted" ? (
                  <Button variant="secondary" className="h-9 px-3.5 text-xs" disabled={resuming} onClick={() => void handleResumeExtraction(preview.upload.id)}>{resuming ? "Reading again…" : "Try reading again"}</Button>
                ) : null}
                <Button
                  className="h-9 px-3.5 text-xs"
                  disabled={publishing || !preview.accounting.publishable || preview.upload.status === "published" || preview.upload.status === "processing" || preview.upload.status === "failed"}
                  title={!preview.accounting.publishable ? "Resolve all errors before publishing" : preview.upload.status === "processing" || preview.upload.status === "failed" ? "Wait for reading to finish before publishing" : conflictCount > 0 ? `Publish over ${conflictCount} conflict warning(s) — recorded in the audit log` : undefined}
                  onClick={() => void handlePublish()}
                >
                  {preview.upload.status === "published"
                    ? "Published"
                    : publishing
                      ? "Publishing…"
                      : conflictCount > 0
                        ? "Publish Anyway"
                        : "Publish routine"}
                </Button>
              </div>
            </div>

            {/* Conflict warning badges: double-bookings in the
                official master routine never block publishing
                (owner ruling 2026-12-12). They are listed so the
                admin sees them, and publishing over them is
                recorded in the audit log. */}
            {conflictIssues.length > 0 ? (
              <div className="mt-5 rounded-xl border border-amber-500/50 bg-amber-50 p-4 dark:bg-amber-950/30">
                <p className="type-sm font-medium text-amber-800 dark:text-amber-200">
                  {conflictCount} conflict warning(s) — these do not block publishing.
                  {preview.conflictTypes.length > 0
                    ? ` ${preview.conflictTypes.map((t) => `${t.count} ${t.label}`).join(" · ")}.`
                    : ""}
                </p>
                <ul className="mt-3 space-y-2">
                  {conflictIssues.map((issue, idx) => (
                    <li key={`conflict-${idx}`} className="flex flex-wrap items-center gap-2 type-sm text-amber-800 dark:text-amber-200">
                      <span className="inline-block rounded-full border border-amber-500/50 bg-amber-100 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide dark:bg-amber-900/50">
                        {issue.type === "duplicate" ? "duplicate" : issue.type === "overlap_room" ? "room conflict" : issue.type === "overlap_faculty" ? "teacher conflict" : "batch conflict"}
                      </span>
                      <span>{issue.message}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {/* Errors. Contrast (2026-12-12): rose-800 on rose-50
                (7.3:1) in light, rose-200 on the dark tint (12.6:1) in
                dark. The old rose-700/rose-400 pair rendered
                pink-on-pink (1.4:1) when the OS was dark but the app
                theme was light, because Tailwind's dark: followed the
                OS — see the @custom-variant in src/styles.css. */}
            {errorIssues.length > 0 ? (
              <div className="mt-5 rounded-xl border border-rose-500/50 bg-rose-50 p-4 dark:bg-rose-950/30">
                <p className="type-sm font-medium text-rose-800 dark:text-rose-200">
                  {preview.validation.errors} error(s) block publishing — resolve each one below.
                </p>
                {/* Breakdown by type: the counts add up to the total
                    above, so the conflicts (7 room + 1 faculty in the
                    Autumn 2026 routine) are visible as their own
                    category instead of hiding in the total. */}
                {preview.errorTypes.length > 0 ? (
                  <p className="mt-1 type-sm text-rose-800 dark:text-rose-200">
                    {preview.errorTypes.map((t) => `${t.count} ${t.label}`).join(" · ")}
                  </p>
                ) : null}
                <ul className="mt-3 space-y-3">
                  {pageErrorIssues.map((issue, idx) => (
                    <li key={`${issue.type}-${safeErrorsPage * ERRORS_PER_PAGE + idx}`} className="flex flex-wrap items-start justify-between gap-2 type-sm text-rose-800 dark:text-rose-200">
                      <span>{issue.message}</span>
                      <span className="flex gap-2">
                        {issue.entryIndexes.slice(0, 2).map((ei) => {
                          const entry = preview.entries[ei];
                          if (!entry) return null;
                          return (
                            <Button
                              key={entry.id}
                              variant="secondary"
                              className="h-7 px-2.5 text-[11px]"
                              onClick={() => setConflictEntry({ id: entry.id, label: `${entry.batchLabel ?? ""} ${entry.dayOfWeek !== undefined ? DAYS[entry.dayOfWeek] : ""} ${formatTimeRange12h(entry.startTime, entry.endTime)} ${entry.courseShortForm ?? ""} ${entry.room ?? ""}` })}
                            >
                              Resolve entry
                            </Button>
                          );
                        })}
                      </span>
                    </li>
                  ))}
                </ul>
                {errorPages > 1 ? (
                  <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
                    <p className="type-xs text-muted">
                      Showing {safeErrorsPage * ERRORS_PER_PAGE + 1}–{Math.min((safeErrorsPage + 1) * ERRORS_PER_PAGE, errorIssues.length)} of {errorIssues.length} errors.
                    </p>
                    <div className="flex items-center gap-2">
                      <Button
                        variant="secondary"
                        className="h-8 px-3 text-xs"
                        disabled={safeErrorsPage === 0}
                        onClick={() => setErrorsPage((p) => Math.max(0, p - 1))}
                      >
                        Previous
                      </Button>
                      <span className="type-xs text-muted">
                        Page {safeErrorsPage + 1} of {errorPages}
                      </span>
                      <Button
                        variant="secondary"
                        className="h-8 px-3 text-xs"
                        disabled={safeErrorsPage >= errorPages - 1}
                        onClick={() => setErrorsPage((p) => Math.min(errorPages - 1, p + 1))}
                      >
                        Next
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : (
              <p className="mt-4 type-sm text-muted">No errors — this routine is publishable once every entry is matched and has a course offering. Teachers not linked yet do not block publishing.</p>
            )}

            {/* Version history */}
            {preview.versions.length > 0 ? (
              <div className="mt-5">
                <h3 className="type-sm font-medium text-fg">Version history</h3>
                <ul className="mt-2 space-y-1 type-sm text-muted">
                  {preview.versions.map((v) => (
                    <li key={v.id} className="flex flex-wrap items-center justify-between gap-2">
                      <span>Version {v.versionNo}{v.isCurrent ? " (current)" : ""} — {v.publishedAt ? formatDateLabel(v.publishedAt) : "—"}</span>
                      {!v.isCurrent ? (
                        <Button
                          variant="secondary"
                          className="h-7 px-2.5 text-[11px]"
                          onClick={() => { setRestoreVersion({ id: v.id, versionNo: v.versionNo }); setRestoreError(null); }}
                        >
                          Restore
                        </Button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>

          {/* Timetable preview */}
          <div className="rounded-xl border border-line bg-surface p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h3 className="type-sm font-medium text-fg">Timetable preview</h3>
              <div className="flex gap-2">
                <select value={batchFilter} onChange={(e) => setBatchFilter(e.target.value)} className="rounded-lg border border-line bg-bg px-2.5 py-1.5 type-sm text-fg focus:outline-none">
                  <option value="all">All batches</option>
                  {batches.map((b) => <option key={b} value={b}>{b}</option>)}
                </select>
                <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="rounded-lg border border-line bg-bg px-2.5 py-1.5 type-sm text-fg focus:outline-none">
                  <option value="all">All match statuses</option>
                  <option value="matched">Matched</option>
                  <option value="unknown_course">Unknown course</option>
                  <option value="unknown_faculty">Teacher not linked yet</option>
                  <option value="missing_batch_section">Missing batch/section</option>
                  <option value="ambiguous">Ambiguous teacher</option>
                  <option value="removed">Removed</option>
                </select>
              </div>
            </div>
            <div className="mt-4 overflow-x-auto">
              <table className="w-full min-w-[720px] border-collapse text-left type-sm">
                <thead>
                  <tr className="border-b border-line text-xs font-semibold uppercase tracking-wider text-muted">
                    <th className="px-3 py-2.5">Day</th>
                    {(slots ?? []).map((s) => <th key={s.index} className="px-3 py-2.5">{formatTimeRange12h(s.startTime, s.endTime)}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {DAYS.map((day, di) => (
                    <tr key={day} className="border-b border-line align-top">
                      <td className="px-3 py-3 font-medium text-fg">{day}</td>
                      {(slots ?? []).map((s) => {
                        const cell = shownEntries.filter((e) => e.dayOfWeek === di && e.startTime === s.startTime);
                        return (
                          <td key={s.index} className="px-3 py-3">
                            {cell.length === 0 ? <span className="text-muted">—</span> : (
                              <ul className="space-y-2">
                                {cell.map((e) => (
                                  <li key={e.id}>
                                    <span className="block font-medium text-fg">{e.batchLabel} · {e.courseShortForm ?? "—"}</span>
                                    <span className="block type-xs text-muted">{e.room ?? "—"} · {e.facultyShortForm ?? "—"}</span>
                                    <span className={`mt-1 inline-block rounded-full border px-2 py-0.5 text-[10px] font-medium ${matchBadge(e.matchStatus)}`}>{matchLabel(e.matchStatus)}</span>
                                  </li>
                                ))}
                              </ul>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="mt-3 type-xs text-muted">
              Showing {shownEntries.length} of {preview.entries.length} entries. Correct an entry from the table below.
            </p>
          </div>

          {/* Entries table with correction */}
          <div className="overflow-hidden rounded-xl border border-line bg-surface shadow-xs">
            <div className="overflow-x-auto">
              <table className="w-full text-left type-sm border-collapse">
                <thead>
                  <tr className="border-b border-line bg-sunken/60 text-xs font-semibold text-muted uppercase tracking-wider">
                    <th className="px-4 py-3.5">Day / Time</th>
                    <th className="px-4 py-3.5">Batch</th>
                    <th className="px-4 py-3.5">Course</th>
                    <th className="px-4 py-3.5">Room</th>
                    <th className="px-4 py-3.5">Teacher</th>
                    <th className="px-4 py-3.5 text-center">Match</th>
                    <th className="px-4 py-3.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {pageEntries.map((e) => (
                    <tr key={e.id} className="transition-ui hover:bg-sunken/40">
                      <td className="px-4 py-3.5 whitespace-nowrap">{DAYS[e.dayOfWeek]} · {formatTimeRange12h(e.startTime, e.endTime)}</td>
                      <td className="px-4 py-3.5 whitespace-nowrap">{e.batchLabel ?? "—"}</td>
                      <td className="px-4 py-3.5">{e.courseShortForm ?? "—"}{e.matchNotes ? <span className="block type-xs text-muted">{e.matchNotes}</span> : null}</td>
                      <td className="px-4 py-3.5">{e.room ?? "—"}</td>
                      <td className="px-4 py-3.5">{e.facultyShortForm ?? "—"}</td>
                      <td className="px-4 py-3.5 text-center whitespace-nowrap">
                        <span className={`inline-block rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${matchBadge(e.matchStatus)}`}>{matchLabel(e.matchStatus)}</span>
                      </td>
                      <td className="px-4 py-3.5 text-right whitespace-nowrap">
                        <Button
                          variant="secondary"
                          className="h-8 px-3 text-xs"
                          disabled={preview.upload.status === "published" || e.matchStatus === "removed"}
                          onClick={() => {
                            setCorrecting(e.id);
                            setCorrectForm({ course: e.courseShortForm ?? "", room: e.room ?? "", faculty: e.facultyShortForm ?? "", reason: "" });
                          }}
                        >
                          Correct
                        </Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {entryPages > 1 ? (
              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-4 py-3">
                <p className="text-xs text-muted">
                  {shownEntries.length === 0
                    ? "No entries in this filter."
                    : `Showing ${safeEntriesPage * ENTRIES_PER_PAGE + 1}–${Math.min((safeEntriesPage + 1) * ENTRIES_PER_PAGE, shownEntries.length)} of ${shownEntries.length} entries in this filter.`}
                </p>
                <div className="flex items-center gap-2">
                  <Button
                    variant="secondary"
                    className="h-8 px-3 text-xs"
                    disabled={safeEntriesPage === 0}
                    onClick={() => setEntriesPage((p) => Math.max(0, p - 1))}
                  >
                    Previous
                  </Button>
                  <span className="text-xs text-muted">
                    Page {safeEntriesPage + 1} of {entryPages}
                  </span>
                  <Button
                    variant="secondary"
                    className="h-8 px-3 text-xs"
                    disabled={safeEntriesPage >= entryPages - 1}
                    onClick={() => setEntriesPage((p) => Math.min(entryPages - 1, p + 1))}
                  >
                    Next
                  </Button>
                </div>
              </div>
            ) : null}
          </div>
        </section>
      ) : null}

      {/* Restore confirmation modal */}
      <Modal
        open={restoreVersion !== null}
        onOpenChange={(open) => { if (!open) { setRestoreVersion(null); setRestoreError(null); } }}
        title={restoreVersion ? `Restore version ${restoreVersion.versionNo}` : "Restore version"}
        description="This creates a new version from the older one."
      >
        <div className="space-y-4">
          <p className="type-sm text-muted">
            The entries are checked against the current courses, rooms and teachers first. If anything no longer matches, the restore stops and nothing changes.
          </p>
          {restoreError ? <p className="type-sm text-danger">{restoreError}</p> : null}
          <div className="flex justify-end gap-2">
            <Button variant="secondary" className="h-9 px-3.5 text-xs" onClick={() => { setRestoreVersion(null); setRestoreError(null); }}>Cancel</Button>
            <Button className="h-9 px-3.5 text-xs" disabled={restoring} onClick={() => void handleRestore()}>{restoring ? "Restoring…" : "Restore"}</Button>
          </div>
        </div>
      </Modal>

      {/* Correction modal */}
      <Modal
        open={correcting !== null}
        onOpenChange={(open) => { if (!open) setCorrecting(null); }}
        title="Correct routine entry"
        description="A correction takes effect when the course and batch/section exist. A teacher initial that is not linked yet does not block publishing."
      >
        <div className="space-y-4">
          <label className="block"><span className="type-label">Course short form</span>
            <input value={correctForm.course} onChange={(e) => setCorrectForm((f) => ({ ...f, course: e.target.value }))} className="mt-2 w-full rounded-lg border border-line bg-bg px-3 py-2 type-sm text-fg focus:outline-none" />
          </label>
          <label className="block"><span className="type-label">Room</span>
            <input value={correctForm.room} onChange={(e) => setCorrectForm((f) => ({ ...f, room: e.target.value }))} className="mt-2 w-full rounded-lg border border-line bg-bg px-3 py-2 type-sm text-fg focus:outline-none" />
          </label>
          <label className="block"><span className="type-label">Faculty short form</span>
            <input value={correctForm.faculty} onChange={(e) => setCorrectForm((f) => ({ ...f, faculty: e.target.value }))} className="mt-2 w-full rounded-lg border border-line bg-bg px-3 py-2 type-sm text-fg focus:outline-none" />
          </label>
          <label className="block"><span className="type-label">Reason (recorded in the audit log)</span>
            <input value={correctForm.reason} onChange={(e) => setCorrectForm((f) => ({ ...f, reason: e.target.value }))} className="mt-2 w-full rounded-lg border border-line bg-bg px-3 py-2 type-sm text-fg focus:outline-none" />
          </label>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" className="h-9 px-3.5 text-xs" onClick={() => setCorrecting(null)}>Cancel</Button>
            <Button className="h-9 px-3.5 text-xs" disabled={!correcting} onClick={() => correcting && void handleCorrect(correcting)}>Save correction</Button>
          </div>
        </div>
      </Modal>

      {/* Conflict resolution modal */}
      <Modal
        open={conflictEntry !== null}
        onOpenChange={(open) => { if (!open) setConflictEntry(null); }}
        title="Resolve conflict"
        description={conflictEntry?.label}
      >
        <div className="space-y-4">
          <div className="flex gap-2">
            <Button variant={conflictAction === "change_room" ? "primary" : "secondary"} className="h-9 px-3.5 text-xs" onClick={() => setConflictAction("change_room")}>Move to another room</Button>
            <Button variant={conflictAction === "delete_entry" ? "danger" : "secondary"} className="h-9 px-3.5 text-xs" onClick={() => setConflictAction("delete_entry")}>Remove this class</Button>
          </div>
          {conflictAction === "change_room" ? (
            <label className="block"><span className="type-label">New room</span>
              <input value={newRoom} onChange={(e) => setNewRoom(e.target.value)} className="mt-2 w-full rounded-lg border border-line bg-bg px-3 py-2 type-sm text-fg focus:outline-none" placeholder="e.g. 504" />
            </label>
          ) : (
            <p className="type-sm text-muted">The class stays in the list as removed, is never published, and is still counted in the totals above. The removal is recorded in the audit log.</p>
          )}
          <label className="block"><span className="type-label">Reason (recorded in the audit log)</span>
            <input value={conflictReason} onChange={(e) => setConflictReason(e.target.value)} className="mt-2 w-full rounded-lg border border-line bg-bg px-3 py-2 type-sm text-fg focus:outline-none" />
          </label>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" className="h-9 px-3.5 text-xs" onClick={() => setConflictEntry(null)}>Cancel</Button>
            <Button className="h-9 px-3.5 text-xs" onClick={() => void handleResolveConflict()}>Resolve</Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
