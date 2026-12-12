/**
 * Faculty ↔ host academic-core linkage (Phase 2a: A2, A3, A4).
 *
 * Links `fac_section_courses` → `course_offerings` (0022), populates
 * the host `faculty_profiles` row from the module profile (A3), and
 * keeps `faculty_assignments` + `course_offerings.faculty_profile_id`
 * in sync with the link (A4).
 *
 * TRANSACTIONALITY (Phase 1 final update §6.3): every function here
 * runs its writes through the module `Db` transaction (`deps.db`),
 * never through the host `getSql()` layer. The module `Db` (PgDb) and
 * the host SQL layer use DIFFERENT connections/pools in production, so
 * a host write issued via `getSql()` inside a module transaction
 * would NOT be part of that transaction — an approval could commit
 * while its host upsert rolled back (or vice versa), recreating the
 * split-brain this project removes. `PgDb` is a generic SQL executor
 * over the one transaction client (`adapters.ts`: `transaction()`
 * runs `fn` on a single pg client inside BEGIN/COMMIT, and nested
 * calls join the outer transaction via the `inTx` flag), so host-table
 * SQL issued through the same `tx` object IS the same transaction —
 * in both the pg-pool backend and the PGlite backend. All host SQL
 * here therefore uses `?` placeholders (translated to `$n` by PgDb)
 * and runs on the `tx` passed in by the caller.
 *
 * RULES (owner-approved, Phase 1 final update):
 * - Offerings are NEVER auto-created and never invented: a link
 *   requires an existing `course_offerings` row, and a missing one
 *   fails with a clear error naming it (§6.2, §7.2).
 * - `short_form` is derived from the faculty member's name initials
 *   at registration (owner directive 2026-12-12, superseding Q-002
 *   verified-only): "Tajbin Jahan" → "TJ". The admin sees the derived
 *   value at approval and edits it there only to fix a mismatch with
 *   the routine or a duplicate; an admin-set value is never
 *   overwritten. A duplicate short form does NOT block approval —
 *   neither holder claims the routine classes until the admin edits
 *   one (sole-holder guard), and the duplicate is surfaced in the
 *   faculty list/detail.
 * - `department_id` is resolved from the module free-text department
 *   against `departments.code`/`name` (case-insensitive); when no
 *   reliable mapping exists the host row is created with
 *   `department_id = NULL` and flagged for admin review — a
 *   department row is never invented from free text (§6.4).
 * - Re-link/unlink is BLOCKED while attendance sessions or marks
 *   sheets exist for the section course (D-5 safe default: refuse;
 *   the owner may relax it later).
 * - Suspend/reinstate MIRROR: host `approval_status`, plus
 *   `faculty_assignments.active` and `fac_section_courses.active`
 *   flip to false/true. Rows are preserved, never deleted (§6.2).
 * - A rejected applicant gets NO host row (§6.2).
 */
import { conflict, notFound, validation } from '../domain/errors.ts';
import { formatHundredths as fmt, fromDb } from '../domain/decimal.ts';
import { str } from '../domain/validation.ts';
import { newId } from '../util.ts';
import type { Db } from '../adapters/interfaces.ts';
import type { Deps } from './context.ts';
import { requireAdmin } from './guards.ts';
import type { Principal } from '../adapters/interfaces.ts';

/** Faculty short forms as the routine PDF prints them: 2–4 letters, optional trailing digit (e.g. SAS, SRC, BAH, New1). */
export const FACULTY_SHORT_FORM_RE = /^[A-Za-z]{2,4}\d?$/;

/** Course codes match ignoring case, spaces and hyphens: "CSE 421" (module free text) is "CSE-421" (host code). */
export function normalizeCourseCode(code: string): string {
  return code.trim().toUpperCase().replace(/[\s-]+/g, '');
}

export interface OfferingSummary {
  id: string;
  courseId: string;
  courseCode: string;
  academicSessionId: string;
  batchId: string;
  sectionId: string;
}

