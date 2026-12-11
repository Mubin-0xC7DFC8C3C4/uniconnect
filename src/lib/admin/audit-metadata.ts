/**
 * Least-data anonymization metadata (Q-005).
 *
 * Proposal: proposal-anonymization-audit-metadata-q005-2026-12-10.md.
 *
 * The rule: audit `metadata` may carry ids, codes, counts and
 * flags — never a person's name, email, phone, or ID-image content.
 * The one deliberate exception is the DELETION APPROVAL row, which
 * records the anonymized placeholder email (`deleted+<uuid>
 * @invalid.local`) — a non-routable address that identifies nobody.
 * A pre-anonymization (real) email must never appear in any audit
 * row; the proposal's grep test enforces this at the source level.
 *
 * Enforcement is deliberately soft at the call site: a reason typed
 * by an admin can legitimately contain a name ("delete Dr. X's
 * account") and REJECTING it would block a real decision, so
 * `warnIfReasonContainsPii` only warns (log + `reasonPiiWarning:
 * true` metadata flag) and never rejects. The HARD enforcement is
 * the scripts grep test (`scripts/audit-metadata-pii.test.mjs`),
 * which fails the suite if any `audit_logs` insert in `src/` puts a
 * name/email/personal_email into metadata.
 *
 * Never bulk-delete audit logs: anonymization is a row-level
 * decision, not a log purge. There is no function here to delete or
 * rewrite audit rows.
 */
const EMAIL_LIKE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
const PHONE_LIKE = /(?:\+?880|0)1[3-9]\d{8}/;
const NAME_LIKE = /\b(?:Dr\.?|Mr\.?|Ms\.?|Mrs\.?)\s+[A-Z][a-z]+/;

/**
 * Warn-only PII scan of a free-text decision reason. Returns
 * `{ warning: string | null }` — a non-null warning means the reason
 * looks like it contains an email, a Bangladeshi phone, or a
 * titled name. Callers log the warning and set the
 * `reasonPiiWarning: true` metadata flag; they must NOT copy the
 * reason's PII anywhere, and must NOT reject the decision on this.
 */
export function warnIfReasonContainsPii(reason: string): { warning: string | null } {
  if (!reason) return { warning: null };
  if (EMAIL_LIKE.test(reason)) {
    return { warning: "reason appears to contain an email address" };
  }
  if (PHONE_LIKE.test(reason)) {
    return { warning: "reason appears to contain a phone number" };
  }
  if (NAME_LIKE.test(reason)) {
    return { warning: "reason appears to contain a personal name" };
  }
  return { warning: null };
}

/**
 * The one metadata shape allowed to carry an email: the deletion
 * approval's anonymized PLACEHOLDER email. Asserts (in code, not
 * just in prose) that the value is the non-routable placeholder
 * form, so a future refactor cannot silently start logging real
 * emails through this helper.
 */
export function anonymizedEmailMetadata(email: string): { anonymizedEmail: string } {
  if (!/^deleted\+[0-9a-f-]{36}@invalid\.local$/.test(email)) {
    throw new Error(
      "audit metadata may only carry the anonymized placeholder email, never a real address",
    );
  }
  return { anonymizedEmail: email };
}
