/**
 * Faculty results (Phase 2D, PDF p. 4).
 *
 * One batch + section at a time — the page heading is "Batch
 * ( section )", exactly as the wireframe — with one per-course
 * summary card: Course Name (code alongside, since names alone can
 * repeat) | Total Students / Passed / Failed | grade distribution
 * (A+ / A / A- / B+ / … / F*(R) / F*(S)).
 *
 * The data is the server-filtered summary for the signed-in faculty
 * member only (`GET /faculty/results`): the page takes no
 * batch/section/offering parameter and never filters client-side —
 * the Batch/Section selectors offer only the faculty member's own
 * assigned courses. Aggregates only: no per-student marks appear on
 * this page (per-student marks remain the marks-sheet surface).
 *
 * Pass/fail is BLOCKED, not invented: until the grading policy is
 * configured, the cards show totals and the distribution from stored
 * grades, with "Passed / Failed" replaced by the blocked notice.
 *
 * Download: a single top-level Download button (one workbook per
 * batch/section, one sheet per course) downloads the `.xlsx`
 * workbook for the selected batch + section (Phase 2E,
 * `GET /faculty/sections/:id/results.xlsx`, anchored on the first
 * shown course's section-course id) — aggregate-only, generated
 * from the latest published records at request time.
 */
import { useMemo, useState } from "react";
import { EmptyState } from "@/components/empty-state";
import { PageHeader } from "@/components/page-header";
import { errMsg, facultyDownload, facultyGet, useFacultyLoad } from "./faculty-api";
import { FacultyGate } from "./faculty-register-page";
import type { FacultyResults } from "@/lib/faculty/services/result-summary";
import { GRADE_DISTRIBUTION_ORDER } from "@/lib/results/result-schema";

const BTN_GHOST =
  "rounded-md border border-line px-4 py-2 text-sm font-medium disabled:opacity-50";
const INPUT =
  "w-full rounded-md border border-line bg-bg px-3 py-2 text-sm outline-none focus:border-accent";

