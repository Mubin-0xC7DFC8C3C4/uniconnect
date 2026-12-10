import type { Principal } from '../adapters/interfaces.ts';
import { AppError, forbidden, notFound } from '../domain/errors.ts';
import type { Deps } from './context.ts';

export interface FacultyProfile { id: string; userId: string; designation: string; department: string; phone: string | null; approvalStatus: 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUSPENDED'; reviewedBy: string | null; reviewedAt: string | null; reviewReason: string | null; createdAt: string }

export const mapProfile = (r: any): FacultyProfile => ({
  id: r.id, userId: r.user_id, designation: r.designation, department: r.department, phone: r.phone ?? null,
  approvalStatus: r.approval_status, reviewedBy: r.reviewed_by ?? null, reviewedAt: r.reviewed_at ?? null, reviewReason: r.review_reason ?? null, createdAt: r.created_at,
});

export function requirePrincipal(p: Principal | null): Principal {
  if (!p) throw new AppError('UNAUTHENTICATED', 'Authentication required');
  return p;
}

export function requireAdmin(deps: Deps, p: Principal | null): Principal {
  const pr = requirePrincipal(p);
  if (!deps.config.adminRoles.includes(pr.role)) throw forbidden('Administrator access required');
  return pr;
}

/** FACULTY role (from host auth) is necessary but not sufficient: approval status is read from the DB on every call. */
export async function requireFacultyAny(deps: Deps, p: Principal | null): Promise<{ principal: Principal; profile: FacultyProfile }> {
  const pr = requirePrincipal(p);
  if (pr.role !== 'FACULTY') throw forbidden('Faculty access required');
  const row = await deps.db.get('SELECT * FROM fac_faculty_profiles WHERE user_id = ?', [pr.userId]);
  if (!row) throw forbidden('No faculty profile exists for this account');
  return { principal: pr, profile: mapProfile(row) };
}

export async function requireApprovedFaculty(deps: Deps, p: Principal | null) {
  const ctx = await requireFacultyAny(deps, p);
  const s = ctx.profile.approvalStatus;
  if (s !== 'APPROVED') {
    const msg = s === 'PENDING' ? 'Your faculty account is awaiting administrator approval'
      : s === 'REJECTED' ? 'Your faculty application was not approved' : 'Your faculty account is suspended';
    throw new AppError('FORBIDDEN', msg, { approvalStatus: s });
  }
  return ctx;
}

export interface SectionCourse {
  id: string; facultyProfileId: string; courseCode: string; courseTitle: string; batchRef: string; batchLabel: string; sectionRef: string; sectionLabel: string;
  maxAssignment: number; maxProject: number; maxOthers: number; maxAttendance: number; active: boolean;
  /** Linked host offering (0022, Phase 2a) — null while the assignment is unlinked. */
  courseOfferingId: string | null;
}
import { fromDb } from '../domain/decimal.ts';
export const mapSectionCourse = (r: any): SectionCourse => ({
  id: r.id, facultyProfileId: r.faculty_profile_id, courseCode: r.course_code, courseTitle: r.course_title,
  batchRef: r.batch_ref, batchLabel: r.batch_label, sectionRef: r.section_ref, sectionLabel: r.section_label,
  maxAssignment: fromDb(r.max_assignment_marks)!, maxProject: fromDb(r.max_project_marks)!, maxOthers: fromDb(r.max_others_marks)!, maxAttendance: fromDb(r.max_attendance_marks)!,
  active: r.active === true || r.active === 1,
  courseOfferingId: (r.course_offering_id as string | null) ?? null,
});

/** Ownership check. 404 if the course does not exist, 403 if it belongs to another faculty member. */
export async function requireOwnedSectionCourse(deps: Deps, p: Principal | null, sectionCourseId: string) {
  const { principal, profile } = await requireApprovedFaculty(deps, p);
  const row = await deps.db.get('SELECT * FROM fac_section_courses WHERE id = ?', [sectionCourseId]);
  if (!row) throw notFound('Section course not found');
  const course = mapSectionCourse(row);
  if (course.facultyProfileId !== profile.id) throw forbidden('This course is not assigned to you');
  return { principal, profile, course };
}

/** Admin OR owning faculty — used by read-only shared endpoints. */
export async function requireCourseOwnerOrAdmin(deps: Deps, p: Principal | null, sectionCourseId: string, allowed: Array<'FACULTY' | 'ADMIN'>) {
  const pr = requirePrincipal(p);
  if (deps.config.adminRoles.includes(pr.role)) {
    if (!allowed.includes('ADMIN')) throw forbidden();
    const row = await deps.db.get('SELECT * FROM fac_section_courses WHERE id = ?', [sectionCourseId]);
    if (!row) throw notFound('Section course not found');
    return { principal: pr, course: mapSectionCourse(row), isAdmin: true };
  }
  if (!allowed.includes('FACULTY')) throw forbidden();
  const o = await requireOwnedSectionCourse(deps, p, sectionCourseId);
  return { principal: o.principal, course: o.course, isAdmin: false };
}
