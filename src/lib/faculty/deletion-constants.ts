/**
 * Faculty account-deletion constants + view types (Phase 2g).
 *
 * CLIENT-SAFE: this module has NO imports, so the Settings page may
 * import it into the browser bundle. The server implementation lives
 * in `src/lib/faculty/services/deletion.ts`, which imports these
 * constants — the page must NEVER import the service module itself:
 * it pulls in `../util.ts` (`node:crypto`), which crashes client
 * evaluation ("Module node:crypto has been externalized for browser
 * compatibility") and the whole Settings page fails to hydrate (the
 * harness caught this in H-29/H-32: the theme radios never rendered).
 * `src/lib/faculty/deletion-constants.test.ts` pins this boundary.
 */
export const DELETION_CONFIRMATION_TEXT = "DELETE MY ACCOUNT";

/** Maximum length of the faculty member's optional reason. */
export const MAX_DELETION_REASON_LENGTH = 500;

export type DeletionRequestStatus = "pending" | "approved" | "rejected";

export interface DeletionRequestView {
  id: string;
  status: DeletionRequestStatus;
  reason: string | null;
  reviewReason: string | null;
  requestedAt: string;
  reviewedAt: string | null;
}
