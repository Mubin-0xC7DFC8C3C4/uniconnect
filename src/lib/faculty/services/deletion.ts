import { AppError, conflict, forbidden, validation } from '../domain/errors.ts';
import { str } from '../domain/validation.ts';
import { ensureObject, newId } from '../util.ts';
import type { Deps } from './context.ts';
import { requireFacultyAny } from './guards.ts';
// The confirmation text / reason limit / view types live in the
// client-safe constants module (see its header): the Settings page
// imports them from there, never from this server module.
import {
  DELETION_CONFIRMATION_TEXT,
  MAX_DELETION_REASON_LENGTH,
} from '../deletion-constants.ts';
import type {
  DeletionRequestStatus,
  DeletionRequestView,
} from '../deletion-constants.ts';

export { DELETION_CONFIRMATION_TEXT, MAX_DELETION_REASON_LENGTH };
export type { DeletionRequestStatus, DeletionRequestView };

/**
 * Faculty account-deletion requests (Phase 2g, A8 / A9 modified).
 *
 * Faculty only — student account deletion is OUT of scope and is not
 * built anywhere. A deletion is NEVER an immediate hard delete: the
 * faculty member requests it, the account is suspended pending review,
 * and an admin approves (anonymize, never delete) or rejects
 * (reactivate) — see `src/lib/admin/deletion-requests.server.ts`.
 *
 * FLOW (this service):
 *   1. The faculty member re-authenticates with their password
 *      (`IdentityAdapter.verifyPassword` — scrypt against the credential
 *      Better Auth stored; the module never sees a hash) AND types the
 *      exact confirmation phrase. Missing/invalid either → refused, and
 *      nothing is written.
 *   2. ONE transaction: a PENDING `faculty_deletion_requests` row is
 *      created; the faculty profile flips APPROVED → SUSPENDED (the
 *      existing suspend mechanism — same mirroring as
 *      `decideFaculty` SUSPENDED: host `faculty_profiles` → SUSPENDED,
 *      `faculty_assignments` / `fac_section_courses` deactivated, all
 *      preserved, never deleted); all sessions are revoked; and
 *      `"user"."emailVerified"` is set false. A profile that is
 *      ALREADY SUSPENDED (Q-012, owner decision 2026-12-10) stays
 *      SUSPENDED: the flip is a no-op and no duplicate
 *      APPROVED→SUSPENDED history row is written — the request row
 *      itself plus the `FACULTY_DELETION_REQUESTED` audit row are the
 *      record that a suspended member asked for deletion, and the
 *      Admin decides the request case-by-case (never auto-approved
 *      or auto-rejected).
 *   3. The audit row lands after the commit.
 *
 * LOGIN BLOCKING — no login code is touched. The `emailVerified=false`
 * flip uses the EXISTING Better Auth gate (`requireEmailVerification:
 * true` in `src/lib/auth/server.ts`): Better Auth denies sign-in for
 * any user whose email is unverified, on BOTH the shared endpoint and
 * the dedicated admin endpoint, before any session is minted — so a
 * deletion-requested account cannot sign in again while the request is
 * pending. The flag is a mechanism, not a label: the request row is
 * the source of truth for WHY, and the ONLY path that restores it is
 * an admin REJECT decision (`decideDeletionRequestImpl`), which sets
 * it back to true together with the profile re-approval. On APPROVE
 * (anonymize) the email is replaced by a non-routable placeholder, so
 * the flag's value is moot. Sessions revoked here stay revoked; a
 * rejected requester signs in fresh.
 *
 * STATUS VISIBILITY: the requester reads their own latest request via
 * `getMyDeletionRequest` (any faculty state — a SUSPENDED requester
 * can still read it). While the request is pending the requester
 * cannot sign in (see above), so the pending state is shown to them
 * in the Settings page from the request response itself, and a
 * REJECTED request is visible after reactivation (they can sign in
 * again and see the reason). An APPROVED request needs no visibility:
 * the account no longer exists under its old email.
 *
 * RATE LIMIT: the router limits POST /faculty/deletion-request to 5
 * attempts/hour per user (same shape as the registration limit) —
 * password guessing against this endpoint is bounded there, not here.
 */