export type OfferingResolution =
  | { status: 'matched'; offering: OfferingSummary }
  | { status: 'no_course'; courseCode: string }
  | { status: 'no_offering'; courseCode: string; batchRef: string; sectionRef: string; academicSessionId: string | null }
  | { status: 'ambiguous'; courseCode: string; offeringIds: string[]; academicSessionIds: string[] };

export interface ResolveOfferingInput {
  courseCode: string;
  batchRef: string;
  sectionRef: string;
  /** When given, the offering must be in this session; when omitted, the match must be unique across all sessions. */
  academicSessionId?: string | null;
  /** When given, this exact offering is validated against course + batch + section instead of resolving. */
  courseOfferingId?: string | null;
}

/**
 * Resolve the `course_offerings` row for a section course: course
 * (by code, normalised) + session + batch + section. Returns the
 * trichotomy the caller turns into a link or a clear failure — it
 * never guesses and never auto-creates an offering.
 */
export async function resolveOffering(
  db: Db,
  input: ResolveOfferingInput,
): Promise<OfferingResolution> {
  const courseCode = input.courseCode.trim();
  const normalized = normalizeCourseCode(courseCode);
  if (input.courseOfferingId) {
    const rows = await db.all<any>(
      `SELECT o.id, o.course_id, o.academic_session_id, o.batch_id, o.section_id, c.code
         FROM course_offerings o JOIN courses c ON c.id = o.course_id WHERE o.id = ?`,
      [input.courseOfferingId],
    );
    const row = rows[0];
    if (!row) throw notFound('Course offering not found');
    if (normalizeCourseCode(String(row.code)) !== normalized || String(row.batch_id) !== input.batchRef || String(row.section_id) !== input.sectionRef) {
      throw validation('The selected course offering is for a different course, batch or section — pick the offering that matches this assignment');
    }
    return {
      status: 'matched',
      offering: {
        id: String(row.id), courseId: String(row.course_id), courseCode: String(row.code),
        academicSessionId: String(row.academic_session_id), batchId: String(row.batch_id), sectionId: String(row.section_id),
      },
    };
  }
  const courses = await db.all<any>(
    `SELECT id, code FROM courses WHERE upper(replace(replace(btrim(code), ' ', ''), '-', '')) = ?`,
    [normalized],
  );
  const course = courses[0];
  if (!course) return { status: 'no_course', courseCode };
  const sessionId = input.academicSessionId ?? null;
  const offerings = await db.all<any>(
    sessionId
      ? `SELECT o.id, o.course_id, o.academic_session_id, o.batch_id, o.section_id FROM course_offerings o
          WHERE o.course_id = ? AND o.academic_session_id = ? AND o.batch_id = ? AND o.section_id = ?`
      : `SELECT o.id, o.course_id, o.academic_session_id, o.batch_id, o.section_id FROM course_offerings o
          WHERE o.course_id = ? AND o.batch_id = ? AND o.section_id = ?`,
    sessionId ? [course.id, sessionId, input.batchRef, input.sectionRef] : [course.id, input.batchRef, input.sectionRef],
  );
  if (offerings.length === 0) {
    return { status: 'no_offering', courseCode, batchRef: input.batchRef, sectionRef: input.sectionRef, academicSessionId: sessionId };
  }
  if (offerings.length > 1) {
    return {
      status: 'ambiguous',
      courseCode,
      offeringIds: offerings.map((o: any) => String(o.id)),
      academicSessionIds: [...new Set(offerings.map((o: any) => String(o.academic_session_id)))],
    };
  }
  const o = offerings[0];
  return {
    status: 'matched',
    offering: {
      id: String(o.id), courseId: String(o.course_id), courseCode: String(course.code),
      academicSessionId: String(o.academic_session_id), batchId: String(o.batch_id), sectionId: String(o.section_id),
    },
  };
}

