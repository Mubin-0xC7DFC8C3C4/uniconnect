import type { Principal } from '../adapters/interfaces.ts';
import { conflict, forbidden, notFound, validation } from '../domain/errors.ts';
import { oneOf, str } from '../domain/validation.ts';
import { ensureObject, newId } from '../util.ts';
import type { Deps } from './context.ts';
import { mapProfile, requireAdmin, getLiveFacultyProfileRow } from './guards.ts';
import { sendFacultyActivationEmail, sendFacultyRejectionEmail } from '../activation.server.ts';
import { upsertHostFacultyProfile } from './linking.ts';
import { deriveShortFormFromName, claimableInitials, shortFormCandidates } from '../short-form.ts';
import { loadApprovedFaculty, type ApprovedFaculty } from '../approved-faculty.ts';
import { syncFacultyWorkspaces, workspaceSyncPortFromModuleDb } from './workspace-sync.ts';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function registerFaculty(deps: Deps, body: unknown) {
  const b = ensureObject(body);
  const fullName = str(b.fullName, 'Full name', { min: 2, max: 120 });
  const email = str(b.email, 'Email', { max: 254 }).toLowerCase();
  const designation = str(b.designation, 'Designation', { max: 100 });
  const department = str(b.department, 'Department', { max: 100 });
  const phone = str(b.phone, 'Phone', { optional: true, max: 30 }) || null;
  // Owner directive 2026-12-12 (supersedes Q-002 verified-only):
  // faculty give NO short form at sign-up. The system derives it
  // from the name initials ("Tajbin Jahan" → "TJ") and their classes
  // auto-fetch from the published routine by matching those initials
  // to the routine's teacher initials. The admin sees the derived
  // value at approval and edits it there only to fix a mismatch or
  // duplicate. Any shortForm in the request body is ignored — there
  // is no faculty-facing short-form input anywhere.
  const shortForm = deriveShortFormFromName(fullName);
  if (typeof b.password !== 'string' || b.password.length < 8 || b.password.length > 128) throw validation('Password must be 8–128 characters');
  if (!EMAIL_RE.test(email)) throw validation('Email address is not valid');
  const domain = email.split('@')[1];
  // Owner decision 2026-11-30: no institutional-email restriction. When no
  // domains are configured, any email may register (admin approval is still
  // required for every faculty account). When domains ARE configured, only
  // those domains may register.
  const domains = deps.config.allowedEmailDomains.map((d) => d.toLowerCase());
  if (domains.length > 0 && !domains.includes(domain)) {
    throw validation('Please use your institutional email address');
  }
  if (await deps.identity.emailExists(email)) throw conflict('An account with this email already exists');

  const { userId } = await deps.identity.createFacultyUser({ fullName, email, password: b.password });
  const now = deps.clock.now().toISOString();
  const id = newId();
  try {
    await deps.db.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO fac_faculty_profiles(id,user_id,designation,department,phone,short_form,approval_status,created_at,updated_at) VALUES (?,?,?,?,?,?,'PENDING',?,?)`,
        [id, userId, designation, department, phone, shortForm, now, now],
      );
      await tx.run('INSERT INTO fac_approval_history(id,faculty_profile_id,from_status,to_status,actor_user_id,reason,created_at) VALUES (?,?,?,?,?,?,?)',
        [newId(), id, null, 'PENDING', userId, 'Registered', now]);
    });
  } catch (e) {
    await deps.identity.deleteUser?.(userId).catch(() => undefined); // compensate host user so the email is not orphaned
    throw e;
  }
  await deps.audit.write({ actorUserId: userId, actorRole: 'FACULTY', action: 'FACULTY_REGISTERED', entityType: 'faculty_profile', entityId: id, metadata: { department, ...(shortForm ? { shortForm } : {}) } });
  return { profileId: id, approvalStatus: 'PENDING' as const };
}

export async function getMyProfile(deps: Deps, userId: string) {
  // Live-row rule (P-10 / 0029): never a bare `WHERE user_id = ?` —
  // a rejected historical row must not shadow the live profile.
  const row = await getLiveFacultyProfileRow(deps.db, userId);
  if (!row) throw notFound('No faculty profile');
  const user = await deps.identity.getUserSummary(userId);
  return { ...mapProfile(row), fullName: user?.fullName ?? null, email: user?.email ?? null };
}

async function withUsers(deps: Deps, rows: any[]) {
  const out = [];
  for (const r of rows) {
    const u = await deps.identity.getUserSummary(r.user_id);
    out.push({ ...mapProfile(r), fullName: u?.fullName ?? '(unknown user)', email: u?.email ?? '' });
  }
  return out;
}

/**
 * Other APPROVED faculty who could claim any of this person's
 * candidate initials (variant matching, 2026-12-13). A shared
 * candidate means those routine classes are claimed by neither
 * holder (sole-holder guard) until the admin edits one short
 * form — the list/detail surface the count so the fix is easy
 * (owner directive 2026-12-12).
 */
function countShortFormSharers(
  approved: ApprovedFaculty[],
  userId: string,
  fullName: string | null,
  storedShortForm: string | null,
): number {
  const mine = new Set(shortFormCandidates(fullName, storedShortForm));
  if (mine.size === 0) return 0;
  return approved.filter(
    (faculty) =>
      faculty.userId !== userId &&
      faculty.candidates.some((candidate) => mine.has(candidate)),
  ).length;
}

export async function listFaculty(deps: Deps, p: Principal | null, status?: string) {
  requireAdmin(deps, p);
  const where = status ? 'WHERE approval_status = ?' : '';
  const rows = await deps.db.all(`SELECT * FROM fac_faculty_profiles ${where} ORDER BY created_at DESC`, status ? [oneOf(status, ['PENDING', 'APPROVED', 'REJECTED', 'SUSPENDED'] as const, 'status')] : []);
  const approved = await loadApprovedFaculty((text) => deps.db.all(text));
  const withNames = await withUsers(deps, rows);
  return withNames.map((profile, i) => ({
    ...profile,
    shortFormSharedBy: countShortFormSharers(
      approved,
      String((rows[i] as any).user_id),
      profile.fullName,
      ((rows[i] as any).short_form as string | null) ?? null,
    ),
  }));
}

export async function facultyHistory(deps: Deps, p: Principal | null, profileId: string) {
  requireAdmin(deps, p);
  const prof = await deps.db.get('SELECT * FROM fac_faculty_profiles WHERE id = ?', [profileId]);
  if (!prof) throw notFound('Faculty profile not found');
  const history = await deps.db.all('SELECT from_status,to_status,actor_user_id,reason,created_at FROM fac_approval_history WHERE faculty_profile_id = ? ORDER BY created_at', [profileId]);
  // Host linkage (A3): the host row the approval created, if any —
  // the admin detail shows the assigned short form and whether the
  // department mapped, so an unmapped department is visible for
  // review instead of silently NULL.
  const host: any = await deps.db.get('SELECT id, short_form, department_id, approval_status FROM faculty_profiles WHERE user_id = ?', [(prof as any).user_id]);
  const approved = await loadApprovedFaculty((text) => deps.db.all(text));
  const profileWithUser = (await withUsers(deps, [prof]))[0];
  return {
    profile: {
      ...profileWithUser,
      shortFormSharedBy: countShortFormSharers(
        approved,
        String((prof as any).user_id),
        profileWithUser.fullName,
        ((prof as any).short_form as string | null) ?? null,
      ),
    },
    hostProfile: host
      ? { id: String(host.id), shortForm: (host.short_form as string | null) ?? null, departmentId: (host.department_id as string | null) ?? null, approvalStatus: String(host.approval_status) }
      : null,
    history: history.map((h: any) => ({ fromStatus: h.from_status, toStatus: h.to_status, actorUserId: h.actor_user_id, reason: h.reason, at: h.created_at })),
  };
}

const TRANSITIONS: Record<string, string[]> = { PENDING: ['APPROVED', 'REJECTED'], APPROVED: ['SUSPENDED'], SUSPENDED: ['APPROVED'], REJECTED: [] };

export interface DecideFacultyOptions {
  /**
   * Admin-edited faculty short form: 2–4 letters + optional trailing
   * digit, e.g. SAS. Only used on APPROVE, for the host
   * `faculty_profiles` row. The approval box is prefilled with the
   * value derived from the faculty member's name initials (owner
   * directive 2026-12-12, superseding Q-002); the admin edits it
   * only to fix a mismatch with the routine or a duplicate. Blank/
   * absent keeps an existing host value (an admin-set short form is
   * never overwritten), else falls back to the module profile's
   * derived value. A short form another approved faculty member
   * already holds does NOT block approval — neither holder claims
   * the routine classes until the admin edits one (sole-holder
   * guard), and the duplicate is surfaced via `shortFormSharedBy`.
   */
  shortForm?: unknown;
}

export interface DecideFacultyResult {
  profileId: string;
  approvalStatus: 'APPROVED' | 'REJECTED' | 'SUSPENDED';
  emailSent: boolean;
  /** Host `faculty_profiles` row id created/updated on APPROVE (null otherwise). */
  hostProfileId: string | null;
  /**
   * True when the host row was created with `department_id = NULL`
   * because the free-text department could not be mapped to a
   * `departments` row — the application is listed for admin review
   * of the department mapping (§6.4). False on non-APPROVE decisions.
   */
  departmentUnmapped: boolean;
  /** Effective host short form after APPROVE (admin-edited, else existing host value, else the derived module value); null otherwise. */
  shortForm: string | null;
  /** Other APPROVED faculty holding the same short form after APPROVE (0 = sole holder; >0 = duplicate the admin should fix — neither holder claims the routine classes). */
  shortFormSharedBy: number;
  /** Routine entries whose `faculty_profile_id` was backfilled from the raw short form on APPROVE. */
  backfilledRoutineEntries: number;
  /** Course offerings whose `faculty_profile_id` was backfilled from those entries on APPROVE. */
  backfilledOfferings: number;
}

export async function decideFaculty(deps: Deps, p: Principal | null, profileId: string, decision: 'APPROVED' | 'REJECTED' | 'SUSPENDED', reasonIn: unknown, opts: DecideFacultyOptions = {}): Promise<DecideFacultyResult> {
  const admin = requireAdmin(deps, p);
  const reason = str(reasonIn, 'Reason', { optional: decision === 'APPROVED', max: 500 }) || null;
  const now = deps.clock.now().toISOString();
  const { from, userId: decidedUserId, hostProfileId, departmentUnmapped, shortForm, shortFormSharedBy, backfilledRoutineEntries, backfilledOfferings } = await deps.db.transaction(async (tx) => {
    const row: any = await tx.get('SELECT * FROM fac_faculty_profiles WHERE id = ?', [profileId]);
    if (!row) throw notFound('Faculty profile not found');
    if (!TRANSITIONS[row.approval_status]?.includes(decision)) throw conflict(`Cannot change status from ${row.approval_status} to ${decision}`);
    // Q-012 / M-18 (D-C10): a PENDING account-deletion request cannot
    // be bypassed by an unrelated re-approval. APPROVE while a request
    // is pending is refused (409) until an admin decides the request
    // itself — approve (anonymize) or reject (reactivate) — in the
    // Control Center. SUSPENDED/REJECTED decisions are unaffected:
    // suspending a requester changes nothing about the pending
    // request, and a rejection never reaches here (no outgoing
    // transitions from REJECTED).
    if (decision === 'APPROVED') {
      const pendingDeletion: any = await tx.get(
        `SELECT id FROM faculty_deletion_requests WHERE faculty_profile_id = ? AND status = 'pending' LIMIT 1`,
        [profileId],
      );
      if (pendingDeletion) {
        throw conflict('This faculty member has a pending account-deletion request — decide the deletion request first; re-approval cannot bypass it');
      }
    }
    // optimistic guard: only update if status is still what we read (double-click / two admins)
    const r = await tx.run('UPDATE fac_faculty_profiles SET approval_status=?, reviewed_by=?, reviewed_at=?, review_reason=?, updated_at=? WHERE id=? AND approval_status=?',
      [decision, admin.userId, now, reason, now, profileId, row.approval_status]);
    if (r.changes !== 1) throw conflict('This application was already updated by someone else');
    await tx.run('INSERT INTO fac_approval_history(id,faculty_profile_id,from_status,to_status,actor_user_id,reason,created_at) VALUES (?,?,?,?,?,?,?)',
      [newId(), profileId, row.approval_status, decision, admin.userId, reason, now]);
    // ── Host linkage (A3/A4, Phase 2a) — SAME transaction as the
    // approval above, through the same `tx` (see linking.ts header:
    // the host layer's own connection would NOT share this
    // transaction). Any failure here rolls the whole decision back,
    // so an approved faculty member can never exist without a host
    // row, and no activation email is sent for a rolled-back approval.
    let hostProfileId: string | null = null;
    let departmentUnmapped = false;
    let shortForm: string | null = null;
    let shortFormSharedBy = 0;
    let backfilledRoutineEntries = 0;
    let backfilledOfferings = 0;
    if (decision === 'APPROVED') {
      // Effective short form precedence: the admin's edit wins; blank
      // admin input keeps an existing host value (an admin-set short
      // form is never overwritten by the derived module value on a
      // later re-approval); otherwise the module profile's derived
      // value (owner directive 2026-12-12). `resolveShortForm`
      // inside the upsert still format-checks the effective value.
      const suppliedBlank =
        opts.shortForm === undefined ||
        opts.shortForm === null ||
        (typeof opts.shortForm === 'string' && opts.shortForm.trim() === '');
      const existingHost: any = suppliedBlank
        ? await tx.get('SELECT short_form FROM faculty_profiles WHERE user_id = ?', [row.user_id])
        : null;
      const host = await upsertHostFacultyProfile(tx, {
        facProfile: row,
        adminUserId: admin.userId,
        approvalStatus: 'APPROVED',
        reviewReason: reason,
        shortForm: suppliedBlank
          ? (existingHost?.short_form ?? row.short_form ?? undefined)
          : opts.shortForm,
        now,
      });
      hostProfileId = host.id;
      departmentUnmapped = host.departmentUnmapped;
      shortForm = host.shortForm ? host.shortForm.trim().toUpperCase() : null;
      if (!suppliedBlank && shortForm) {
        // Keep the module profile in step with the admin's edit so
        // the faculty list/detail show the effective value.
        await tx.run(
          'UPDATE fac_faculty_profiles SET short_form = ?, updated_at = ? WHERE id = ?',
          [shortForm, now, profileId],
        );
      }
      {
        // Backfill the routine linkage from the raw teacher
        // initials, in the same transaction: entries still
        // unlinked whose raw initial is one of this faculty
        // member's claimable candidate forms (variant matching,
        // 2026-12-13 — "Tajbin Jahan" claims "TJ" and "TJN")
        // become theirs, and offerings those entries point at
        // (still unlinked) follow. Only claimable initials are
        // stamped: an initial another approved faculty member
        // could also claim stays unlinked (sole-holder guard —
        // the routine read applies the same rule to the raw
        // path). Entries already linked to someone are never
        // stolen; removed entries are untouched.
        const approved = await loadApprovedFaculty((text) => tx.all(text));
        const me = approved.find(
          (faculty) => faculty.userId === String(row.user_id),
        );
        shortFormSharedBy = me
          ? countShortFormSharers(approved, me.userId, me.fullName, me.storedShortForm)
          : 0;
        const claimed = claimableInitials(String(row.user_id), approved);
        if (claimed.length > 0) {
          const entries = await tx.run(
            `UPDATE routine_entries SET faculty_profile_id = ?
              WHERE faculty_profile_id IS NULL
                AND upper(btrim(faculty_short_form_raw)) IN (${claimed.map(() => '?').join(', ')})
                AND match_status <> 'removed'`,
            [host.id, ...claimed],
          );
          backfilledRoutineEntries = entries.changes;
          const offerings = await tx.run(
            `UPDATE course_offerings SET faculty_profile_id = ?, updated_at = now()
              WHERE faculty_profile_id IS NULL
                AND id IN (
                  SELECT course_offering_id FROM routine_entries
                   WHERE faculty_profile_id = ?
                     AND course_offering_id IS NOT NULL
                     AND match_status <> 'removed'
                )`,
            [host.id, host.id],
          );
          backfilledOfferings = offerings.changes;
        }
      }
      // Reinstatement restores the preserved rows (no-op on a first
      // approval, when no assignments exist yet).
      await tx.run('UPDATE faculty_assignments SET active = true, updated_at = ? WHERE faculty_profile_id = ?', [now, host.id]);
      await tx.run('UPDATE fac_section_courses SET active = true, updated_at = ? WHERE faculty_profile_id = ?', [now, profileId]);
    } else if (decision === 'SUSPENDED') {
      // Mirror the suspension to the host row (kept, never deleted —
      // routine entries may reference it) and deactivate the
      // preserved assignment rows.
      const host: any = await tx.get('SELECT id FROM faculty_profiles WHERE user_id = ?', [row.user_id]);
      if (host) {
        await tx.run("UPDATE faculty_profiles SET approval_status = 'SUSPENDED', reviewed_by = ?, reviewed_at = ?, review_reason = ?, updated_at = ? WHERE id = ?",
          [admin.userId, now, reason, now, host.id]);
        await tx.run('UPDATE faculty_assignments SET active = false, updated_at = ? WHERE faculty_profile_id = ?', [now, host.id]);
      }
      await tx.run('UPDATE fac_section_courses SET active = false, updated_at = ? WHERE faculty_profile_id = ?', [now, profileId]);
    }
    // REJECTED creates no host row (§6.2): a rejected applicant never
    // reaches the host table, so there is nothing to clean up.
    return { from: row.approval_status as string, userId: row.user_id as string, hostProfileId, departmentUnmapped, shortForm, shortFormSharedBy, backfilledRoutineEntries, backfilledOfferings };
  });
  await deps.audit.write({ actorUserId: admin.userId, actorRole: admin.role, action: `FACULTY_${decision}`, entityType: 'faculty_profile', entityId: profileId, metadata: { from, reason, hostProfileId, departmentUnmapped, shortForm, shortFormSharedBy, backfilledRoutineEntries, backfilledOfferings } });

  // Course-workspace auto-provisioning (2026-12-13): approval is
  // the moment this faculty member's initials start resolving
  // against the published routine, so provision their attendance
  // workspaces now. Post-commit and best effort, like the
  // activation email below — a sync failure never rolls the
  // decision back, and the lazy sync on their courses load heals it.
  if (decision === 'APPROVED') {
    await syncFacultyWorkspaces(workspaceSyncPortFromModuleDb(deps.db), {
      actorUserId: admin.userId,
      facultyUserId: decidedUserId,
      auditAlways: true,
    }).catch((error) => {
      console.error('[faculty] workspace sync after approval failed', error);
    });
  }

  // First approval only (A9: the welcome email goes out only on the
  // first approval — a reinstatement sends nothing): the approved
  // faculty member receives an ACTIVATION LINK (7 days), not a
  // sign-in link — they cannot sign in until the OTP on `/activate`
  // verifies their email. The approval transaction above already
  // committed; the email is sent directly after it, and a send failure
  // is recorded + audited (never rolls the decision back). An
  // approved-but-unverified faculty member whose link expired or was
  // lost is re-issued one via `resendFacultyActivation` below.
  let emailSent = false;
  if (decision === 'APPROVED' && from === 'PENDING') {
    const row: any = await deps.db.get('SELECT user_id FROM fac_faculty_profiles WHERE id = ?', [profileId]);
    if (row) {
      const sent = await sendFacultyActivationEmail(
        deps,
        { profileId, userId: row.user_id, adminUserId: admin.userId },
        { context: 'approval' },
      );
      emailSent = sent.emailSent;
    }
  }
  // Rejection (first and only — REJECTED has no outgoing transitions,
  // so this post-commit send runs exactly once per rejection action):
  // the rejected faculty member receives the admin's exact reason.
  // The reason is required for REJECTED (validated above via str(), so
  // it is non-null here); a send failure is recorded + audited and
  // reported via emailSent — the rejection itself still stands.
  if (decision === 'REJECTED' && reason !== null) {
    const row: any = await deps.db.get('SELECT user_id FROM fac_faculty_profiles WHERE id = ?', [profileId]);
    if (row) {
      const sent = await sendFacultyRejectionEmail(deps, {
        profileId,
        userId: row.user_id,
        adminUserId: admin.userId,
        reason,
      });
      emailSent = sent.emailSent;
    }
  }
  return { profileId, approvalStatus: decision, emailSent, hostProfileId, departmentUnmapped, shortForm, shortFormSharedBy, backfilledRoutineEntries, backfilledOfferings };
}

/**
 * Re-issue a faculty activation LINK (admin only, audited).
 *
 * For an APPROVED faculty member whose email is still unverified —
 * first-approval email lost, link expired, or the signing secret was
 * not configured at approval time. Minting a fresh link is safe: the
 * old link stays usable until its own 7-day expiry, but either link
 * still needs the single-use OTP code. Already-verified faculty get
 * `{ emailSent: false, alreadyActive: true }` (nothing to send);
 * non-APPROVED profiles are a 409 (A9: rejection is final, suspension
 * must be lifted by re-approving first).
 */
export async function resendFacultyActivation(deps: Deps, p: Principal | null, profileId: string) {
  const admin = requireAdmin(deps, p);
  const row: any = await deps.db.get('SELECT * FROM fac_faculty_profiles WHERE id = ?', [profileId]);
  if (!row) throw notFound('Faculty profile not found');
  if (row.approval_status !== 'APPROVED') throw conflict(`Cannot send an activation link for a ${row.approval_status} faculty profile`);
  const sent = await sendFacultyActivationEmail(
    deps,
    { profileId, userId: row.user_id, adminUserId: admin.userId },
    { context: 'resend' },
  );
  return { profileId, emailSent: sent.emailSent, alreadyActive: sent.alreadyActive ?? false };
}

export { forbidden };
