import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Modal } from "@/components/ui/modal";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";
import { formatDateLabel } from "@/lib/format";
import {
  approveReplacement,
  correctResultRecord,
  createPairOverride,
  fetchReplacementRequests,
  fetchResultPairs,
  fetchResultUpload,
  fetchResultUploads,
  fetchSkippedResultRecords,
  fileToBase64,
  finalizeCgpa,
  publishResults,
  rejectReplacement,
  rematchPendingRecords,
  rematchResultRecord,
  requestReplacement,
  startResultExtraction,
  uploadResultPdf,
  voidResultRecord,
  type ReplacementRequestRow,
  type ResultPairRow,
  type ResultPreview,
  type ResultUploadRow,
  type SkippedResultRecordRow,
} from "@/lib/results/results-client";
import {
  fetchExtractionJobStatus,
  resumeExtractionJob,
  type ExtractionJobStatus,
} from "@/lib/jobs/extraction-jobs-client";
import { pairingNoteVisible } from "@/lib/results/pairing-display";
import { policyLabel } from "@/lib/admin/audit-labels";
import {
  resultAccountingLine,
  resultsPublishedSummary,
} from "@/lib/publish-accounting";

function matchBadge(status: string): string {
  switch (status) {
    case "matched":
      return "border-emerald-500/30 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400";
    case "ambiguous":
      return "border-amber-500/30 bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-400";
    default:
      return "border-rose-500/30 bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-400";
  }
}

/**
 * Result Admin (Phase 2 Stage B): upload an official semester Result
 * PDF → background OCR extraction, one page at a time with progress
 * (about a minute per page — the full 14-page sheet takes over ten
 * minutes and never blocks the request) → preview records with match status
 * and OCR confidence → Admin correction of ambiguous/unknown records
 * → validation → publish (retakes are new attempts, never overwrites;
 * previous semesters are never erased) → CGPA finalisation, blocked
 * until the grading scale, pass mark and retake policy are all
 * configured. Matching is by UNIQUE Student ID only, never by name.
 * Extraction is a background job (see
 * `src/lib/jobs/extraction-jobs.server.ts`): the page polls the
 * derived job status every 5 s while queued or processing; a stalled
 * or failed job shows Resume, which re-runs extraction from page 1.
 */