/** The module profile fields the host upsert copies (exact — same user, same designation). */
export interface FacProfileForHost {
  user_id: string;
  designation: string;
  department: string;
  phone: string | null;
}

/**
 * Validate the effective short form (admin-edited at approval, else
 * the value derived from the name initials — owner directive
 * 2026-12-12): 2–4 letters with an optional trailing digit, stored
 * upper-case. Returns null when blank (NULL on the host row). A
 * short form another approved faculty member already holds is NOT
 * an error: duplicates are allowed, neither holder claims the
 * routine classes (sole-holder guard), and the admin fixes the
 * duplicate by editing one — see `shortFormSharedBy`.
 */
export async function resolveShortForm(
  tx: Db,
  userId: string,
  shortFormIn: unknown,
): Promise<string | null> {
  void tx;
  void userId;
  if (shortFormIn === undefined || shortFormIn === null || (typeof shortFormIn === 'string' && shortFormIn.trim() === '')) return null;
  const shortForm = str(shortFormIn, 'Short form', { max: 5 }).trim().toUpperCase();
  if (!FACULTY_SHORT_FORM_RE.test(shortForm)) {
    throw validation('Short form must be 2–4 letters with an optional trailing digit (for example SAS)');
  }
  return shortForm;
}

/**
 * Resolve the module free-text department to a host `departments.id`
 * (code first, then name, case-insensitive). Returns null when no
 * reliable mapping exists — the caller stores NULL and flags the row
 * for admin review; a department row is never invented from free text.
 */
export async function resolveDepartmentId(tx: Db, department: string): Promise<string | null> {
  const key = department.trim().toUpperCase();
  if (!key) return null;
  const row = await tx.get(
    `SELECT id FROM departments
      WHERE upper(btrim(code)) = ? OR upper(btrim(name)) = ?
      ORDER BY CASE WHEN upper(btrim(code)) = ? THEN 0 ELSE 1 END LIMIT 1`,
    [key, key, key],
  );
  return row ? String((row as any).id) : null;
}

export interface HostProfileUpsertResult {
  id: string;
  /** True when the department could not be mapped — the host row has department_id NULL and needs admin review. */
  departmentUnmapped: boolean;
  shortForm: string | null;
}

/**
 * Upsert the host `faculty_profiles` row for a module profile, inside
 * the caller's transaction (`tx` — see the header note). Exact
 * identity: same `user_id`, designation copied verbatim. On
 * re-approval the existing row is updated in place (same `user_id`
 * unique key); a previously set short form / department survives when
 * the new approval supplies none (`coalesce` keeps the old value).
 */
export async function upsertHostFacultyProfile(
  tx: Db,
  input: {
    facProfile: FacProfileForHost;
    adminUserId: string;
    approvalStatus: 'APPROVED' | 'SUSPENDED';
    reviewReason: string | null;
    shortForm?: unknown;
    now: string;
  },
): Promise<HostProfileUpsertResult> {
  const { facProfile, adminUserId } = input;
  const shortForm = await resolveShortForm(tx, facProfile.user_id, input.shortForm);
  const departmentId = await resolveDepartmentId(tx, facProfile.department);
  const rows = await tx.all<any>(
    `INSERT INTO faculty_profiles
       (id, user_id, designation, department_id, phone, short_form, approval_status,
        reviewed_by, reviewed_at, review_reason, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET
       designation = excluded.designation,
       department_id = coalesce(excluded.department_id, faculty_profiles.department_id),
       phone = excluded.phone,
       short_form = coalesce(excluded.short_form, faculty_profiles.short_form),
       approval_status = excluded.approval_status,
       reviewed_by = excluded.reviewed_by,
       reviewed_at = excluded.reviewed_at,
       review_reason = excluded.review_reason,
       updated_at = excluded.updated_at
     RETURNING id, short_form`,
    [
      newId(), facProfile.user_id, facProfile.designation, departmentId, facProfile.phone,
      shortForm, input.approvalStatus, adminUserId, input.now, input.reviewReason, input.now, input.now,
    ],
  );
  const row = rows[0];
  if (!row) throw new Error('Host faculty profile upsert returned no row');
  return {
    id: String(row.id),
    departmentUnmapped: departmentId === null,
    shortForm: (row.short_form as string | null) ?? null,
  };
}