export function FacultyResultsPage() {
  const results = useFacultyLoad(
    () => facultyGet<FacultyResults>("/faculty/results"),
    [],
  );
  const [dlError, setDlError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [batch, setBatch] = useState("");
  const [section, setSection] = useState("");

  const data = results.data;
  const summaries = data?.summaries ?? [];
  const batches = useMemo(
    () =>
      [...new Set(summaries.map((s) => (s.batchNo === null ? "" : String(s.batchNo))))].filter(
        Boolean,
      ),
    [summaries],
  );
  const sections = useMemo(
    () =>
      [
        ...new Set(
          summaries
            .filter((s) => (s.batchNo === null ? "" : String(s.batchNo)) === batch)
            .map((s) => s.section ?? ""),
        ),
      ].filter(Boolean),
    [summaries, batch],
  );
  const shown = useMemo(
    () =>
      summaries.filter(
        (s) =>
          (s.batchNo === null ? "" : String(s.batchNo)) === batch &&
          s.section === section,
      ),
    [summaries, batch, section],
  );

  // The workbook is anchored on a section course of the selected
  // batch + section (the endpoint derives the batch/section from
  // it). Offerings assigned only via the host-profile pointer have
  // no anchor, so the button stays unavailable until a linked
  // course is shown — never a dead button that looks live.
  const downloadSectionCourseId =
    shown.find((s) => s.sectionCourseId !== null)?.sectionCourseId ?? null;

  return (
    <FacultyGate>
      <div className="flex flex-col gap-6">
        <PageHeader
          kicker="Faculty"
          title="Result"
          lede="Per-course result summaries for your assigned classes, from officially published results only. Select a batch, then a section."
          actions={
            <div className="flex flex-col items-end gap-1">
              <button
                className={BTN_GHOST}
                disabled={downloading || downloadSectionCourseId === null}
                title={
                  downloadSectionCourseId === null
                    ? "Select a batch and section with an assigned course to download the workbook"
                    : "Download the workbook for this batch and section (.xlsx)"
                }
                onClick={() => {
                  if (downloadSectionCourseId === null) return;
                  setDlError(null);
                  setDownloading(true);
                  void facultyDownload(
                    `/faculty/sections/${downloadSectionCourseId}/results.xlsx`,
                    `results-${batch}-${section}.xlsx`,
                  )
                    .catch((e) => setDlError(errMsg(e)))
                    .finally(() => setDownloading(false));
                }}
              >
                {downloading ? "Downloading…" : "Download (.xlsx)"}
              </button>
              {dlError ? (
                <p className="max-w-64 text-right text-xs text-danger">{dlError}</p>
              ) : null}
            </div>
          }
        />

        {results.loading && !data ? (
          <div className="flex flex-col gap-3" aria-label="Loading your results">
            <div className="h-10 animate-pulse rounded-md bg-surface" />
            <div className="h-24 animate-pulse rounded-md bg-surface" />
            <p className="text-sm text-muted">Loading your results…</p>
          </div>
        ) : results.error ? (
          <EmptyState title="Your results could not be loaded." body={errMsg(results.error)} />
        ) : summaries.length === 0 ? (
          <EmptyState
            title="No published results yet"
            body="Once the registrar publishes results for your assigned courses, the per-course summaries will appear here."
          />
        ) : (
          <>
            <section className="rounded-md border border-line bg-surface p-5">
              <div className="grid gap-3 md:grid-cols-2">
                <label className="block text-sm font-medium">
                  Batch
                  <select
                    id="results-batch"
                    value={batch}
                    onChange={(e) => {
                      setBatch(e.target.value);
                      setSection("");
                    }}
                    className={INPUT}
                  >
                    <option value="">Select a batch</option>
                    {batches.map((b) => (
                      <option key={b} value={b}>
                        {b}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block text-sm font-medium">
                  Section
                  <select
                    id="results-section"
                    value={section}
                    disabled={!batch}
                    onChange={(e) => setSection(e.target.value)}
                    className={INPUT}
                  >
                    <option value="">Select a section</option>
                    {sections.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            </section>

            {data?.passFailBlockedReason ? (
              <p className="rounded-md border border-line bg-surface px-4 py-3 text-sm text-muted" role="status">
                {data.passFailBlockedReason}
              </p>
            ) : null}

            {!batch || !section ? (
              <EmptyState
                title="Select a batch and a section"
                body="The result summaries are shown one batch and section at a time."
              />
            ) : shown.length === 0 ? (
              <EmptyState
                title={`No assigned courses in Batch ${batch}`}
                body="You have no assigned courses for this batch and section."
              />
            ) : (
              <>
                <h2 className="text-base font-semibold">
                  Batch {batch} ({section})
                </h2>
                <div className="flex flex-col gap-4">
                  {shown.map((s) => (
                    <article
                      key={s.offeringId}
                      className="rounded-md border border-line bg-surface p-5"
                    >
                      <div className="flex flex-wrap items-baseline justify-between gap-2">
                        <h3 className="text-base font-semibold">
                          {s.courseTitle ?? s.courseCode ?? "—"}
                          {s.courseCode ? (
                            <span className="ml-2 text-sm font-normal text-muted">
                              {s.courseCode}
                            </span>
                          ) : null}
                        </h3>
                        <p className="text-sm text-muted">
                          {s.semesterName ?? ""}
                          {s.sessionName ? ` · ${s.sessionName}` : ""}
                          {s.publishedAt ? ` · published ${s.publishedAt.slice(0, 10)}` : ""}
                        </p>
                      </div>
                      <dl className="mt-3 grid grid-cols-3 gap-3 text-sm">
                        <div>
                          <dt className="text-xs font-semibold uppercase tracking-wider text-muted">
                            Total students
                          </dt>
                          <dd className="mt-1 text-lg font-semibold tabular-nums">
                            {s.totalStudents}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-xs font-semibold uppercase tracking-wider text-muted">
                            Passed
                          </dt>
                          <dd className="mt-1 text-lg font-semibold tabular-nums">
                            {s.passed === null ? "—" : s.passed}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-xs font-semibold uppercase tracking-wider text-muted">
                            Failed
                          </dt>
                          <dd className="mt-1 text-lg font-semibold tabular-nums">
                            {s.failed === null ? "—" : s.failed}
                          </dd>
                        </div>
                      </dl>
                      {s.passed === null ? (
                        <p className="mt-2 text-xs text-muted">
                          Pass/fail unavailable — the grading policy is not configured.
                        </p>
                      ) : null}
                      <div className="mt-4">
                        <h4 className="text-xs font-semibold uppercase tracking-wider text-muted">
                          Grade distribution
                        </h4>
                        <ul className="mt-2 grid grid-cols-3 gap-2 text-sm sm:grid-cols-4">
                          {GRADE_DISTRIBUTION_ORDER.filter(
                            (g) => (s.distribution[g] ?? 0) > 0,
                          ).map((g) => (
                            <li
                              key={g}
                              className="flex items-baseline justify-between gap-2 rounded-md border border-line px-3 py-2"
                            >
                              <span className="font-medium">{g}</span>
                              <span className="tabular-nums">{s.distribution[g]}</span>
                            </li>
                          ))}
                          {GRADE_DISTRIBUTION_ORDER.every(
                            (g) => (s.distribution[g] ?? 0) === 0,
                          ) ? (
                            <li className="text-muted">No published grades yet.</li>
                          ) : null}
                        </ul>
                      </div>
                    </article>
                  ))}
                </div>
              </>
            )}
          </>
        )}
      </div>
    </FacultyGate>
  );
}

export default FacultyResultsPage;
