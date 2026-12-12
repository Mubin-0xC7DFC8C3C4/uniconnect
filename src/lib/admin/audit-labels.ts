/**
 * Human labels for the admin panel (Part 4, owner directive
 * 2026-12-12 ~01:11 +06). The audit log stores machine action codes
 * (`routine.published`, `APPLICATION_APPROVED`, `admin.totp_enrolled`
 * …) and raw UUIDs; a registrar's panel must show plain language
 * instead. This module is the single place that mapping lives, so
 * every admin surface labels the same event the same way.
 *
 * Unknown codes fall back to a cleaned-up form of the code itself
 * (underscores/dots → spaces, first letter capitalised) — the panel
 * never shows a raw dotted code, and a code that appears in future
 * still renders instead of blanking.
 */

/** Plain-language label for an audit action code. */
export function auditActionLabel(action: string): string {
  const label = AUDIT_ACTION_LABELS[action] ?? AUDIT_ACTION_LABELS[action.toUpperCase()];
  if (label) return label;
  const cleaned = action.replace(/_/g, " ").replace(/\./g, " · ").trim();
  return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : "Activity";
}

/** Plain-language label for an audit target type (no raw IDs). */
export function auditTargetLabel(targetType: string | null | undefined): string {
  if (!targetType) return "—";
  return AUDIT_TARGET_LABELS[targetType] ?? AUDIT_TARGET_LABELS[targetType.toUpperCase()] ?? humaniseCode(targetType);
}

/** Plain-language label for a profile / application status code. */
export function statusLabel(status: string | null | undefined): string {
  if (!status) return "—";
  return STATUS_LABELS[status] ?? STATUS_LABELS[status.toUpperCase()] ?? humaniseCode(status);
}

/** Plain-language label for an academic policy key. */
export function policyLabel(key: string): string {
  return POLICY_LABELS[key] ?? POLICY_LABELS[key.toUpperCase()] ?? humaniseCode(key);
}

/** Plain-language label for a routine/result upload status code. */
export function uploadStatusLabel(status: string | null | undefined): string {
  if (!status) return "—";
  return UPLOAD_STATUS_LABELS[status] ?? UPLOAD_STATUS_LABELS[status.toUpperCase()] ?? humaniseCode(status);
}

function humaniseCode(code: string): string {
  const cleaned = code.replace(/_/g, " ").trim().toLowerCase();
  return cleaned ? cleaned.charAt(0).toUpperCase() + cleaned.slice(1) : "—";
}

const AUDIT_ACTION_LABELS: Record<string, string> = {
  // Registration / applications
  "registration.submitted": "Registration submitted",
  "registration.reregistered": "Re-registration submitted",
  "application.approved": "Application approved",
  APPLICATION_APPROVED: "Application approved",
  "application.rejected": "Application rejected",
  APPLICATION_REJECTED: "Application rejected",
  "activation_email.sent": "Activation email sent",
  "activation_email.failed": "Activation email failed",
  "activation_link.resent": "Activation link resent",
  "re_registration.grant_extra_attempt": "Extra re-registration attempt granted",
  "student.reactivated": "Student reactivated",
  "student.suspended": "Student suspended",
  "student.self_deletion.completed": "Student deleted their own account",
  "student.self_deletion.records_relinked": "Previous academic records restored",
  "self_deletion.grant_extra_cycle": "Extra self-deletion cycle granted",
  "faculty.deletion_request.approved": "Faculty deletion approved",
  "faculty.deletion_request.rejected": "Faculty deletion rejected",
  FACULTY_DELETION_REQUESTED: "Faculty deletion requested",
  FACULTY_REGISTERED: "Faculty registered",
  // Academic
  "academic.policy.updated": "Grading policy updated",
  "enrollment.created": "Enrollment created",
  "enrollment.resolved": "Enrollment resolved",
  "enrollment.auto_resolved": "Enrollment matched automatically",
  "routine.academic_seeded": "Courses and batches added from routine",
  "routine.published": "Routine published",
  "routine.restored": "Routine restored",
  "routine.publish_blocked": "Routine publish blocked",
  "routine.restore_blocked": "Routine restore blocked",
  "routine_conflict.resolved": "Routine conflict resolved",
  "routine_entry.corrected": "Routine entry corrected",
  "results.published": "Results published",
  "results.courses_auto_created": "Courses added from result sheet",
  "results.auto_linked": "Results linked to student automatically",
  "results.publish_blocked": "Results publish blocked",
  "results.publish_refused": "Results publish refused",
  "results.record_corrected": "Result record corrected",
  "results.record_voided": "Result record set aside",
  "results.pair_overridden": "Page pairing overridden",
  "results.replacement_requested": "Result replacement requested",
  "results.replacement_approved": "Result replacement approved",
  "results.replacement_rejected": "Result replacement rejected",
  "cgpa.finalized": "CGPA finalised",
  "cgpa.stale_after_correction": "CGPA marked out of date",
  // Events / news
  EVENT_NEWS_CREATED: "Event or notice created",
  EVENT_NEWS_PUBLISHED: "Event or notice published",
  EVENT_NEWS_UPDATED: "Event or notice updated",
  EVENT_NEWS_UNPUBLISHED: "Event or notice unpublished",
  EVENT_NEWS_ARCHIVED: "Event or notice archived",
  EVENT_NEWS_DELETED: "Event or notice deleted",
  // Notifications / email
  "notification.failed": "Notification failed to send",
  "notification.retried": "Notification retried",
  // Identity / security
  "identity.reference_created": "Identity reference created",
  "identity.reference_revealed": "Identity reference shown",
  "identity.reference_revoked": "Identity reference revoked",
  "admin.totp_enrolled": "Admin two-factor authentication set up",
  "admin.totp_disabled": "Admin two-factor authentication disabled",
  "admin.totp_enrollment_started": "Admin two-factor setup started",
  "admin.totp_failed": "Admin two-factor sign-in failed",
  "admin.totp_locked": "Admin two-factor sign-in locked",
  "admin.totp_recovery_used": "Admin two-factor recovery code used",
  ID_IMAGE_VIEWED: "Student ID image viewed",
  "academic_information.completed": "Academic information completed",
};

const AUDIT_TARGET_LABELS: Record<string, string> = {
  user: "Account",
  student: "Student",
  faculty: "Faculty",
  application: "Application",
  verification_request: "Application",
  routine_upload: "Routine upload",
  result_upload: "Result upload",
  routine_version: "Routine",
  result_publication: "Results",
  events_news: "Event or notice",
  academic_session: "Academic session",
  enrollment: "Enrollment",
  notification: "Notification",
  admin_role: "Admin role",
};

const STATUS_LABELS: Record<string, string> = {
  pending_review: "Pending review",
  active: "Active",
  rejected: "Rejected",
  suspended: "Suspended",
  deleted: "Deleted",
  APPROVED: "Approved",
  PENDING: "Pending",
  SUSPENDED: "Suspended",
  REJECTED: "Rejected",
  draft: "Draft",
  upcoming: "Upcoming",
  closed: "Closed",
  published: "Published",
  archived: "Archived",
  unpublished: "Unpublished",
  extracted: "Read",
  validated: "Checked",
  processing: "Processing",
  failed: "Failed",
};

const POLICY_LABELS: Record<string, string> = {
  grading_scale: "Grading scale",
  pass_mark: "Pass mark",
  retake_policy: "Retake policy",
};

const UPLOAD_STATUS_LABELS: Record<string, string> = {
  uploaded: "Uploaded",
  processing: "Reading",
  extracted: "Read",
  validated: "Checked",
  failed: "Failed",
  published: "Published",
};