/**
 * Create/update the `faculty_assignments` row for a linked offering
 * (A4): one faculty per offering (`course_offering_id` UNIQUE). The
 * four maxima are copied from the section course (NOT NULL, no
 * defaults — the values exist to copy). Re-linking an offering to
 * another faculty replaces the assignment row's faculty in place.
 */
export async function syncFacultyAssignment(
  tx: Db,
  input: {
    hostFacultyProfileId: string;
    offeringId: string;
    maxAssignment: number;
    maxProject: number;
    maxOthers: number;
    maxAttendance: number;
    adminUserId: string;
    now: string;
  },
): Promise<string> {
  const rows = await tx.all<any>(
    `INSERT INTO faculty_assignments
       (id, faculty_profile_id, course_offering_id,
        max_assignment_marks, max_project_marks, max_others_marks, max_attendance_marks,
        active, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, true, ?, ?, ?)
     ON CONFLICT (course_offering_id) DO UPDATE SET
       faculty_profile_id = excluded.faculty_profile_id,
       max_assignment_marks = excluded.max_assignment_marks,
       max_project_marks = excluded.max_project_marks,
       max_others_marks = excluded.max_others_marks,
       max_attendance_marks = excluded.max_attendance_marks,
       active = true,
       updated_at = excluded.updated_at
     RETURNING id`,
    [
      newId(), input.hostFacultyProfileId, input.offeringId,
      fmt(input.maxAssignment), fmt(input.maxProject), fmt(input.maxOthers), fmt(input.maxAttendance),
      input.adminUserId, input.now, input.now,
    ],
  );
  const row = rows[0];
  if (!row) throw new Error('Faculty assignment upsert returned no row');
  return String(row.id);
}

/**
 * D-5 guard: true when the section course already has academic
 * history — any attendance session or any marks sheet. Re-linking or
 * unlinking then is refused so attendance/marks rows are never
 * orphaned from their offering context.
 */
export async function hasAcademicActivity(tx: Db, sectionCourseId: string): Promise<boolean> {
  const session = await tx.get('SELECT id FROM fac_attendance_sessions WHERE section_course_id = ? LIMIT 1', [sectionCourseId]);
  if (session) return true;
  const sheet = await tx.get('SELECT id FROM fac_marks_sheets WHERE section_course_id = ? LIMIT 1', [sectionCourseId]);
  return Boolean(sheet);
}

/**
 * Link one section course to one offering (A2 + A4), in one
 * transaction: set `course_offering_id`, point the offering at the
 * host faculty profile, and upsert the `faculty_assignments` row.
 * The host profile is ensured from the module profile when missing
 * (a faculty approved before Phase 2a has no host row yet — the same
 * upsert approval performs, same rules, no invented values).
 * Refuses when the offering is already claimed by another section
 * course or points at another faculty, and refuses a re-link to a
 * different offering while academic activity exists (D-5).
 */
