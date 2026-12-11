/**
 * Faculty routine read (Phase 2C, A12/A14, PDF p. 3).
 *
 * The faculty member's OWN classes from the CURRENT published
 * routine (`routine_versions.is_current`), and nothing else. There is
 * no batch/section/offering/faculty parameter to manipulate: the
 * function takes only the authenticated principal and resolves
 * everything server-side, in this order:
 *
 * 1. `requireApprovedFaculty` — the caller's module profile
 *    (`fac_faculty_profiles`, approval read live from the DB).
 * 2. The caller's host profile (`faculty_profiles`, same `user_id`,
 *    populated on approval in Phase 2a) — entries whose
 *    `faculty_profile_id` is that profile are the faculty's classes.
 * 3. The caller's linked offerings (`fac_section_courses` rows owned
 *    by the module profile with a 0022 `course_offering_id`) —
 *    entries whose `course_offering_id` is one of those are also the
 *    faculty's classes (this covers entries whose
 *    `faculty_profile_id` is NULL or points elsewhere, e.g. a class
 *    matched before the host profile existed).
 *
 * An entry matching either path is returned once (`matchedVia` says
 * which path matched first — host profile wins when both match). A
 * faculty member with no host profile and no linked offerings gets
 * an honest empty result, never another faculty member's classes.
 * Suspended / pending / rejected faculty are refused by step 1,
 * exactly like every other faculty read.
 *
 * VERSION TRACEABILITY (A14 / 0026): each entry carries
 * `routineVersionId` — the 0026 column when set, otherwise the
 * current version for the entry's upload (derived via the shared
 * `routine_upload_id`, the same fallback the admin preview uses).
 * Only current-version entries are returned; superseded versions
 * stay in `routine_versions` / `routine_entries` and remain
 * queryable by Admin — they are never deleted or overwritten.
 *
 * Day navigation is client-side over the returned week (the page
 * filters by `dayOfWeek`); the server returns the whole Sun–Thu
 * week so Previous / Today / Next never needs a round trip.
 */
import type { Principal } from "../adapters/interfaces.ts";
import type { Deps } from "./context.ts";
import { requireApprovedFaculty } from "./guards.ts";

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday"];

export interface FacultyRoutineEntry {
  id: string;
  dayOfWeek: number;
  dayName: string;
  startTime: string;
  endTime: string;
  room: string | null;
  batchNo: number | null;
  batchLabel: string | null;
  section: string | null;
  courseCode: string | null;
  courseTitle: string | null;
  /** Raw course short form as printed in the routine PDF (fallback display when no offering/course row resolves). */
  courseShortForm: string | null;
  facultyShortForm: string | null;
  courseOfferingId: string | null;
  routineUploadId: string;
  /** Linked routine version (0026) — the entry's own column when set, else the current version of its upload. */
  routineVersionId: string | null;
  versionNo: number | null;
  sessionName: string | null;
  publishedAt: string | null;
  /** Which server-side path matched this entry — host profile first, linked offering second. */
  matchedVia: "host_profile" | "linked_offering";
}

export interface FacultyRoutineVersion {
  id: string;
  versionNo: number;
  sessionName: string | null;
  publishedAt: string | null;
}

export interface FacultyRoutine {
  hostFacultyProfileId: string | null;
  linkedOfferingIds: string[];
  versions: FacultyRoutineVersion[];
  entries: FacultyRoutineEntry[];
}

interface VersionRow {
  id: string;
  version_no: number;
  published_at: unknown;
  routine_upload_id: string;
  session_name: string | null;
}

function toIso(value: unknown): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

