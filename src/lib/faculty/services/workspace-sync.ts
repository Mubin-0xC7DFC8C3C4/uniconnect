/**
 * Course-workspace auto-provisioning from the published routine
 * (owner brief 2026-12-13).
 *
 * A faculty member's classes come from the published routine
 * (teacher initial → approved faculty, candidate matching), but
 * attendance marking needs a course workspace — a
 * `fac_section_courses` row — per (faculty, batch, section,
 * course). Those rows used to exist only when an admin created an
 * assignment by hand; with the Assignments UI removed, a published
 * routine left `/faculty/attendance` empty ("No attendance courses
 * yet") even though the dashboard showed the classes.
 *
 * `syncFacultyWorkspaces` closes the gap: for every distinct
 * (faculty, offering) in the CURRENT published routine it
 * idempotently creates or links the workspace, its weekly
 * schedule slots, the offering's faculty pointer and the
 * `faculty_assignments` row. It runs:
 * - after a routine publish / restore (all faculty),
 * - after a faculty approval (that faculty — their initials may
 *   only then resolve),
 * - lazily when a faculty member loads their courses (covers the
 *   already-published routine + already-approved faculty, and any
 *   earlier sync failure).
 *
 * Rules:
 * - Faculty resolution is the shared candidate matching
 *   (`../../approved-faculty.ts`): an initial claimed by nobody or
 *   by two approved faculty provisions nothing — never guessed.
 * - Maxima on an auto-created workspace are 0: the spec gives no
 *   defaults (module assumption A1) and provisioning must not
 *   invent marks policy. Existing maxima are never overwritten.
 * - A workspace for the same (course, batch, section) owned by a
 *   different faculty member transfers only when it has NO
 *   academic activity (no attendance sessions, no marks sheet —
 *   the D-5 rule); with history it is left untouched and counted
 *   as skipped, so attendance/marks rows are never orphaned or
 *   stolen.
 * - Nothing is ever deleted or deactivated here: a workspace whose
 *   class leaves the routine stays, with its history.
 * - Schedules are insert-missing (routine slots are added, admin
 *   slots are never removed), except on transfer, where the slot
 *   set is replaced with the routine's.
 *
 * The core speaks the host `$n` query port so the routine publish
 * path (host DbPort) and the faculty module (`?` Db, adapted by
 * the caller) share one implementation. Every statement is
 * idempotent, so a partial failure is healed by the next trigger.
 */
import {
  initialHolders,
  loadApprovedFaculty,
  type ApprovedFaculty,
} from "../approved-faculty.ts";
import { newId } from "../util.ts";

export interface WorkspaceSyncPort {
  query(
    text: string,
    params?: unknown[],
  ): Promise<Record<string, unknown>[]>;
}

export interface WorkspaceSyncSummary {
  /** Workspaces created. */
  created: number;
  /** Existing workspaces re-linked/reactivated for the same faculty. */
  updated: number;
  /** Workspaces transferred from a previous faculty (no history). */
  transferred: number;
  /** Combos left untouched (history owned by another faculty, or no module profile). */
  skipped: number;
  /** Routine initials that resolved to nobody or to two holders. */
  unresolvedInitials: number;
}

interface RoutineSlot {
  dayOfWeek: number;
  startTime: string;
  endTime: string;
  room: string;
}

interface WorkspaceCombo {
  holder: ApprovedFaculty;
  offeringId: string;
  offeringFacultyProfileId: string | null;
  courseCode: string;
  courseTitle: string;
  batchId: string;
  batchLabel: string;
  sectionId: string;
  sectionLabel: string;
  slots: RoutineSlot[];
}

async function hasAcademicActivity(
  port: WorkspaceSyncPort,
  sectionCourseId: string,
): Promise<boolean> {
  const session = await port.query(
    `select id from fac_attendance_sessions where section_course_id = $1 limit 1`,
    [sectionCourseId],
  );
  if (session.length > 0) return true;
  const sheet = await port.query(
    `select id from fac_marks_sheets where section_course_id = $1 limit 1`,
    [sectionCourseId],
  );
  return sheet.length > 0;
}