export async function linkSectionCourseToOffering(
  deps: Deps,
  p: Principal | null,
  sectionCourseId: string,
  courseOfferingId: unknown,
) {
  const admin = requireAdmin(deps, p);
  const offeringId = str(courseOfferingId, 'Course offering');
  const now = deps.clock.now().toISOString();
  return deps.db.transaction(async (tx) => {
    const course: any = await tx.get('SELECT * FROM fac_section_courses WHERE id = ?', [sectionCourseId]);
    if (!course) throw notFound('Section course not found');
    const currentOfferingId = (course.course_offering_id as string | null) ?? null;
    if (currentOfferingId === offeringId) {
      return { id: sectionCourseId, courseOfferingId: offeringId, alreadyLinked: true };
    }
    if (currentOfferingId && (await hasAcademicActivity(tx, sectionCourseId))) {
      throw conflict('This assignment already has attendance or marks recorded — it cannot be re-linked to a different offering. Resolve the existing records first.');
    }
    const resolution = await resolveOffering(tx, {
      courseCode: String(course.course_code),
      batchRef: String(course.batch_ref),
      sectionRef: String(course.section_ref),
      courseOfferingId: offeringId,
    });
    if (resolution.status !== 'matched') throw validation('Course offering not found');
    const offering = resolution.offering;
    const other = await tx.get(
      'SELECT id FROM fac_section_courses WHERE course_offering_id = ? AND id <> ? LIMIT 1',
      [offeringId, sectionCourseId],
    );
    if (other) throw conflict('That course offering is already linked to another assignment — unlink it there first');
    const fac: any = await tx.get('SELECT * FROM fac_faculty_profiles WHERE id = ?', [course.faculty_profile_id]);
    if (!fac) throw notFound('Faculty profile not found');
    // CB-5: linking must never resurrect a suspended (or pending /
    // rejected) faculty member. The host upsert below hardcodes
    // APPROVED, so without this guard a link would flip the host
    // `faculty_profiles` row SUSPENDED → APPROVED, wipe the
    // suspension reason, and reactivate the `faculty_assignments`
    // row — while the module profile stays SUSPENDED. Reinstatement
    // belongs exclusively to `decideFaculty` (SUSPENDED → APPROVED
    // transition, with history + reactivation); a link for a
    // non-approved faculty member is refused with 409, mirroring the
    // guard in `adminCreateAssignment` (courses.ts).
    if (fac.approval_status !== 'APPROVED') throw conflict('Courses can only be linked for approved faculty');
    const host = await upsertHostFacultyProfile(tx, {
      facProfile: fac as FacProfileForHost,
      adminUserId: admin.userId,
      approvalStatus: 'APPROVED',
      reviewReason: null,
      now,
    });
    const offeringRow: any = await tx.get('SELECT faculty_profile_id FROM course_offerings WHERE id = ?', [offeringId]);
    if (!offeringRow) throw notFound('Course offering not found');
    if (offeringRow.faculty_profile_id && String(offeringRow.faculty_profile_id) !== host.id) {
      throw conflict('That course offering is already assigned to another faculty member');
    }
    await tx.run('UPDATE fac_section_courses SET course_offering_id = ?, updated_at = ? WHERE id = ?', [offeringId, now, sectionCourseId]);
    await tx.run('UPDATE course_offerings SET faculty_profile_id = ?, updated_at = now() WHERE id = ?', [host.id, offeringId]);
    const assignmentId = await syncFacultyAssignment(tx, {
      hostFacultyProfileId: host.id,
      offeringId,
      // Maxima arrive from the DB as DECIMAL strings — convert through
      // the module's fixed-point parse (hundredths) before formatting
      // back for storage, exactly as guards.mapSectionCourse does.
      maxAssignment: fromDb(course.max_assignment_marks) ?? 0,
      maxProject: fromDb(course.max_project_marks) ?? 0,
      maxOthers: fromDb(course.max_others_marks) ?? 0,
      maxAttendance: fromDb(course.max_attendance_marks) ?? 0,
      adminUserId: admin.userId,
      now,
    });
    return { id: sectionCourseId, courseOfferingId: offeringId, alreadyLinked: false, hostFacultyProfileId: host.id, facultyAssignmentId: assignmentId };
  }).then(async (result) => {
    await deps.audit.write({
      actorUserId: admin.userId, actorRole: admin.role, action: 'COURSE_OFFERING_LINKED',
      entityType: 'section_course', entityId: sectionCourseId,
      metadata: { courseOfferingId: offeringId, hostFacultyProfileId: result.hostFacultyProfileId ?? null },
    });
    return result;
  });
}