export function AdminResultsPage() {
  const [uploads, setUploads] = useState<ResultUploadRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [preview, setPreview] = useState<ResultPreview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [statusFilter, setStatusFilter] = useState("all");
  // CB-3: the records table used to render only the first 100 rows of
  // the filter, so ambiguous records past row 100 could never be
  // corrected (and the upload could never be published). The server
  // already returns every record; this paginates the render so every
  // filtered record is reachable. (Server-side pagination + bulk
  // correction remain P-2 work.)
  const [recordsPage, setRecordsPage] = useState(0);
  const RECORDS_PER_PAGE = 50;
  const [correcting, setCorrecting] = useState<string | null>(null);
  const [correctForm, setCorrectForm] = useState({ studentId: "", courseCode: "", letterGrade: "", gradePoint: "", reason: "", confirmRetake: false, attemptType: "" as "" | "regular" | "retake" | "supplementary" });
  // D4/D7: skipped records (invalid course, retained for re-match)
  // and replacement requests (published results changed only on
  // Super Admin approval).
  const [skipped, setSkipped] = useState<SkippedResultRecordRow[]>([]);
  const [skippedLoading, setSkippedLoading] = useState(false);
  const [replacements, setReplacements] = useState<ReplacementRequestRow[]>([]);
  const [replacementsLoading, setReplacementsLoading] = useState(false);
  const [rematchingId, setRematchingId] = useState<string | null>(null);
  const [requestingReplacement, setRequestingReplacement] = useState<string | null>(null);
  const [replacementForm, setReplacementForm] = useState({ letterGrade: "", gradePoint: "", reason: "" });
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const [decisionReasons, setDecisionReasons] = useState<Record<string, string>>({});
  const [publishing, setPublishing] = useState(false);
  const [rematchingPending, setRematchingPending] = useState(false);
  const [finalizing, setFinalizing] = useState(false);
  // CB-2 / 0032: page pairs (with override state) and voiding.
  const [pairs, setPairs] = useState<ResultPairRow[]>([]);
  const [overrideReason, setOverrideReason] = useState<Record<string, string>>({});
  const [overridingId, setOverridingId] = useState<string | null>(null);
  const [voiding, setVoiding] = useState<string | null>(null);
  const [voidReason, setVoidReason] = useState("");
  const [job, setJob] = useState<ExtractionJobStatus | null>(null);
  const [resuming, setResuming] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const loadUploads = useCallback(async () => {
    try {
      const res = await fetchResultUploads();
      setUploads(res.uploads);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load result uploads.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadUploads();
  }, [loadUploads]);

  // D4/D7: the Skipped Records list and the replacement-request queue
  // are page-level, not per-upload — a skipped record or a pending
  // request must be visible without opening its upload first.
  const loadSkipped = useCallback(async () => {
    setSkippedLoading(true);
    try {
      const res = await fetchSkippedResultRecords();
      setSkipped(res.records);
    } catch {
      setSkipped([]);
    } finally {
      setSkippedLoading(false);
    }
  }, []);

  const loadReplacements = useCallback(async () => {
    setReplacementsLoading(true);
    try {
      const res = await fetchReplacementRequests();
      setReplacements(res.requests);
    } catch {
      setReplacements([]);
    } finally {
      setReplacementsLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSkipped();
    void loadReplacements();
  }, [loadSkipped, loadReplacements]);

  const loadJob = useCallback(async (id: string) => {
    try {
      const status = await fetchExtractionJobStatus("result", id);
      setJob(status);
      return status;
    } catch {
      return null;
    }
  }, []);

  const loadPreview = useCallback(async (id: string) => {
    setPreviewLoading(true);
    try {
      setPreview(await fetchResultUpload(id));
      await loadJob(id);
      // CB-2: the DB pair rows carry the override state the JSON
      // pairing report cannot (pre-0031 uploads have none).
      try {
        const res = await fetchResultPairs(id);
        setPairs(res.pairs);
      } catch {
        setPairs([]);
      }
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

  // CB-3: back to page 1 whenever the record set changes.
  useEffect(() => {
    setRecordsPage(0);
  }, [statusFilter, selectedId]);

  async function handleUpload() {
    if (!file) {
      toast.error("Choose a Result PDF first.");
      return;
    }
    setUploading(true);
    try {
      const base64 = await fileToBase64(file);
      const { uploadId } = await uploadResultPdf(file.name, base64);
      toast.success("Result PDF uploaded — reading has started.");
      setFile(null);
      await loadUploads();
      setSelectedId(uploadId);
      await startResultExtraction(uploadId);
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
      await resumeExtractionJob("result", id);
      toast.success("Extraction resumed — running from page 1.");
      void loadPreview(id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Could not read the file again.");
    } finally {
      setResuming(false);
    }
  }

  async function handleCorrect(recordId: string) {
    try {
      const res = await correctResultRecord(recordId, {
        studentIdRaw: correctForm.studentId || undefined,
        courseCodeRaw: correctForm.courseCode || undefined,
        letterGrade: correctForm.letterGrade === "" ? undefined : correctForm.letterGrade || null,
        gradePoint: correctForm.gradePoint === "" ? undefined : correctForm.gradePoint || null,
        confirmRetake: correctForm.confirmRetake,
        reason: correctForm.reason,
        // D1: the Admin selects the attempt type when the PDF did not
        // determine it (or determined it wrong).
        attemptType: correctForm.attemptType || undefined,
      });
      toast.success(`Record corrected — now ${res.matchStatus} (attempt ${res.attemptNo}).`);
      setCorrecting(null);
      if (selectedId) void loadPreview(selectedId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Correction failed.");
    }
  }

  async function handleRematch(recordId: string) {
    setRematchingId(recordId);
    try {
      const res = await rematchResultRecord(recordId);
      toast.success(`Record re-matched — now ${res.matchStatus} (attempt ${res.attemptNo}).`);
      void loadSkipped();
      if (selectedId) void loadPreview(selectedId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Re-match failed.");
    } finally {
      setRematchingId(null);
    }
  }

  async function handleRequestReplacement(sourceRecordId: string) {
    if (!replacementForm.reason.trim()) {
      toast.error("A reason is required to request a replacement — it is recorded in the audit log.");
      return;
    }
    try {
      await requestReplacement({
        sourceRecordId,
        proposedLetterGrade: replacementForm.letterGrade.trim() || undefined,
        proposedGradePoint: replacementForm.gradePoint.trim() === "" ? null : Number(replacementForm.gradePoint),
        reason: replacementForm.reason.trim(),
      });
      toast.success("Replacement requested — the published result stays live until a Super Admin approves it.");
      setRequestingReplacement(null);
      setReplacementForm({ letterGrade: "", gradePoint: "", reason: "" });
      void loadReplacements();
      if (selectedId) void loadPreview(selectedId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Replacement request failed.");
    }
  }

  async function handleDecide(requestId: string, approve: boolean) {
    const reason = (decisionReasons[requestId] ?? "").trim();
    if (!reason) {
      toast.error(approve ? "A reason is required to approve a replacement." : "A reason is required to reject a replacement.");
      return;
    }
    setDecidingId(requestId);
    try {
      if (approve) {
        await approveReplacement(requestId, reason);
        toast.success("Replacement approved — the published result is updated and the student is notified.");
      } else {
        await rejectReplacement(requestId, reason);
        toast.success("Replacement rejected — the published result is unchanged.");
      }
      setDecisionReasons((prev) => ({ ...prev, [requestId]: "" }));
      void loadReplacements();
      void loadUploads();
      if (selectedId) void loadPreview(selectedId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Decision failed.");
    } finally {
      setDecidingId(null);
    }
  }

  async function handleOverride(pairId: string) {
    const reason = (overrideReason[pairId] ?? "").trim();
    if (!reason) {
      toast.error("An override reason is required — it is recorded in the audit log.");
      return;
    }
    setOverridingId(pairId);
    try {
      await createPairOverride(pairId, reason);
      toast.success("Pair override recorded — the pair no longer blocks publication.");
      setOverrideReason((prev) => ({ ...prev, [pairId]: "" }));
      if (selectedId) void loadPreview(selectedId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Override failed.");
    } finally {
      setOverridingId(null);
    }
  }

  async function handleVoid(recordId: string) {
    if (!voidReason.trim()) {
      toast.error("A reason is required to set a record aside.");
      return;
    }
    try {
      await voidResultRecord(recordId, voidReason.trim());
      toast.success("Record set aside — it stays on record but will never publish.");
      setVoiding(null);
      setVoidReason("");
      if (selectedId) void loadPreview(selectedId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Setting the record aside failed.");
    }
  }

  async function handleRematchPending() {
    if (!selectedId) return;
    setRematchingPending(true);
    try {
      const res = await rematchPendingRecords(selectedId);
      toast.success(
        `Re-matched ${res.considered} pending record(s): ${res.matched} now matched` +
          (res.coursesCreated.length > 0
            ? `, ${res.coursesCreated.length} course(s) created (${res.coursesCreated.join(", ")})`
            : "") +
          `. ${res.unknownStudent} still waiting for student registration, ${res.inconsistent} inconsistent, ${res.invalidCourse} invalid course, ${res.duplicate} duplicate.`,
      );
      void loadSkipped();
      void loadPreview(selectedId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Re-matching pending records failed.");
    } finally {
      setRematchingPending(false);
    }
  }

  async function handlePublish() {
    if (!selectedId) return;
    setPublishing(true);
    try {
      const res = await publishResults(selectedId);
      toast.success(resultsPublishedSummary(res.accounting));
      void loadUploads();
      void loadPreview(selectedId);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Publishing failed.");
    } finally {
      setPublishing(false);
    }
  }

  async function handleFinalize() {
    if (!preview?.upload.academicSessionId || !preview.upload.semesterId) return;
    setFinalizing(true);
    try {
      const res = await finalizeCgpa(preview.upload.academicSessionId, preview.upload.semesterId);
      toast.success(
        `CGPA finalised for ${res.finalized} student(s) on the standard 4.00 scale.` +
          (res.skippedNoCredit > 0
            ? ` ${res.skippedNoCredit} record(s) skipped — course credit not set yet (set it in Academic management, then finalise again).`
            : ""),
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "CGPA finalisation failed.");
    } finally {
      setFinalizing(false);
    }
  }

  const shownRecords = (preview?.records ?? []).filter(
    (r) => statusFilter === "all" || r.matchStatus === statusFilter,
  );
  const recordPages = Math.max(1, Math.ceil(shownRecords.length / RECORDS_PER_PAGE));
  const safeRecordsPage = Math.min(recordsPage, recordPages - 1);
  const pageRecords = shownRecords.slice(
    safeRecordsPage * RECORDS_PER_PAGE,
    (safeRecordsPage + 1) * RECORDS_PER_PAGE,
  );
  const summary = preview?.upload.summary;
  const progress =
    job !== null
      ? job.progress
      : typeof summary?.progress === "number"
        ? (summary.progress as number)
        : null;
  const pagesProcessed =
    job?.pagesProcessed ??
    (typeof summary?.pagesProcessed === "number" ? (summary.pagesProcessed as number) : null);
  const totalPages =
    job?.totalPages ??
    (typeof summary?.totalPages === "number" ? (summary.totalPages as number) : null);
  const extractError =
    job?.error ??
    (typeof summary?.error === "string" ? (summary.error as string) : null);
  const isStalled = jobState === "stalled";
  const isFailed = jobState === "failed" || preview?.upload.status === "failed";
  const header = summary?.header as Record<string, unknown> | undefined;

  return (
    <div className="flex flex-col gap-8">
      <PageHeader
        kicker="Admin · Results"
        title="Result Administration"
        lede="Upload the official semester Result PDF — courses are created automatically and records match by Student ID. Publish the matched records; students who have not registered yet stay pending and link automatically when they activate. Uncertain records are never published."
      />

      {/* Upload */}
      <section className="rounded-xl border border-line bg-surface p-5">
        <h2 className="type-sm font-medium text-fg">Upload a Result PDF</h2>
        <p className="mt-1 type-xs text-muted">
          The results are read from the PDF, which takes about a minute
          per page. This page shows the progress. If reading fails, the
          reason is shown here and nothing is saved.
        </p>
        <div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end">
          <label className="block flex-1">
            <span className="type-label">Result PDF</span>
            <input type="file" accept="application/pdf" onChange={(e) => setFile(e.target.files?.[0] ?? null)} className="mt-2 w-full rounded-lg border border-line bg-bg px-3 py-2 type-sm text-fg focus:outline-none" />
          </label>
          <Button className="h-10 px-4 text-sm" disabled={!file || uploading} onClick={() => void handleUpload()}>
            {uploading ? "Uploading…" : "Upload & extract"}
          </Button>
        </div>
      </section>

      {/* Upload list */}
      {loading ? (
        <p className="type-sm text-muted">Loading uploads…</p>
      ) : error ? (
        <EmptyState title="Result uploads could not be loaded." body={error} />
      ) : uploads.length === 0 ? (
        <EmptyState title="No result uploads yet." body="Upload the official semester Result PDF above to begin." />
      ) : (
        <div className="overflow-hidden rounded-xl border border-line bg-surface shadow-xs">
          <div className="overflow-x-auto">
            <table className="w-full text-left type-sm border-collapse">
              <thead>
                <tr className="border-b border-line bg-sunken/60 text-xs font-semibold text-muted uppercase tracking-wider">
                  <th className="px-4 py-3.5">File</th>
                  <th className="px-4 py-3.5">Status</th>
                  <th className="px-4 py-3.5">Records</th>
                  <th className="px-4 py-3.5 whitespace-nowrap">Uploaded</th>
                  <th className="px-4 py-3.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {uploads.map((u) => (
                  <tr key={u.id} className={`transition-ui hover:bg-sunken/40 cursor-pointer ${selectedId === u.id ? "bg-sunken/40" : ""}`} onClick={() => setSelectedId(u.id)}>
                    <td className="px-4 py-3.5 font-medium text-fg">{u.originalFilename}</td>
                    <td className="px-4 py-3.5"><span className="inline-block rounded-full border border-line bg-sunken px-2.5 py-0.5 text-[11px] font-medium capitalize text-muted">{u.status}</span></td>
                    <td className="px-4 py-3.5 tabular-nums">{typeof u.summary.recordsSoFar === "number" ? String(u.summary.recordsSoFar) : "—"}</td>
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
                  Status: <strong className="text-fg capitalize">{preview.upload.status}</strong>
                  {header?.examination ? ` · ${String(header.examination)}` : ""}
                  {header?.programme ? ` · ${String(header.programme)}` : ""}
                  {header?.yearTerm ? ` · ${String(header.yearTerm)}` : ""}
                  {header?.batch ? ` · Batch ${String(header.batch)}` : ""}
                </p>
                <p className="mt-1 type-sm text-muted">
                  {preview.validation.total} records · {preview.validation.matched} matched · {preview.validation.ambiguous} ambiguous · {preview.validation.unknownStudent} unknown student · {preview.validation.duplicate} duplicate · {preview.validation.missingField} missing field · {preview.validation.invalidCourse} invalid course · {preview.validation.wrongSemester} wrong semester · {preview.validation.inconsistent} inconsistent{preview.validation.voided > 0 ? ` · ${preview.validation.voided} set aside` : ""}
                </p>
                {preview.records.length > 0 ? (
                  <p className="mt-1 type-sm text-muted">
                    {resultAccountingLine(preview.accounting)}
                    {preview.accounting.voided > 0 ? " — set-aside records stay listed below and are never published." : ""}
                  </p>
                ) : null}
                {preview.accounting.pendingNote ? (
                  <p className="mt-1 type-sm text-muted">{preview.accounting.pendingNote}</p>
                ) : null}
                {preview.accounting.blockedReasons.length > 0 ? (
                  <p className="mt-1 type-sm text-amber-700 dark:text-amber-400">
                    {preview.accounting.blockedReasons.join(" ")}
                  </p>
                ) : null}
                {jobState === "processing" || jobState === "queued" ? (
                  <div className="mt-3">
                    <div className="h-2 w-full max-w-md overflow-hidden rounded-full bg-sunken">
                      <div className="h-full bg-accent transition-all" style={{ width: `${progress ?? 5}%` }} />
                    </div>
                    <p className="mt-1 type-xs text-muted">
                      Reading in progress{pagesProcessed !== null && totalPages !== null ? ` — page ${pagesProcessed} of ${totalPages}` : ""}. This page updates automatically; the full sheet takes several minutes.
                    </p>
                  </div>
                ) : null}
                {isStalled ? (
                  <p className="mt-3 type-sm text-amber-700 dark:text-amber-400">
                    Reading stopped part-way — try again. No records were published.
                  </p>
                ) : null}
                {extractError ? <p className="mt-3 type-sm text-danger">The file could not be read. Please try again, or check the file and upload it again.</p> : null}
                {preview.policiesMissing.length > 0 ? (
                  <p className="mt-3 type-sm text-amber-700 dark:text-amber-400">
                    CGPA cannot be finalised — the configured grading policy is malformed: {preview.policiesMissing.map((k) => policyLabel(k)).join(", ")}. Fix it in Academic management → Policies. (With no policy configured, the standard 4.00 scale is used.)
                  </p>
                ) : null}
                <div className="mt-4 rounded-lg border border-line bg-sunken/40 p-4">
                  <h3 className="type-sm font-medium text-fg">Publication readiness</h3>
                  <p className="mt-1 type-sm text-muted">
                    {preview.publication.totalRecords} source rows · {preview.publication.distinctStudents} students ·{" "}
                    {preview.publication.studentsAllMatched} fully matched · {preview.publication.studentsWithIssues} with issues ·{" "}
                    {preview.publication.duplicateIdentities} duplicate identities · {preview.publication.invalidGrades} invalid grades ·{" "}
                    {preview.publication.ambiguousValues} ambiguous values
                    {preview.publication.voided > 0 ? ` · ${preview.publication.voided} set aside — never published` : ""}
                    {preview.publication.missingCourseCells !== null
                      ? ` · ${preview.publication.missingCourseCells} blank course cells`
                      : ""}
                  </p>
                  {preview.pairing ? (
                    <div className="mt-3 space-y-2">
                      <p className="type-sm text-muted">
                        Page check: {preview.pairing.pairs.length} page pair(s) ·{" "}
                        {preview.pairing.misalignedPairs} don&apos;t line up · {preview.pairing.totalStudents} students ·{" "}
                        {preview.pairing.singleSideStudents.length} on one side only
                        {preview.pairing.schemaApplied ? " · course list checked" : " · no course list for this examination"}
                      </p>
                      <ul className="space-y-1 type-sm text-muted">
                        {preview.pairing.pairs.map((pair) => (
                          <li key={pair.oddPage}>
                            Pages {pair.oddPage}{pair.evenPage !== null ? `–${pair.evenPage}` : " (no partner page)"}:{" "}
                            {pair.oddRolls.length} + {pair.evenRolls.length} students, {pair.commonRolls.length} on both pages —{" "}
                            {pair.aligned ? "aligned" : "don't line up — review before publishing"}
                            {pair.unknownCourses.length > 0 ? ` · unknown course(s): ${pair.unknownCourses.join(", ")}` : ""}
                            {pair.missingSchemaCourses.length > 0 ? ` · missing course(s): ${pair.missingSchemaCourses.join(", ")}` : ""}
                          </li>
                        ))}
                      </ul>
                      {/* CB-2: per-pair audited overrides. A misaligned
                          or truncated pair blocks publication until an
                          override with a reason is recorded; pairs with
                          duplicate keys or unknown courses can never be
                          overridden — correct them instead. */}
                      {pairs.length > 0 ? (
                        <div className="mt-3 space-y-3 border-t border-line pt-3">
                          {pairs.map((p) => {
                            const canOverride =
                              (!p.aligned || p.evenPage === null) &&
                              p.duplicateKeys.length === 0 &&
                              p.unknownCourses.length === 0;
                            return (
                              <div key={p.id} className="space-y-2">
                                <p className="type-sm text-fg">
                                  Pages {p.oddPage}{p.evenPage !== null ? `–${p.evenPage}` : " (no even partner)"}:{" "}
                                  {p.aligned ? "aligned" : "misaligned"}
                                  {p.overridden ? ` · overridden — ${p.overrideReason ?? ""}` : ""}
                                  {!canOverride && !p.overridden && (p.duplicateKeys.length > 0 || p.unknownCourses.length > 0)
                                    ? " · cannot be overridden — correct the duplicates / unknown courses first"
                                    : ""}
                                </p>
                                {canOverride && !p.overridden ? (
                                  <div className="flex flex-wrap gap-2">
                                    <input
                                      value={overrideReason[p.id] ?? ""}
                                      onChange={(e) => setOverrideReason((prev) => ({ ...prev, [p.id]: e.target.value }))}
                                      placeholder="Override reason (recorded in the audit log)"
                                      className="min-w-64 flex-1 rounded-lg border border-line bg-bg px-3 py-2 type-sm text-fg focus:outline-none"
                                    />
                                    <Button
                                      variant="secondary"
                                      className="h-9 px-3.5 text-xs"
                                      disabled={overridingId === p.id}
                                      onClick={() => void handleOverride(p.id)}
                                    >
                                      {overridingId === p.id ? "Overriding…" : "Override this pair"}
                                    </Button>
                                  </div>
                                ) : null}
                              </div>
                            );
                          })}
                        </div>
                      ) : null}
                    </div>
                  ) : pairingNoteVisible(preview.upload.status, jobState, false) ? (
                    <p className="mt-2 type-sm text-muted">
                      No page check for this upload — it was read before this check was added. Read it again to generate one.
                    </p>
                  ) : null}
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                {isStalled || isFailed ? (
                  <Button variant="secondary" className="h-9 px-3.5 text-xs" disabled={resuming} onClick={() => void handleResumeExtraction(preview.upload.id)}>{resuming ? "Reading again…" : "Try reading again"}</Button>
                ) : null}
                <Button
                  variant="secondary"
                  className="h-9 px-3.5 text-xs"
                  disabled={rematchingPending || preview.upload.status === "processing" || preview.upload.status === "failed"}
                  title="Re-run pending records: create missing courses from the PDF, link students who have since registered and activated, and fill resolved ids on inconsistent records. Ambiguous and duplicate records are left for you."
                  onClick={() => void handleRematchPending()}
                >
                  {rematchingPending ? "Re-matching…" : "Re-match pending"}
                </Button>
                <Button
                  className="h-9 px-3.5 text-xs"
                  disabled={publishing || !preview.accounting.publishable || preview.upload.status === "processing" || preview.upload.status === "failed"}
                  title={
                    preview.upload.status === "processing" || preview.upload.status === "failed"
                      ? "Wait for reading to finish before publishing"
                      : !preview.accounting.publishable
                        ? preview.accounting.blockedReasons.join(" ") || "Nothing is ready to publish yet"
                        : preview.accounting.pendingNote ?? undefined
                  }
                  onClick={() => void handlePublish()}
                >
                  {publishing
                    ? "Publishing…"
                    : preview.upload.status === "published"
                      ? preview.accounting.ready > 0
                        ? `Publish ${preview.accounting.ready} newly matched`
                        : "Published"
                      : preview.accounting.ready > 0
                        ? `Publish ${preview.accounting.ready} matched`
                        : "Publish results"}
                </Button>
                <Button
                  variant="secondary"
                  className="h-9 px-3.5 text-xs"
                  disabled={finalizing || preview.upload.status !== "published" || preview.policiesMissing.length > 0}
                  title={preview.policiesMissing.length > 0 ? "Fix the malformed grading policy first" : preview.upload.status !== "published" ? "Publish the results first" : "Calculated on the standard 4.00 scale over courses with known credit"}
                  onClick={() => void handleFinalize()}
                >
                  {finalizing ? "Finalising…" : "Finalise CGPA"}
                </Button>
              </div>
            </div>
            {preview.publications.length > 0 ? (
              <div className="mt-4">
                <h3 className="type-sm font-medium text-fg">Publication history</h3>
                <ul className="mt-2 space-y-1 type-sm text-muted">
                  {preview.publications.map((p) => (
                    <li key={p.id}>Published {p.publishedAt ? formatDateLabel(p.publishedAt) : "—"}{p.isCurrent ? " (current)" : ""}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>

          {/* Records table */}
          <div className="rounded-xl border border-line bg-surface p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h3 className="type-sm font-medium text-fg">Extracted records</h3>
              <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="rounded-lg border border-line bg-bg px-2.5 py-1.5 type-sm text-fg focus:outline-none">
                <option value="all">All match statuses</option>
                <option value="matched">Matched</option>
                <option value="ambiguous">Ambiguous</option>
                <option value="unknown_student">Unknown student</option>
                <option value="duplicate">Duplicate</option>
                <option value="missing_field">Missing field</option>
                <option value="invalid_course">Invalid course</option>
                <option value="wrong_semester">Wrong semester</option>
                <option value="inconsistent">Inconsistent</option>
              </select>
            </div>
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-left type-sm border-collapse">
                <thead>
                  <tr className="border-b border-line text-xs font-semibold uppercase tracking-wider text-muted">
                    <th className="px-3 py-2.5 whitespace-nowrap">Student ID</th>
                    <th className="px-3 py-2.5">Course</th>
                    <th className="px-3 py-2.5">Letter grade</th>
                    <th className="px-3 py-2.5">Grade point</th>
                    <th className="px-3 py-2.5">Status</th>
                    <th className="px-3 py-2.5 text-center">Match</th>
                    <th className="px-3 py-2.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line">
                  {pageRecords.map((r) => (
                    <tr key={r.id} className="transition-ui hover:bg-sunken/40">
                      <td className="px-3 py-2.5 whitespace-nowrap tabular-nums">{r.studentIdRaw}</td>
                      <td className="px-3 py-2.5">{r.courseCodeRaw ?? "—"}{r.courseTitleRaw ? <span className="block type-xs text-muted">{r.courseTitleRaw}</span> : null}</td>
                      <td className="px-3 py-2.5">{r.letterGrade ?? "—"}</td>
                      <td className="px-3 py-2.5">{r.gradePoint === null ? "—" : String(r.gradePoint)}</td>
                      <td className="px-3 py-2.5 capitalize">{r.status}</td>
                      <td className="px-3 py-2.5 text-center whitespace-nowrap">
                        <span className={`inline-block rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${matchBadge(r.matchStatus)}`}>{r.matchStatus.replace("_", " ")}</span>
                        {r.matchNotes ? <span className="block max-w-56 truncate type-xs text-muted" title={r.matchNotes}>{r.matchNotes}</span> : null}
                      </td>
                      <td className="px-3 py-2.5 text-right whitespace-nowrap">
                        {r.isVoided ? (
                          <span className="inline-block rounded-full border border-line bg-sunken px-2.5 py-0.5 text-[11px] font-medium text-muted">Set aside</span>
                        ) : (
                          <>
                            <Button
                              variant="secondary"
                              className="h-8 px-3 text-xs"
                              disabled={r.isPublished}
                              onClick={() => {
                                setCorrecting(r.id);
                                setCorrectForm({ studentId: r.studentIdRaw, courseCode: r.courseCodeRaw ?? "", letterGrade: r.letterGrade ?? "", gradePoint: r.gradePoint === null ? "" : String(r.gradePoint), reason: "", confirmRetake: false, attemptType: r.status === "retake" || r.status === "supplementary" ? r.status : "regular" });
                              }}
                            >
                              Correct
                            </Button>{" "}
                            {r.matchStatus === "duplicate" ? (
                              <>
                                <Button
                                  variant="secondary"
                                  className="h-8 px-3 text-xs"
                                  title="Ask a Super Admin to replace the published result with this record's grades — the published result stays live until approval"
                                  onClick={() => {
                                    setRequestingReplacement(r.id);
                                    setReplacementForm({ letterGrade: r.letterGrade ?? "", gradePoint: r.gradePoint === null ? "" : String(r.gradePoint), reason: "" });
                                  }}
                                >
                                  Request replacement
                                </Button>{" "}
                              </>
                            ) : null}
                            <Button
                              variant="secondary"
                              className="h-8 px-3 text-xs"
                              disabled={r.isPublished}
                              title="Set aside this record — it stays on record but never publishes"
                              onClick={() => {
                                setVoiding(r.id);
                                setVoidReason("");
                              }}
                            >
                              Set aside
                            </Button>
                          </>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
              <p className="type-xs text-muted">
                {shownRecords.length === 0
                  ? "No records in this filter."
                  : `Showing ${safeRecordsPage * RECORDS_PER_PAGE + 1}–${Math.min((safeRecordsPage + 1) * RECORDS_PER_PAGE, shownRecords.length)} of ${shownRecords.length} records in this filter.`}{" "}
                Pending records stay unpublished: unknown students link automatically when they register and activate; ambiguous, inconsistent and duplicate records need your correction, then publish again to release them.
              </p>
              {recordPages > 1 ? (
                <div className="flex items-center gap-2">
                  <Button
                    variant="secondary"
                    className="h-8 px-3 text-xs"
                    disabled={safeRecordsPage === 0}
                    onClick={() => setRecordsPage((p) => Math.max(0, p - 1))}
                  >
                    Previous
                  </Button>
                  <span className="type-xs text-muted">
                    Page {safeRecordsPage + 1} of {recordPages}
                  </span>
                  <Button
                    variant="secondary"
                    className="h-8 px-3 text-xs"
                    disabled={safeRecordsPage >= recordPages - 1}
                    onClick={() => setRecordsPage((p) => Math.min(recordPages - 1, p + 1))}
                  >
                    Next
                  </Button>
                </div>
              ) : null}
            </div>
          </div>
        </section>
      ) : null}

      {/* D4: Skipped Records — unknown-course records are retained,
          never discarded. Once the course is created or linked, Re-match
          updates the same row in place. */}
      <section className="rounded-xl border border-line bg-surface p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="type-sm font-medium text-fg">Skipped records</h2>
          <Button variant="secondary" className="h-8 px-3 text-xs" disabled={skippedLoading} onClick={() => void loadSkipped()}>
            {skippedLoading ? "Loading…" : "Refresh"}
          </Button>
        </div>
        <p className="mt-1 type-xs text-muted">
          Records the PDF could not match to a course. They are kept with
          their original data and the reason they were skipped. Use
          “Re-match pending” on the upload to create the missing courses
          from the PDF and link them, or correct the course code here.
          Nothing here is published, and re-matching never creates a duplicate.
        </p>
        {skipped.length === 0 ? (
          <p className="mt-3 type-sm text-muted">No skipped records.</p>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full text-left type-sm border-collapse">
              <thead>
                <tr className="border-b border-line text-xs font-semibold uppercase tracking-wider text-muted">
                  <th className="px-3 py-2.5 whitespace-nowrap">Student ID</th>
                  <th className="px-3 py-2.5">Course</th>
                  <th className="px-3 py-2.5">Grade</th>
                  <th className="px-3 py-2.5">Skip reason</th>
                  <th className="px-3 py-2.5">PDF</th>
                  <th className="px-3 py-2.5 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {skipped.map((r) => (
                  <tr key={r.id} className="transition-ui hover:bg-sunken/40">
                    <td className="px-3 py-2.5 whitespace-nowrap tabular-nums">{r.studentIdRaw}</td>
                    <td className="px-3 py-2.5">{r.courseCodeRaw ?? "—"}{r.courseTitleRaw ? <span className="block type-xs text-muted">{r.courseTitleRaw}</span> : null}</td>
                    <td className="px-3 py-2.5">{r.letterGrade ?? "—"}{r.gradePoint !== null ? ` (${r.gradePoint})` : ""}</td>
                    <td className="px-3 py-2.5 type-xs text-muted">{r.matchNotes ?? "Unknown course"}</td>
                    <td className="px-3 py-2.5 type-xs text-muted">{r.uploadFilename}</td>
                    <td className="px-3 py-2.5 text-right whitespace-nowrap">
                      <Button
                        variant="secondary"
                        className="h-8 px-3 text-xs"
                        disabled={rematchingId === r.id}
                        onClick={() => void handleRematch(r.id)}
                      >
                        {rematchingId === r.id ? "Re-matching…" : "Re-match"}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* D7: replacement requests — a published result changes only
          when a Super Admin approves. Until then it stays live and
          unchanged; a rejection leaves it untouched and is recorded. */}
      <section className="rounded-xl border border-line bg-surface p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="type-sm font-medium text-fg">Replacement requests</h2>
          <Button variant="secondary" className="h-8 px-3 text-xs" disabled={replacementsLoading} onClick={() => void loadReplacements()}>
            {replacementsLoading ? "Loading…" : "Refresh"}
          </Button>
        </div>
        <p className="mt-1 type-xs text-muted">
          A re-upload of the same attempt never replaces the published
          result on its own. Each request below waits for a Super Admin
          decision; approval updates the published result and notifies
          the student, rejection leaves it exactly as published.
        </p>
        {replacements.filter((r) => r.status === "pending").length === 0 && replacements.length === 0 ? (
          <p className="mt-3 type-sm text-muted">No replacement requests.</p>
        ) : (
          <div className="mt-4 space-y-4">
            {replacements.map((r) => (
              <div key={r.id} className="rounded-lg border border-line bg-sunken/40 p-4">
                <p className="type-sm text-fg">
                  {r.studentIdRaw ?? "—"} · {r.courseCodeRaw ?? "—"}
                  {r.attemptType ? ` · ${r.attemptType}` : ""}{r.attemptNo ? ` · attempt ${r.attemptNo}` : ""} —{" "}
                  {r.currentLetterGrade ?? "—"}{r.currentGradePoint !== null ? ` (${r.currentGradePoint})` : ""} →{" "}
                  {r.proposedLetterGrade ?? "—"}{r.proposedGradePoint !== null ? ` (${r.proposedGradePoint})` : ""}
                </p>
                <p className="mt-1 type-xs text-muted">
                  Status: <span className="capitalize">{r.status}</span>
                  {r.requestReason ? ` · Request: ${r.requestReason}` : ""}
                  {r.decisionReason ? ` · Decision: ${r.decisionReason}` : ""}
                  {r.requestedAt ? ` · Requested ${formatDateLabel(r.requestedAt)}` : ""}
                </p>
                {r.status === "pending" ? (
                  <div className="mt-3 flex flex-wrap items-end gap-2">
                    <label className="block min-w-64 flex-1">
                      <span className="type-label">Decision reason (recorded in the audit log)</span>
                      <input
                        value={decisionReasons[r.id] ?? ""}
                        onChange={(e) => setDecisionReasons((prev) => ({ ...prev, [r.id]: e.target.value }))}
                        placeholder="Why approve or reject this replacement?"
                        className="mt-2 w-full rounded-lg border border-line bg-bg px-3 py-2 type-sm text-fg focus:outline-none"
                      />
                    </label>
                    <Button
                      className="h-9 px-3.5 text-xs"
                      disabled={decidingId === r.id || !(decisionReasons[r.id] ?? "").trim()}
                      onClick={() => void handleDecide(r.id, true)}
                    >
                      {decidingId === r.id ? "Deciding…" : "Approve"}
                    </Button>
                    <Button
                      variant="secondary"
                      className="h-9 px-3.5 text-xs"
                      disabled={decidingId === r.id || !(decisionReasons[r.id] ?? "").trim()}
                      onClick={() => void handleDecide(r.id, false)}
                    >
                      Reject
                    </Button>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Correction modal */}
      <Modal
        open={correcting !== null}
        onOpenChange={(open) => { if (!open) setCorrecting(null); }}
        title="Correct result record"
        description="The corrected Student ID is matched against real student profiles — never by name. A duplicate can be confirmed as a retake, which creates a new attempt instead of overwriting."
      >
        <div className="space-y-4">
          <label className="block"><span className="type-label">Student ID (Roll Number)</span>
            <input value={correctForm.studentId} onChange={(e) => setCorrectForm((f) => ({ ...f, studentId: e.target.value }))} className="mt-2 w-full rounded-lg border border-line bg-bg px-3 py-2 type-sm text-fg focus:outline-none" />
          </label>
          <label className="block"><span className="type-label">Course code</span>
            <input value={correctForm.courseCode} onChange={(e) => setCorrectForm((f) => ({ ...f, courseCode: e.target.value }))} className="mt-2 w-full rounded-lg border border-line bg-bg px-3 py-2 type-sm text-fg focus:outline-none" />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="block"><span className="type-label">Letter grade</span>
              <input value={correctForm.letterGrade} onChange={(e) => setCorrectForm((f) => ({ ...f, letterGrade: e.target.value }))} className="mt-2 w-full rounded-lg border border-line bg-bg px-3 py-2 type-sm text-fg focus:outline-none" placeholder="e.g. A-" />
            </label>
            <label className="block"><span className="type-label">Grade point</span>
              <input value={correctForm.gradePoint} onChange={(e) => setCorrectForm((f) => ({ ...f, gradePoint: e.target.value }))} className="mt-2 w-full rounded-lg border border-line bg-bg px-3 py-2 type-sm text-fg focus:outline-none" placeholder="e.g. 3.5" />
            </label>
          </div>
          {/* D1: the attempt type is part of the result identity —
              Regular 1, Retake 1 and Supplementary 1 are different
              results. The Admin selects it when the PDF did not
              determine it (or determined it wrong). */}
          <label className="block"><span className="type-label">Attempt type</span>
            <select
              value={correctForm.attemptType}
              onChange={(e) => setCorrectForm((f) => ({ ...f, attemptType: e.target.value as "" | "regular" | "retake" | "supplementary" }))}
              className="mt-2 w-full rounded-lg border border-line bg-bg px-3 py-2 type-sm text-fg focus:outline-none"
            >
              <option value="regular">Regular</option>
              <option value="retake">Retake</option>
              <option value="supplementary">Supplementary</option>
            </select>
          </label>
          <label className="flex items-center gap-2 type-sm text-fg">
            <input type="checkbox" checked={correctForm.confirmRetake} onChange={(e) => setCorrectForm((f) => ({ ...f, confirmRetake: e.target.checked }))} />
            Confirm as a retake (new attempt — never overwrites attempt 1)
          </label>
          <label className="block"><span className="type-label">Reason (recorded in the correction history)</span>
            <input value={correctForm.reason} onChange={(e) => setCorrectForm((f) => ({ ...f, reason: e.target.value }))} className="mt-2 w-full rounded-lg border border-line bg-bg px-3 py-2 type-sm text-fg focus:outline-none" />
          </label>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" className="h-9 px-3.5 text-xs" onClick={() => setCorrecting(null)}>Cancel</Button>
            <Button className="h-9 px-3.5 text-xs" disabled={!correcting} onClick={() => correcting && void handleCorrect(correcting)}>Save correction</Button>
          </div>
        </div>
      </Modal>

      {/* Set-aside modal (0032): an unpublished record that turns out to be
          spurious is set aside, never deleted — the row stays for audit
          but is excluded from validation counts and publication. */}
      <Modal
        open={voiding !== null}
        onOpenChange={(open) => { if (!open) setVoiding(null); }}
        title="Set aside result record"
        description="The record is kept on file but will never publish, and it stops counting against its page pair. A published record cannot be set aside — use republication instead."
      >
        <div className="space-y-4">
          <label className="block"><span className="type-label">Reason (recorded in the audit log)</span>
            <input value={voidReason} onChange={(e) => setVoidReason(e.target.value)} className="mt-2 w-full rounded-lg border border-line bg-bg px-3 py-2 type-sm text-fg focus:outline-none" placeholder="e.g. misread row, no such student on the sheet" />
          </label>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" className="h-9 px-3.5 text-xs" onClick={() => setVoiding(null)}>Cancel</Button>
            <Button className="h-9 px-3.5 text-xs" disabled={!voiding || !voidReason.trim()} onClick={() => voiding && void handleVoid(voiding)}>Set aside record</Button>
          </div>
        </div>
      </Modal>

      {/* D7: request a replacement from a duplicate record. The
          published result stays live and unchanged until a Super
          Admin approves — this only files the request. The proposed
          values start as the duplicate record's own grades. */}
      <Modal
        open={requestingReplacement !== null}
        onOpenChange={(open) => { if (!open) setRequestingReplacement(null); }}
        title="Request a replacement"
        description="The published result stays live until a Super Admin approves this request. A rejection leaves it exactly as published."
      >
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <label className="block"><span className="type-label">Proposed letter grade</span>
              <input value={replacementForm.letterGrade} onChange={(e) => setReplacementForm((f) => ({ ...f, letterGrade: e.target.value }))} className="mt-2 w-full rounded-lg border border-line bg-bg px-3 py-2 type-sm text-fg focus:outline-none" placeholder="e.g. A" />
            </label>
            <label className="block"><span className="type-label">Proposed grade point</span>
              <input value={replacementForm.gradePoint} onChange={(e) => setReplacementForm((f) => ({ ...f, gradePoint: e.target.value }))} className="mt-2 w-full rounded-lg border border-line bg-bg px-3 py-2 type-sm text-fg focus:outline-none" placeholder="e.g. 3.75" />
            </label>
          </div>
          <label className="block"><span className="type-label">Reason (recorded in the audit log)</span>
            <input value={replacementForm.reason} onChange={(e) => setReplacementForm((f) => ({ ...f, reason: e.target.value }))} className="mt-2 w-full rounded-lg border border-line bg-bg px-3 py-2 type-sm text-fg focus:outline-none" placeholder="e.g. transcript correction from the department" />
          </label>
          <div className="flex justify-end gap-2">
            <Button variant="secondary" className="h-9 px-3.5 text-xs" onClick={() => setRequestingReplacement(null)}>Cancel</Button>
            <Button className="h-9 px-3.5 text-xs" disabled={!requestingReplacement || !replacementForm.reason.trim()} onClick={() => requestingReplacement && void handleRequestReplacement(requestingReplacement)}>Request replacement</Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