export interface RequestFacultyDeletionResult {
  requestId: string;
  status: 'pending';
  /** The profile is SUSPENDED from this point; the account cannot sign in again while the request is pending. */
  approvalStatus: 'SUSPENDED';
}

function toIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function mapRequest(row: any): DeletionRequestView {
  return {
    id: String(row.id),
    status: row.status as DeletionRequestStatus,
    reason: (row.reason as string | null) ?? null,
    reviewReason: (row.review_reason as string | null) ?? null,
    requestedAt: toIso(row.requested_at) ?? '',
    reviewedAt: toIso(row.reviewed_at),
  };
}

/**
 * Create a PENDING deletion request for the caller's own faculty
 * account and suspend it pending admin review.
 *
 * @throws 403 unless the caller is an APPROVED or SUSPENDED faculty
 *   member (Q-012: a SUSPENDED member may submit for case-by-case
 *   Admin review; PENDING/REJECTED applicants hold no account to
 *   delete and are still refused with the same messages as before).
 * @throws 400 when the password / confirmation / reason is missing or
 *   invalid; 401 when the password does not match.
 * @throws 409 when a PENDING request already exists for this account.
 */
export async function requestFacultyDeletion(
  deps: Deps,
  principal: import('../adapters/interfaces.ts').Principal | null,
  body: unknown,
): Promise<RequestFacultyDeletionResult> {
  // Q-012: APPROVED or SUSPENDED may submit. PENDING/REJECTED keep
  // the exact refusal wording `requireApprovedFaculty` used, so the
  // refusal contract for those states does not change.
  const { profile } = await requireFacultyAny(deps, principal);
  const preStatus = profile.approvalStatus;
  if (preStatus !== "APPROVED" && preStatus !== "SUSPENDED") {
    const msg =
      preStatus === "PENDING"
        ? "Your faculty account is awaiting administrator approval"
        : "Your faculty application was not approved";
    throw new AppError("FORBIDDEN", msg, { approvalStatus: preStatus });
  }
  const b = ensureObject(body);
  const password = str(b.password, 'Password', { min: 1, max: 128 });
  const confirmation = str(b.confirmation, 'Confirmation', { min: 1, max: 64 });
  const reason = str(b.reason, 'Reason', { optional: true, max: MAX_DELETION_REASON_LENGTH }) || null;
  if (confirmation !== DELETION_CONFIRMATION_TEXT) {
    throw validation(`Type ${DELETION_CONFIRMATION_TEXT} to confirm`);
  }
  if (typeof deps.identity.verifyPassword !== 'function') {
    // Fail closed: without a password check the request cannot be
    // authenticated, and an unauthenticated deletion request must
    // never be created.
    throw new AppError('INTERNAL', 'Password verification is not configured');
  }
  const passwordOk = await deps.identity.verifyPassword(profile.userId, password);
  if (!passwordOk) {
    throw new AppError('UNAUTHENTICATED', 'Your password is incorrect');
  }

  const now = deps.clock.now().toISOString();
  const requestId = newId();
  const historyReason = reason ?? 'Account deletion requested by faculty member';
  await deps.db.transaction(async (tx) => {
    const pending: any = await tx.get(
      `SELECT id FROM faculty_deletion_requests WHERE user_id = ? AND status = 'pending' LIMIT 1`,
      [profile.userId],
    );
    if (pending) {
      throw conflict('A deletion request is already pending review for this account');
    }
    await tx.run(
      `INSERT INTO faculty_deletion_requests
         (id, user_id, faculty_profile_id, status, reason, requested_at, created_at, updated_at)
       VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)`,
      [requestId, profile.userId, profile.id, reason, now, now, now],
    );
    // Existing suspend mechanism (mirrors decideFaculty SUSPENDED):
    // guarded flip, history row, host mirror, assignment deactivation.
    // The rows are preserved — deactivation only. Q-012: the status
    // is re-read inside the transaction (an admin may have decided
    // between the guard above and this write). An already-SUSPENDED
    // profile skips the flip AND the history row — a duplicate
    // APPROVED→SUSPENDED row would misstate the transition; the
    // request row + audit row record the suspended submission. The
    // host mirror and deactivations below are idempotent, so they run
    // in both cases.
    const current: any = await tx.get(
      `SELECT approval_status FROM fac_faculty_profiles WHERE id = ?`,
      [profile.id],
    );
    const currentStatus = String(current?.approval_status ?? "");
    if (currentStatus !== "APPROVED" && currentStatus !== "SUSPENDED") {
      throw conflict("This account was already updated by someone else");
    }
    if (currentStatus === "APPROVED") {
      const flipped = await tx.run(
        `UPDATE fac_faculty_profiles
            SET approval_status = 'SUSPENDED', reviewed_by = ?, reviewed_at = ?,
                review_reason = ?, updated_at = ?
          WHERE id = ? AND approval_status = 'APPROVED'`,
        [profile.userId, now, historyReason, now, profile.id],
      );
      if (flipped.changes !== 1) {
        throw conflict("This account was already updated by someone else");
      }
      await tx.run(
        `INSERT INTO fac_approval_history
           (id, faculty_profile_id, from_status, to_status, actor_user_id, reason, created_at)
         VALUES (?, ?, 'APPROVED', 'SUSPENDED', ?, ?, ?)`,
        [newId(), profile.id, profile.userId, historyReason, now],
      );
    }
    const host: any = await tx.get('SELECT id FROM faculty_profiles WHERE user_id = ?', [profile.userId]);
    if (host) {
      await tx.run(
        `UPDATE faculty_profiles
            SET approval_status = 'SUSPENDED', reviewed_by = ?, reviewed_at = ?,
                review_reason = ?, updated_at = ?
          WHERE id = ?`,
        [profile.userId, now, historyReason, now, host.id],
      );
      await tx.run('UPDATE faculty_assignments SET active = false, updated_at = ? WHERE faculty_profile_id = ?', [now, host.id]);
    }
    await tx.run('UPDATE fac_section_courses SET active = false, updated_at = ? WHERE faculty_profile_id = ?', [now, profile.id]);
    // Immediate suspension: revoke every live session, and block fresh
    // sign-ins via the existing Better Auth email-verification gate
    // (see the module header — no login code is touched).
    await tx.run('DELETE FROM "session" WHERE "userId" = ?', [profile.userId]);
    await tx.run('UPDATE "user" SET "emailVerified" = false, "updatedAt" = ? WHERE id = ?', [now, profile.userId]);
  });
  await deps.audit.write({
    actorUserId: profile.userId,
    actorRole: 'FACULTY',
    action: 'FACULTY_DELETION_REQUESTED',
    entityType: 'faculty_deletion_request',
    entityId: requestId,
    metadata: { profileId: profile.id },
  });
  return { requestId, status: 'pending', approvalStatus: 'SUSPENDED' };
}

/**
 * The caller's latest deletion request (if any), plus their current
 * faculty approval status. Any faculty state may read it — a
 * SUSPENDED requester must be able to see that their request is
 * pending, and a reactivated requester must be able to see a
 * rejection and its reason.
 */
export async function getMyDeletionRequest(
  deps: Deps,
  principal: import('../adapters/interfaces.ts').Principal | null,
): Promise<{ request: DeletionRequestView | null; approvalStatus: string }> {
  const { profile } = await requireFacultyAny(deps, principal);
  const row: any = await deps.db.get(
    `SELECT * FROM faculty_deletion_requests WHERE user_id = ? ORDER BY requested_at DESC LIMIT 1`,
    [profile.userId],
  );
  return { request: row ? mapRequest(row) : null, approvalStatus: profile.approvalStatus };
}

export { forbidden };
