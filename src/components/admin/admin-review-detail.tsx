import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Field, TextArea } from "@/components/ui/field";
import { Modal } from "@/components/ui/modal";
import { formatDateLabel } from "@/lib/format";
import {
  decideApplication,
  fetchAuditLog,
  fetchIdImage,
  fetchIdImageBytes,
  claimApplication,
  resendApprovalEmail,
  type ApplicationDetail,
  type AuditLogEntry,
} from "@/lib/admin-review";
import type { ReviewStatus } from "@/lib/admin/review-decisions";

/**
 * Read-only audit trail for one application. Renders only action / actor /
 * time, plus the `reason`, `side`, and `file_id` fields of the audit
 * metadata — no other metadata is shown. Fetched on demand when the
 * detail view opens; a failed load shows an error, never stale rows.
 */
function AuditTrail({ applicationId }: { applicationId: string }) {
  const [entries, setEntries] = useState<AuditLogEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setEntries(null);
    setError(null);
    fetchAuditLog(applicationId)
      .then((rows) => {
        if (!cancelled) setEntries(rows);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load audit log.");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [applicationId]);

  // Only these metadata fields are ever rendered — the rest of the
  // metadata blob (if any) stays server-side.
  function auditDetail(entry: AuditLogEntry): string | null {
    const metadata = entry.metadata;
    if (metadata == null || typeof metadata !== "object" || Array.isArray(metadata)) {
      return null;
    }
    const parts: string[] = [];
    const reason = (metadata as Record<string, unknown>).reason;
    if (typeof reason === "string" && reason) parts.push(reason);
    const side = (metadata as Record<string, unknown>).side;
    if (typeof side === "string" && side) parts.push(`side: ${side}`);
    const fileId = (metadata as Record<string, unknown>).file_id;
    if (typeof fileId === "string" && fileId) parts.push(`file: ${fileId}`);
    return parts.length > 0 ? parts.join(" · ") : null;
  }

  return (
    <section>
      <h3 className="type-xs font-semibold uppercase tracking-wider text-muted mb-2">
        Audit Trail
      </h3>
      {error ? (
        <p className="type-sm text-danger">{error}</p>
      ) : entries === null ? (
        <p className="type-sm text-muted">Loading audit trail…</p>
      ) : entries.length === 0 ? (
        <p className="type-sm text-muted">No audit entries recorded for this application.</p>
      ) : (
        <ul className="space-y-2">
          {entries.map((entry) => {
            const detail = auditDetail(entry);
            return (
              <li
                key={entry.id}
                className="rounded-lg border border-line bg-sunken/40 px-3 py-2 type-sm"
              >
                <span className="font-medium">{entry.action}</span>
                {detail ? <span className="text-muted"> · {detail}</span> : null}
                <span className="block type-xs text-muted">
                  {entry.actorId ?? "Unknown actor"}
                  {entry.createdAt ? ` · ${formatDateLabel(entry.createdAt)}` : ""}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

interface AdminReviewDetailProps {
  application: ApplicationDetail | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called after a decision/claim succeeds so the parent can reload the queue. */
  onDecided: () => void;
}

function statusLabel(status: ReviewStatus): string {
  return status.replaceAll("_", " ");
}

function getStatusBadge(status: ReviewStatus): string {
  switch (status) {
    case "pending_review":
      return "border-rose-500/30 bg-rose-50 text-rose-700 dark:bg-rose-950/40 dark:text-rose-400";
    case "manual_review":
    case "pending_email_verification":
      // `pending_email_verification` is legacy (rows approved under the
      // removed activation workflow; migration 0019 normalises them to
      // `approved`). It renders amber like an in-progress state.
      return "border-amber-500/30 bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-400";
    case "approved":
    case "active":
    case "auto_verified":
      return "border-emerald-500/30 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400";
    case "rejected":
    case "verification_failed":
      return "border-line bg-sunken text-muted";
    default:
      return "border-line bg-sunken text-muted";
  }
}

function IdImage({
  applicationId,
  side,
  hasDocument,
}: {
  applicationId: string;
  side: "front" | "back";
  hasDocument: boolean;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [fallbackUsed, setFallbackUsed] = useState(false);

  useEffect(() => {
    // Load on demand only, through the authorized image endpoint — an
    // expiring signed URL minted after the admin check, never a public URL,
    // never localStorage. The URL itself is never persisted. When the
    // storage driver cannot mint a URL (local dev), fall back to the
    // authenticated bytes endpoint, which streams the same image after
    // the same admin check and audit row; the bytes are rendered as a
    // data URL and discarded when this view unmounts.
    if (!hasDocument) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setSrc(null);
    setFallbackUsed(false);
    fetchIdImage(applicationId, side)
      .then(async (result) => {
        if (cancelled) return;
        if (result.signedUrl) {
          setSrc(result.signedUrl);
          return;
        }
        const bytes = await fetchIdImageBytes(applicationId, side);
        if (cancelled) return;
        setSrc(`data:${bytes.contentType};base64,${bytes.base64}`);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load ID image.");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [applicationId, side, hasDocument]);

  // If the signed-URL image fails to load or decode (e.g. the signed
  // URL itself is unusable), fall back to the authorized bytes endpoint
  // and render as a data URL. Only once — a second failure shows an
  // error instead of looping.
  async function handleImgError() {
    if (fallbackUsed) {
      setError("ID image could not be displayed.");
      setSrc(null);
      return;
    }
    setFallbackUsed(true);
    try {
      const bytes = await fetchIdImageBytes(applicationId, side);
      setSrc(`data:${bytes.contentType};base64,${bytes.base64}`);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to load ID image.");
      setSrc(null);
    }
  }

  return (
    <div>
      <p className="type-xs font-medium text-muted uppercase tracking-wider mb-2">
        ID Card · {side}
      </p>
      <div className="overflow-hidden rounded-lg border border-line bg-sunken/40">
        {!hasDocument ? (
          <p className="px-4 py-8 text-center type-sm text-muted">
            No {side} image was submitted.
          </p>
        ) : loading ? (
          <p className="px-4 py-8 text-center type-sm text-muted">Loading secure image…</p>
        ) : error ? (
          <p className="px-4 py-8 text-center type-sm text-danger">{error}</p>
        ) : src ? (
          <img src={src} alt={`ID card ${side}`} className="w-full object-contain" onError={handleImgError} />
        ) : null}
      </div>
    </div>
  );
}

export function AdminReviewDetail({
  application,
  open,
  onOpenChange,
  onDecided,
}: AdminReviewDetailProps) {
  const [reason, setReason] = useState("");
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [resending, setResending] = useState(false);
  const [confirmApproveOpen, setConfirmApproveOpen] = useState(false);

  // Reset the decision form whenever a different application is opened.
  useEffect(() => {
    if (open) {
      setReason("");
      setReasonError(null);
      setConfirmApproveOpen(false);
    }
  }, [open, application?.id]);

  if (!application) return null;
  const decidable =
    application.status === "pending_review" || application.status === "manual_review";

  async function handleDecide(decision: "APPROVED" | "REJECTED") {
    if (!application) return;
    if (decision === "REJECTED" && reason.trim().length === 0) {
      setReasonError("A reason is required to reject an application.");
      return;
    }
    setReasonError(null);
    setSubmitting(true);
    try {
      const result = await decideApplication(application.id, {
        decision,
        reason: reason.trim(),
      });
      if (decision === "APPROVED") {
        if (!result.emailSent) {
          // The approval itself stands, but the approval email did not
          // go out — keep the detail open so the admin can resend it.
          toast.error(
            `Application approved, but the approval email could not be sent: ${result.emailError ?? "Unknown error"}. Use Resend Approval Email to try again.`,
          );
          setConfirmApproveOpen(false);
          onDecided();
          return;
        }
        toast.success("Application approved. The student can now log in.");
      } else {
        toast.success("Application rejected.");
      }
      if (result.emailPendingReason) {
        toast.info(result.emailPendingReason);
      }
      setConfirmApproveOpen(false);
      onDecided();
      onOpenChange(false);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Decision failed.";
      setReasonError(message);
      toast.error(message);
    } finally {
      setSubmitting(false);
    }
  }

  async function handleResendApprovalEmail() {
    if (!application) return;
    setResending(true);
    try {
      const result = await resendApprovalEmail(application.id);
      if (result.emailSent) {
        toast.success("Approval email resent.");
      } else {
        toast.error(
          result.emailError
            ? `Could not resend the approval email: ${result.emailError}`
            : "Could not resend the approval email.",
        );
      }
      onDecided();
    } catch (err) {
      toast.error(
        err instanceof Error ? err.message : "Could not resend the approval email.",
      );
    } finally {
      setResending(false);
    }
  }

  async function handleClaim() {
    if (!application) return;
    setSubmitting(true);
    try {
      await claimApplication(application.id, true);
      toast.success("Application marked in review.");
      onDecided();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Failed to mark in review.");
    } finally {
      setSubmitting(false);
    }
  }

  const fields: Array<[string, string | null]> = [
    ["Full name", application.name],
    ["Email", application.email],
    ["Phone", application.phone],
    ["University", application.university],
    ["Department", application.department],
    ["Batch", application.batch],
    ["Student ID", application.studentId],
    ["Address", application.address],
  ];

  return (
    <>
      <Modal
        open={open}
        onOpenChange={onOpenChange}
        wide
        title={application.name ?? "Application Details"}
        description={`Submitted ${formatDateLabel(application.submittedAt)} · Student ID ${application.studentId ?? "—"}`}
      >
        <div className="space-y-6">
          {/* Status */}
          <div className="flex flex-wrap items-center gap-3">
            <span
              className={`inline-block rounded-full border px-2.5 py-0.5 text-[11px] font-medium capitalize ${getStatusBadge(application.status)}`}
            >
              {statusLabel(application.status)}
            </span>
            {/* G1 — display only: whether the applicant's email is
                verified. Approval itself verifies it (owner correction
                2026-11-30): an approved student can log in directly.
                No action is offered here. */}
            <span
              className={`inline-block rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${
                application.emailVerified
                  ? "border-emerald-500/30 bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-400"
                  : "border-amber-500/30 bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-400"
              }`}
            >
              {application.emailVerified ? "Email verified" : "Email not verified"}
            </span>
            {application.decidedBy ? (
              <span className="type-xs text-muted">
                Decided by {application.decidedBy}
                {application.decidedAt ? ` · ${formatDateLabel(application.decidedAt)}` : ""}
              </span>
            ) : null}
          </div>

          {/* Registration fields */}
          <section>
            <h3 className="type-xs font-semibold uppercase tracking-wider text-muted mb-2">
              Registration Details
            </h3>
            <dl className="grid grid-cols-1 gap-x-4 gap-y-3 rounded-lg border border-line bg-sunken/40 p-4 sm:grid-cols-2">
              {fields.map(([label, value]) => (
                <div key={label}>
                  <dt className="type-xs text-muted">{label}</dt>
                  <dd className="mt-0.5 type-sm text-fg break-words">{value ?? "—"}</dd>
                </div>
              ))}
            </dl>
          </section>

          {/* ID images — authorized endpoint only */}
          <section>
            <h3 className="type-xs font-semibold uppercase tracking-wider text-muted mb-2">
              ID Card Images
            </h3>
            <p className="type-xs text-muted mb-3">
              Loaded through the authorized admin image endpoint only — a
              signed URL where the storage driver supports one, otherwise
              the same image streamed as bytes after the same check. Images
              are never cached and never stored in the browser.
            </p>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <IdImage
                applicationId={application.id}
                side="front"
                hasDocument={Boolean(application.documents.front)}
              />
              <IdImage
                applicationId={application.id}
                side="back"
                hasDocument={Boolean(application.documents.back)}
              />
            </div>
          </section>

          {/* Approval email — shown once the application is approved
              (or is a legacy `pending_email_verification` / `active`
              row from the removed activation workflow). The plain
              approval email is sent on approval and tells the student
              they can now log in with their existing email and
              password — there is no activation link or code. */}
          {(application.status === "approved" ||
            application.status === "pending_email_verification" ||
            application.status === "active") && (
            <section>
              <h3 className="type-xs font-semibold uppercase tracking-wider text-muted mb-2">
                Approval Email
              </h3>
              {application.activationEmailStatus === "failed" ? (
                <div className="rounded-lg border border-danger/40 bg-danger/5 px-3 py-3 space-y-2">
                  <p className="type-sm text-danger font-medium">
                    The approval email could not be sent.
                  </p>
                  {application.activationEmailError ? (
                    <p className="type-sm text-fg break-words">
                      {application.activationEmailError}
                    </p>
                  ) : null}
                  {application.activationEmailSentAt ? (
                    <p className="type-xs text-muted">
                      Last attempt {formatDateLabel(application.activationEmailSentAt)}
                    </p>
                  ) : null}
                  <Button
                    variant="secondary"
                    onClick={handleResendApprovalEmail}
                    disabled={resending}
                  >
                    {resending ? "Resending…" : "Resend Approval Email"}
                  </Button>
                </div>
              ) : application.activationEmailStatus === "sent" ? (
                <div className="space-y-2">
                  <p className="type-sm text-fg">
                    Approval email sent
                    {application.activationEmailSentAt
                      ? ` · ${formatDateLabel(application.activationEmailSentAt)}`
                      : ""}
                  </p>
                  {application.status === "approved" ? (
                    <Button
                      variant="secondary"
                      onClick={handleResendApprovalEmail}
                      disabled={resending}
                    >
                      {resending ? "Resending…" : "Resend Approval Email"}
                    </Button>
                  ) : null}
                </div>
              ) : (
                <div className="space-y-2">
                  <p className="type-sm text-muted">
                    No approval email has been sent for this application yet.
                  </p>
                  {application.status === "approved" ? (
                    <Button
                      variant="secondary"
                      onClick={handleResendApprovalEmail}
                      disabled={resending}
                    >
                      {resending ? "Resending…" : "Resend Approval Email"}
                    </Button>
                  ) : null}
                </div>
              )}
            </section>
          )}
          {application.decisionReason ? (
            <p className="rounded-lg border border-line bg-sunken/40 px-3 py-2 type-sm text-fg">
              <span className="font-medium">Decision note: </span>
              {application.decisionReason}
            </p>
          ) : null}

          {/* Prior reviews */}
          {application.reviews.length > 0 ? (
            <section>
              <h3 className="type-xs font-semibold uppercase tracking-wider text-muted mb-2">
                Review History
              </h3>
              <ul className="space-y-2">
                {application.reviews.map((review) => (
                  <li
                    key={review.id}
                    className="rounded-lg border border-line bg-sunken/40 px-3 py-2 type-sm"
                  >
                    <span className="font-medium capitalize">{review.decision ?? "—"}</span>
                    {review.reason ? <span className="text-muted"> · {review.reason}</span> : null}
                    <span className="block type-xs text-muted">
                      {review.reviewerId ?? "Unknown reviewer"}
                      {review.createdAt ? ` · ${formatDateLabel(review.createdAt)}` : ""}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {/* Audit trail — read-only */}
          <AuditTrail applicationId={application.id} />

          {/* Decision */}
          {decidable ? (
            <section className="border-t border-line pt-4">
              <Field
                label="Decision reason"
                htmlFor="review-decision-reason"
                hint="Required to reject. Optional note when approving — stored with the decision."
                error={reasonError ?? undefined}
              >
                <TextArea
                  id="review-decision-reason"
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  placeholder="e.g. ID photo does not match the registered name…"
                  disabled={submitting}
                />
              </Field>
              <div className="mt-4 flex flex-wrap justify-end gap-2">
                {application.status === "pending_review" ? (
                  <Button
                    variant="secondary"
                    onClick={handleClaim}
                    disabled={submitting}
                  >
                    Mark In Review
                  </Button>
                ) : null}
                <Button
                  variant="danger"
                  onClick={() => handleDecide("REJECTED")}
                  disabled={submitting}
                >
                  Reject
                </Button>
                <Button
                  variant="primary"
                  onClick={() => setConfirmApproveOpen(true)}
                  disabled={submitting}
                >
                  Approve
                </Button>
              </div>
            </section>
          ) : (
            <p className="border-t border-line pt-4 type-sm text-muted">
              This application is {statusLabel(application.status)} and can no longer be
              decided.
            </p>
          )}
        </div>
      </Modal>

      {/* Approve confirmation — same two-step pattern as delete confirm */}
      <Modal
        open={confirmApproveOpen}
        onOpenChange={setConfirmApproveOpen}
        title="Approve Application"
        description={
          application.name
            ? `Approve ${application.name} (${application.studentId ?? "no student ID"})?`
            : "Approve this application?"
        }
      >
        <div className="flex flex-col gap-4">
          <p className="type-sm text-muted">
            Approving makes the account immediately login-eligible: the
            student receives an approval email and can log in directly
            with the email and password they registered with. No
            activation link or code is involved. This decision is
            terminal and cannot be undone from this screen.
            {reason.trim()
              ? " Your note will be stored with the decision."
              : ""}
          </p>
          <div className="flex justify-end gap-3 pt-2">
            <Button
              variant="secondary"
              onClick={() => setConfirmApproveOpen(false)}
              disabled={submitting}
            >
              Cancel
            </Button>
            <Button
              variant="primary"
              onClick={() => handleDecide("APPROVED")}
              disabled={submitting}
            >
              Confirm Approve
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
}