export async function syncFacultyWorkspaces(
  port: WorkspaceSyncPort,
  opts: {
    /** User recorded as creator/audit actor (admin, or the faculty member on lazy sync). */
    actorUserId: string;
    /** Restrict provisioning to one faculty member (approval / lazy sync). */
    facultyUserId?: string;
    /** Audit even when nothing changed (publish/approval); lazy sync audits on change only. */
    auditAlways?: boolean;
  },
): Promise<WorkspaceSyncSummary> {
  const summary: WorkspaceSyncSummary = {
    created: 0,
    updated: 0,
    transferred: 0,
    skipped: 0,
    unresolvedInitials: 0,
  };

  const approved = await loadApprovedFaculty((text, params) =>
    port.query(text, params),
  );
  if (approved.length === 0) return summary;

  const entries = await port.query(
    `select re.faculty_short_form_raw, re.day_of_week, re.start_time,
            re.end_time, re.room,
            o.id as offering_id, o.faculty_profile_id as offering_faculty_id,
            c.code as course_code, c.title as course_title,
            b.id as batch_id, b.batch_no,
            s.id as section_id, s.name as section_name
       from routine_entries re
       join routine_versions rv
         on rv.routine_upload_id = re.routine_upload_id and rv.is_current
       join course_offerings o on o.id = re.course_offering_id
       join courses c on c.id = o.course_id
       join batches b on b.id = o.batch_id
       join sections s on s.id = o.section_id
      where re.match_status <> 'removed'
        and re.course_offering_id is not null`,
  );
  if (entries.length === 0) return summary;

  // Group the published routine into (faculty, offering) combos.
  const combos = new Map<string, WorkspaceCombo>();
  const unresolved = new Set<string>();
  for (const e of entries) {
    const initial = String(e.faculty_short_form_raw ?? "").trim();
    if (!initial) continue;
    const holders = initialHolders(initial, approved);
    if (holders.length !== 1) {
      unresolved.add(initial.toUpperCase());
      continue;
    }
    const holder = holders[0];
    if (opts.facultyUserId && holder.userId !== opts.facultyUserId) continue;
    const offeringId = String(e.offering_id);
    const key = `${holder.userId}|${offeringId}`;
    let combo = combos.get(key);
    if (!combo) {
      combo = {
        holder,
        offeringId,
        offeringFacultyProfileId: e.offering_faculty_id
          ? String(e.offering_faculty_id)
          : null,
        courseCode: String(e.course_code),
        courseTitle: String(e.course_title),
        batchId: String(e.batch_id),
        batchLabel: String(e.batch_no),
        sectionId: String(e.section_id),
        sectionLabel: String(e.section_name),
        slots: [],
      };
      combos.set(key, combo);
    }
    combo.slots.push({
      dayOfWeek: Number(e.day_of_week),
      startTime: String(e.start_time),
      endTime: String(e.end_time),
      room: e.room == null ? "" : String(e.room),
    });
  }
  summary.unresolvedInitials = unresolved.size;

  for (const combo of combos.values()) {
    const { holder } = combo;
    if (!holder.moduleProfileId) {
      // Workspace rows hang off the module profile; an approved
      // faculty member without one cannot be provisioned (approval
      // normally creates both rows together).
      summary.skipped += 1;
      continue;
    }
    // Match by offering first: an admin-created assignment may spell
    // the course code differently ("CSE 421" vs the routine's
    // "CSE-421") while pointing at the same offering — that row IS
    // this combo's workspace and must not be duplicated.
    const existingRows = await port.query(
      `select id, faculty_profile_id, course_offering_id, active,
              max_assignment_marks, max_project_marks,
              max_others_marks, max_attendance_marks
         from fac_section_courses
        where course_offering_id = $4
           or (course_code = $1 and batch_ref = $2 and section_ref = $3)
        order by (course_offering_id = $4) desc
        limit 1`,
      [combo.courseCode, combo.batchId, combo.sectionId, combo.offeringId],
    );
    const existing = existingRows[0] ?? null;
    let workspaceId: string;
    let maxima = {
      assignment: "0",
      project: "0",
      others: "0",
      attendance: "0",
    };
    let transferred = false;

    if (!existing) {
      workspaceId = newId();
      await port.query(
        `insert into fac_section_courses
           (id, faculty_profile_id, course_code, course_title,
            batch_ref, batch_label, section_ref, section_label,
            course_offering_id,
            max_assignment_marks, max_project_marks,
            max_others_marks, max_attendance_marks,
            active, created_by, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, 0, 0, 0,
                 true, $10, now(), now())
         on conflict (course_code, batch_ref, section_ref) do nothing`,
        [
          workspaceId,
          holder.moduleProfileId,
          combo.courseCode,
          combo.courseTitle,
          combo.batchId,
          combo.batchLabel,
          combo.sectionId,
          combo.sectionLabel,
          combo.offeringId,
          opts.actorUserId,
        ],
      );
      // A concurrent sync may have won the insert; re-read either way.
      const rows = await port.query(
        `select id, faculty_profile_id from fac_section_courses
          where course_offering_id = $4
             or (course_code = $1 and batch_ref = $2 and section_ref = $3)
          order by (course_offering_id = $4) desc
          limit 1`,
        [combo.courseCode, combo.batchId, combo.sectionId, combo.offeringId],
      );
      if (!rows[0] || String(rows[0].faculty_profile_id) !== holder.moduleProfileId) {
        summary.skipped += 1;
        continue;
      }
      workspaceId = String(rows[0].id);
      summary.created += 1;
    } else if (String(existing.faculty_profile_id) === holder.moduleProfileId) {
      workspaceId = String(existing.id);
      maxima = {
        assignment: String(existing.max_assignment_marks),
        project: String(existing.max_project_marks),
        others: String(existing.max_others_marks),
        attendance: String(existing.max_attendance_marks),
      };
      if (
        existing.course_offering_id == null ||
        String(existing.course_offering_id) !== combo.offeringId ||
        existing.active !== true
      ) {
        await port.query(
          `update fac_section_courses
              set course_offering_id = $2, active = true, updated_at = now()
            where id = $1`,
          [workspaceId, combo.offeringId],
        );
        summary.updated += 1;
      }
    } else {
      // Another faculty member owns this combo's workspace. It
      // transfers only with no academic history (D-5); with
      // attendance/marks recorded it is never stolen.
      workspaceId = String(existing.id);
      if (await hasAcademicActivity(port, workspaceId)) {
        summary.skipped += 1;
        continue;
      }
      maxima = {
        assignment: String(existing.max_assignment_marks),
        project: String(existing.max_project_marks),
        others: String(existing.max_others_marks),
        attendance: String(existing.max_attendance_marks),
      };
      await port.query(
        `update fac_section_courses
            set faculty_profile_id = $2, course_offering_id = $3,
                active = true, updated_at = now()
          where id = $1`,
        [workspaceId, holder.moduleProfileId, combo.offeringId],
      );
      await port.query(
        `delete from fac_section_schedules where section_course_id = $1`,
        [workspaceId],
      );
      transferred = true;
      summary.transferred += 1;
    }

    // Weekly slots from the routine (insert-missing; the transfer
    // path cleared the old set above).
    for (const slot of combo.slots) {
      await port.query(
        `insert into fac_section_schedules
           (id, section_course_id, day_of_week, start_time, end_time, room)
         values ($1, $2, $3, $4, $5, $6)
         on conflict (section_course_id, day_of_week, start_time) do nothing`,
        [
          newId(),
          workspaceId,
          slot.dayOfWeek,
          slot.startTime,
          slot.endTime,
          slot.room,
        ],
      );
    }

    // Offering pointer + faculty_assignments (A4), only when the
    // offering is unclaimed or already this faculty member's — or
    // the workspace just transferred to them.
    if (holder.hostProfileId) {
      const pointer = combo.offeringFacultyProfileId;
      if (pointer === null || pointer === holder.hostProfileId || transferred) {
        if (pointer !== holder.hostProfileId) {
          await port.query(
            `update course_offerings
                set faculty_profile_id = $2, updated_at = now()
              where id = $1`,
            [combo.offeringId, holder.hostProfileId],
          );
        }
        await port.query(
          `insert into faculty_assignments
             (id, faculty_profile_id, course_offering_id,
              max_assignment_marks, max_project_marks,
              max_others_marks, max_attendance_marks,
              active, created_by, created_at, updated_at)
           values ($1, $2, $3, $4, $5, $6, $7, true, $8, now(), now())
           on conflict (course_offering_id) do update set
             faculty_profile_id = excluded.faculty_profile_id,
             active = true,
             updated_at = now()`,
          [
            newId(),
            holder.hostProfileId,
            combo.offeringId,
            maxima.assignment,
            maxima.project,
            maxima.others,
            maxima.attendance,
            opts.actorUserId,
          ],
        );
      }
    }
  }

  const changed = summary.created + summary.updated + summary.transferred;
  if (opts.auditAlways || changed > 0) {
    await port
      .query(
        `insert into audit_logs
           (actor_user_id, action, target_type, target_id, metadata, created_at)
         values ($1, 'faculty.workspaces_synced', 'faculty', $2, $3::jsonb, now())`,
        [
          opts.actorUserId,
          opts.facultyUserId ?? "all",
          JSON.stringify({ ...summary }),
        ],
      )
      .catch(() => undefined);
  }
  return summary;
}

/**
 * Adapt the faculty module `Db` (`?` placeholders) to the sync
 * port (`$n`). Parameters are reordered by placeholder index —
 * the sync SQL uses out-of-order placeholders (`set x = $2 where
 * id = $1`), which a naive `$n` → `?` replacement would scramble.
 * Works on the plain Db and on a transaction handle alike.
 */
export function workspaceSyncPortFromModuleDb(db: {
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}): WorkspaceSyncPort {
  return {
    query: (text, params = []) => {
      const ordered: unknown[] = [];
      const translated = text.replace(/\$(\d+)/g, (_match, index) => {
        ordered.push(params[Number(index) - 1]);
        return "?";
      });
      return db.all<Record<string, unknown>>(translated, ordered);
    },
  };
}
