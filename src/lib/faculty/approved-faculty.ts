/**
 * Approved faculty + their routine-initial candidates (owner
 * directive 2026-12-13, variant matching).
 *
 * One loader shared by every matching site — routine extraction
 * linking (`../routine/match.server.ts`), academic seeding
 * (`../routine/seed.server.ts`), the faculty routine read
 * (`./services/routine-read.ts`), approval backfill
 * (`./services/faculty.ts`) and course-workspace provisioning
 * (`./services/workspace-sync.ts`) — so the candidate set and the
 * sole-approved-holder guard can never drift apart between sites.
 *
 * A faculty member counts as approved when EITHER profile table
 * says APPROVED (host `faculty_profiles`, populated on approval,
 * or module `fac_faculty_profiles` — the same union the routine
 * read's holder check has always used). The effective stored short
 * form is the host value first, module fallback.
 *
 * The query takes no parameters, so it runs unchanged on the host
 * `$n` port and the module `?` Db alike.
 */
import {
  shortFormCandidates,
  type ApprovedFacultyInitials,
} from "./short-form.ts";

export interface ApprovedFaculty extends ApprovedFacultyInitials {
  /** Host `faculty_profiles.id`, null for a module-only approval. */
  hostProfileId: string | null;
  /** Module `fac_faculty_profiles.id`, null when no module row. */
  moduleProfileId: string | null;
  /** Every routine initial that may belong to this faculty member. */
  candidates: string[];
}

export const APPROVED_FACULTY_SQL = `
  select u.id as user_id, u.name as full_name,
         fp.id as host_profile_id, fp.short_form as host_short_form,
         ffp.id as module_profile_id, ffp.short_form as module_short_form
    from "user" u
    left join faculty_profiles fp
      on fp.user_id = u.id and fp.approval_status = 'APPROVED'
    left join fac_faculty_profiles ffp
      on ffp.user_id = u.id and ffp.approval_status = 'APPROVED'
   where fp.id is not null or ffp.id is not null`;

type QueryPort = (
  text: string,
  params: unknown[],
) => Promise<Record<string, unknown>[]>;

/** Load every approved faculty member with their candidate initials. */
export async function loadApprovedFaculty(
  query: QueryPort,
): Promise<ApprovedFaculty[]> {
  const rows = await query(APPROVED_FACULTY_SQL, []);
  return rows.map((r) => {
    const fullName = (r.full_name as string | null) ?? null;
    const storedShortForm =
      (r.host_short_form as string | null) ??
      (r.module_short_form as string | null) ??
      null;
    return {
      userId: String(r.user_id),
      fullName,
      storedShortForm,
      hostProfileId: r.host_profile_id ? String(r.host_profile_id) : null,
      moduleProfileId: r.module_profile_id
        ? String(r.module_profile_id)
        : null,
      candidates: shortFormCandidates(fullName, storedShortForm),
    };
  });
}

/**
 * Approved faculty who could claim this routine initial via any
 * candidate form. Exactly one = linkable; zero = teacher not
 * linked yet; two or more = ambiguous, claimed by neither
 * (sole-approved-holder guard).
 */
export function initialHolders(
  initial: string,
  approved: ApprovedFaculty[],
): ApprovedFaculty[] {
  const wanted = initial.trim().toUpperCase();
  if (!wanted) return [];
  return approved.filter((faculty) => faculty.candidates.includes(wanted));
}
