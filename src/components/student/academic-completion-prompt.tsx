/**
 * Non-blocking academic-information completion prompt (Phase 2F,
 * D-9, default: build it, non-blocking).
 *
 * Mounted on the live student pages (routine, results, attendance —
 * never the demo dashboard). An ACTIVE student with no enrollment
 * yet (approved before Batch/Section collection existed) sees this
 * card and can complete their Department / Batch / Section from the
 * DB-backed options. It NEVER blocks login or the page: it can be
 * dismissed, and the dismissal lasts only for this browser session
 * (sessionStorage) — it reappears on the next login until the
 * information is completed. Nothing is invented: the student picks
 * from what the university configured, validated server-side; when
 * no offering exists yet for the chosen batch + section, the
 * selection is stored and the enrolment stays pending for admin
 * resolution instead of failing.
 */
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { getAcademicOptions, type AcademicOptions } from "@/lib/registration-api";
import {
  fetchAcademicCompletionStatus,
  submitAcademicCompletion,
} from "@/lib/registration/academic-completion-client";

const DISMISSED_KEY = "academic-completion-dismissed";

export function AcademicCompletionPrompt() {
  const [visible, setVisible] = useState(false);
  const [academicOptions, setAcademicOptions] = useState<AcademicOptions | null>(null);
  const [optionsFailed, setOptionsFailed] = useState(false);
  const [departmentId, setDepartmentId] = useState("");
  const [batchId, setBatchId] = useState("");
  const [sectionId, setSectionId] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (typeof sessionStorage !== "undefined" && sessionStorage.getItem(DISMISSED_KEY)) {
      return;
    }
    let cancelled = false;
    fetchAcademicCompletionStatus()
      .then((status) => {
        if (!cancelled && status.needsCompletion) setVisible(true);
      })
      .catch(() => {
        // The prompt is advisory: a failed status read must never
        // break the page. It simply does not appear this visit.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!visible) return;
    let cancelled = false;
    getAcademicOptions()
      .then((options) => {
        if (!cancelled) setAcademicOptions(options);
      })
      .catch(() => {
        if (!cancelled) setOptionsFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [visible]);

  if (!visible) return null;

  const academicConfigured = (academicOptions?.departments.length ?? 0) > 0;
  const batchOptions = academicConfigured
    ? (academicOptions?.batches.filter((b) =>
        academicOptions?.programs.some(
          (p) => p.id === b.programId && p.departmentId === departmentId,
        ),
      ) ?? [])
    : [];
  const sectionOptions = batchId
    ? (academicOptions?.sections.filter((s) => s.batchId === batchId) ?? [])
    : [];

  function dismiss() {
    try {
      sessionStorage.setItem(DISMISSED_KEY, "1");
    } catch {
      // sessionStorage unavailable — the prompt simply reappears.
    }
    setVisible(false);
  }

  async function handleSubmit() {
    setError(null);
    if (!departmentId || !batchId || !sectionId) {
      setError("Please choose your department, batch and section.");
      return;
    }
    setSubmitting(true);
    try {
      const result = await submitAcademicCompletion({ departmentId, batchId, sectionId });
      if (result.enrollmentPending) {
        toast.success(
          "Academic information saved. Your enrolment is pending — an administrator will enrol you once a course is scheduled for your batch and section.",
        );
      } else {
        toast.success(
          `Academic information saved — you are now enrolled in ${result.createdOfferingIds.length} course${result.createdOfferingIds.length === 1 ? "" : "s"}.`,
        );
      }
      setVisible(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save your academic information.");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <section
      aria-label="Complete your academic information"
      className="rounded-lg border border-amber-500/30 bg-amber-50 px-4 py-4 dark:bg-amber-950/40"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="type-sm font-semibold text-fg">Complete your academic information</h2>
          <p className="mt-1 type-sm text-muted">
            Your routine, results and attendance are shown from your enrolment, and we do not
            have your batch and section on file yet. Choose them below so your courses appear —
            this takes a moment and does not affect your account.
          </p>
        </div>
        <button
          type="button"
          onClick={dismiss}
          aria-label="Dismiss for this session"
          className="shrink-0 rounded px-2 py-1 type-sm text-muted hover:text-fg"
        >
          Dismiss
        </button>
      </div>

      {optionsFailed ? (
        <p className="mt-3 type-sm text-danger">
          Could not load departments, batches and sections. Please try again later.
        </p>
      ) : !academicOptions ? (
        <p className="mt-3 type-sm text-muted">Loading departments, batches and sections…</p>
      ) : !academicConfigured ? (
        <p className="mt-3 type-sm text-muted">
          The university has not set up departments, batches or sections yet. An administrator
          will enrol you once they are configured — nothing is needed from you right now.
        </p>
      ) : (
        <div className="mt-3 grid gap-3 sm:grid-cols-3">
          <label className="block">
            <span className="type-xs font-medium text-muted">Department</span>
            <select
              id="completion-departmentId"
              className="mt-1 w-full rounded-md border border-line bg-surface px-3 py-2 type-sm"
              value={departmentId}
              onChange={(e) => {
                setDepartmentId(e.target.value);
                setBatchId("");
                setSectionId("");
              }}
            >
              <option value="">Select department</option>
              {academicOptions.departments.map((d) => (
                <option key={d.id} value={d.id}>
                  {d.name}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="type-xs font-medium text-muted">Batch</span>
            <select
              id="completion-batchId"
              className="mt-1 w-full rounded-md border border-line bg-surface px-3 py-2 type-sm"
              value={batchId}
              disabled={!departmentId}
              onChange={(e) => {
                setBatchId(e.target.value);
                setSectionId("");
              }}
            >
              <option value="">Select batch</option>
              {batchOptions.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="type-xs font-medium text-muted">Section</span>
            <select
              id="completion-sectionId"
              className="mt-1 w-full rounded-md border border-line bg-surface px-3 py-2 type-sm"
              value={sectionId}
              disabled={!batchId}
              onChange={(e) => setSectionId(e.target.value)}
            >
              <option value="">Select section</option>
              {sectionOptions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}

      {error ? <p className="mt-3 type-sm text-danger">{error}</p> : null}

      {academicConfigured && !optionsFailed ? (
        <div className="mt-3">
          <Button onClick={() => void handleSubmit()} disabled={submitting}>
            {submitting ? "Saving…" : "Save academic information"}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