export async function getMyFacultyRoutine(
  deps: Deps,
  p: Principal | null,
): Promise<FacultyRoutine> {
  const { profile } = await requireApprovedFaculty(deps, p);

  const host = await deps.db.get<{ id: string }>(
    "SELECT id FROM faculty_profiles WHERE user_id = ?",
    [profile.userId],
  );
  const hostFacultyProfileId = host ? String(host.id) : null;

  const linked = await deps.db.all<{ course_offering_id: string }>(
    `SELECT course_offering_id FROM fac_section_courses
      WHERE faculty_profile_id = ? AND active = true AND course_offering_id IS NOT NULL`,
    [profile.id],
  );
  const linkedOfferingIds = linked.map((r) => String(r.course_offering_id));

  if (!hostFacultyProfileId && linkedOfferingIds.length === 0) {
    return { hostFacultyProfileId: null, linkedOfferingIds: [], versions: [], entries: [] };
  }

  const versionRows = await deps.db.all<VersionRow>(
    `SELECT rv.id, rv.version_no, rv.published_at, rv.routine_upload_id, sess.name AS session_name
       FROM routine_versions rv
       LEFT JOIN academic_sessions sess ON sess.id = rv.academic_session_id
      WHERE rv.is_current`,
  );
  const versions: FacultyRoutineVersion[] = versionRows.map((v) => ({
    id: String(v.id),
    versionNo: Number(v.version_no),
    sessionName: (v.session_name as string | null) ?? null,
    publishedAt: toIso(v.published_at),
  }));
  const versionByUpload = new Map<string, FacultyRoutineVersion>(
    versionRows.map((v) => [
      String(v.routine_upload_id),
      {
        id: String(v.id),
        versionNo: Number(v.version_no),
        sessionName: (v.session_name as string | null) ?? null,
        publishedAt: toIso(v.published_at),
      },
    ]),
  );

  // One query, both match paths, deduped by entry id: an entry that
  // matches both the host profile and a linked offering is one class,
  // not two. `matchedVia` is decided in code (host first).
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (hostFacultyProfileId) {
    conditions.push("re.faculty_profile_id = ?");
    params.push(hostFacultyProfileId);
  }
  if (linkedOfferingIds.length > 0) {
    conditions.push(`re.course_offering_id IN (${linkedOfferingIds.map(() => "?").join(", ")})`);
    params.push(...linkedOfferingIds);
  }
  const rows = await deps.db.all<Record<string, unknown>>(
    `SELECT re.id, re.day_of_week, re.start_time, re.end_time, re.room,
            re.course_short_form_raw, re.faculty_short_form_raw,
            re.course_offering_id, re.faculty_profile_id,            re.routine_version_id, re.routine_upload_id,
            b.batch_no, s.name AS section_name,
            c.code AS course_code, c.title AS course_title
       FROM routine_entries re
       LEFT JOIN course_offerings o ON o.id = re.course_offering_id
       LEFT JOIN courses c ON c.id = o.course_id
       LEFT JOIN batches b ON b.id = re.batch_id
       LEFT JOIN sections s ON s.id = re.section_id
      WHERE re.routine_upload_id IN (SELECT routine_upload_id FROM routine_versions WHERE is_current)
        AND re.match_status <> 'removed'
        AND (${conditions.join(" OR ")})
      ORDER BY re.day_of_week, re.start_time, b.batch_no, s.name`,
    params,
  );

  const entries: FacultyRoutineEntry[] = rows.map((r) => {
    const uploadId = String(r.routine_upload_id);
    const version = versionByUpload.get(uploadId) ?? null;
    const batchNo = r.batch_no == null ? null : Number(r.batch_no);
    const section = (r.section_name as string | null) ?? null;
    return {
      id: String(r.id),
      dayOfWeek: Number(r.day_of_week),
      dayName: DAY_NAMES[Number(r.day_of_week)] ?? "",
      startTime: String(r.start_time),
      endTime: String(r.end_time),
      room: (r.room as string | null) ?? null,
      batchNo,
      batchLabel:
        batchNo == null ? null : section ? `${batchNo} ${section}` : `${batchNo}`,
      section,
      courseCode: (r.course_code as string | null) ?? null,
      courseTitle: (r.course_title as string | null) ?? null,
      courseShortForm: (r.course_short_form_raw as string | null) ?? null,
      facultyShortForm: (r.faculty_short_form_raw as string | null) ?? null,
      courseOfferingId: (r.course_offering_id as string | null) ?? null,
      routineUploadId: uploadId,
      routineVersionId: (r.routine_version_id as string | null) ?? version?.id ?? null,
      versionNo: version?.versionNo ?? null,
      sessionName: version?.sessionName ?? null,
      publishedAt: version?.publishedAt ?? null,
      matchedVia:
        hostFacultyProfileId && String(r.faculty_profile_id) === hostFacultyProfileId
          ? "host_profile"
          : "linked_offering",
    };
  });

  return { hostFacultyProfileId, linkedOfferingIds, versions, entries };
}