/**
 * Unlink a section course from its offering (A2). Refused while
 * attendance sessions or marks sheets exist (D-5). Otherwise the link
 * is cleared, the offering's faculty pointer is cleared (only when it
 * points at this faculty), and the `faculty_assignments` row is
 * deactivated — preserved, not deleted, like a suspension.
 */
export async function unlinkSectionCourseFromOffering(
  deps: Deps,
  p: Principal | null,
  sectionCourseId: string,
) {
  const admin = requireAdmin(deps, p);
  const now = deps.clock.now().toISOString();
  const result = await deps.db.transaction(async (tx) => {
    const course: any = await tx.get('SELECT * FROM fac_section_courses WHERE id = ?', [sectionCourseId]);
    if (!course) throw notFound('Section course not found');
    const offeringId = (course.course_offering_id as string | null) ?? null;
    if (!offeringId) return { id: sectionCourseId, courseOfferingId: null, wasLinked: false };
    if (await hasAcademicActivity(tx, sectionCourseId)) {
      throw conflict('This assignment already has attendance or marks recorded — it cannot be unlinked. Resolve the existing records first.');
    }
    const host: any = await tx.get('SELECT id FROM faculty_profiles WHERE user_id = (SELECT user_id FROM fac_faculty_profiles WHERE id = ?)', [course.faculty_profile_id]);
    const hostId = host ? String(host.id) : null;
    await tx.run('UPDATE fac_section_courses SET course_offering_id = NULL, updated_at = ? WHERE id = ?', [now, sectionCourseId]);
    if (hostId) {
      await tx.run('UPDATE course_offerings SET faculty_profile_id = NULL, updated_at = now() WHERE id = ? AND faculty_profile_id = ?', [offeringId, hostId]);
      await tx.run('UPDATE faculty_assignments SET active = false, updated_at = ? WHERE course_offering_id = ? AND faculty_profile_id = ?', [now, offeringId, hostId]);
    }
    return { id: sectionCourseId, courseOfferingId: null, wasLinked: true };
  });
  await deps.audit.write({
    actorUserId: admin.userId, actorRole: admin.role, action: 'COURSE_OFFERING_UNLINKED',
    entityType: 'section_course', entityId: sectionCourseId, metadata: {},
  });
  return result;
}

/**
 * Shared by assignment creation (`courses.adminCreateAssignment`):
 * resolve + validate the offering for a new assignment, failing with
 * a clear error naming the missing offering instead of auto-creating
 * one. `courseOfferingId` (explicit) wins; otherwise
 * `academicSessionId` scopes the resolution; otherwise the match
 * must be unique across all sessions.
 */
export async function resolveOfferingForNewAssignment(
  db: Db,
  input: {
    courseCode: string;
    batchRef: string;
    sectionRef: string;
    batchLabel: string;
    sectionLabel: string;
    academicSessionId?: string | null;
    courseOfferingId?: string | null;
  },
): Promise<OfferingSummary> {
  const resolution = await resolveOffering(db, {
    courseCode: input.courseCode,
    batchRef: input.batchRef,
    sectionRef: input.sectionRef,
    academicSessionId: input.academicSessionId ?? null,
    courseOfferingId: input.courseOfferingId ?? null,
  });
  if (resolution.status === 'no_course') {
    throw validation(
      `No course with code "${input.courseCode}" exists — create the course in Academic management first`,
    );
  }
  if (resolution.status === 'no_offering') {
    throw validation(
      `No course offering exists for ${input.courseCode} (batch ${input.batchLabel}, section ${input.sectionLabel})` +
        (input.academicSessionId ? ' in the selected academic session' : '') +
        ' — create the offering in Academic management first',
    );
  }
  if (resolution.status === 'ambiguous') {
    throw validation(
      `More than one course offering matches ${input.courseCode} (batch ${input.batchLabel}, section ${input.sectionLabel}) across academic sessions — select the academic session to disambiguate`,
    );
  }
  return resolution.offering;
}
