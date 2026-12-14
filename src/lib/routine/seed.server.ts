/**
 * Routine auto-seeding (owner directive 2026-12-12, superseding the
 * earlier never-create-courses rule).
 *
 * When a Routine PDF is read, the academic structure the PDF itself
 * names — department CSE, program BSc CSE, the batches and sections
 * printed in the routine, one course per printed course short form,
 * and one offering per (course, session, batch, section) — is
 * created if it does not exist yet, so the matcher can resolve every
 * entry instead of flagging hundreds of unknown courses. The PDF is
 * the source: nothing is invented beyond what it prints (a seeded
 * course's code and title are its printed short form, and no faculty
 * account is ever created — a teacher initial links to an offering
 * only when exactly one APPROVED host faculty profile carries it).
 * Credit follows the owner rule (2026-12-12): lab 1.5, theory 3,
 * classified by `classifyCourseCredit`; the Admin can edit any
 * course's credit afterwards and re-seeding never overwrites it.
 *
 * Idempotent: existing rows are reused untouched (never updated),
 * inserts use ON CONFLICT DO NOTHING + reselect, and a second run
 * over the same entries creates nothing. A course that cannot be
 * seeded safely (several existing courses share its normalized short
 * form, or its printed short form collides with a different course's
 * code) fails BY NAME in the returned summary without aborting the
 * rest; its entries stay `unknown_course` in the matcher.
 *
 * Every run writes one `routine.academic_seeded` audit row with the
 * counts, the created course short forms, the unlinked/ambiguous
 * teacher initials and the department/program/session ids (no PII —
 * short forms and initials are what the PDF prints).
 */
import type { DbPort } from "../registration/register.server.ts";
import { classifyCourseCredit } from "../academic/course-credit.ts";
import {
  initialHolders,
  loadApprovedFaculty,
} from "../faculty/approved-faculty.ts";
import type { RoutineEntry } from "./extract.server.ts";

export interface RoutineSeedFailedCourse {
  shortForm: string;
  error: string;
}

export interface RoutineSeedSummary {
  departmentId: string;
  departmentCreated: boolean;
  programId: string;
  programCreated: boolean;
  batches: { created: number; reused: number };
  sections: { created: number; reused: number };
  courses: {
    created: number;
    reused: number;
    createdShortForms: string[];
    failed: RoutineSeedFailedCourse[];
  };
  offerings: { created: number; reused: number; facultyLinked: number };
  /** Teacher initials with no APPROVED faculty profile (as printed). */
  unlinkedTeacherInitials: string[];
  /** Teacher initials shared by 2+ APPROVED faculty profiles. */
  ambiguousTeacherInitials: string[];
}

const DEPARTMENT_CODE = "CSE";
const PROGRAM_CODE = "BSC-CSE";
const PROGRAM_NAME = "BSc CSE";

function norm(value: string): string {
  return value.trim().toUpperCase();
}

function ordinal(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1:
      return `${n}st`;
    case 2:
      return `${n}nd`;
    case 3:
      return `${n}rd`;
    default:
      return `${n}th`;
  }
}

/** `$start, $start+1, …` placeholders for an IN list. */
function placeholders(count: number, start = 1): string {
  return Array.from({ length: count }, (_, i) => `$${start + i}`).join(", ");
}

/** Multi-row VALUES tuples: `($1,$2),($3,$4),…` for `rows` × `cols`. */
function valueTuples(rows: number, cols: number, start = 1): string {
  return Array.from({ length: rows }, (_, r) =>
    `(${Array.from({ length: cols }, (_, c) => `$${start + r * cols + c}`).join(", ")})`,
  ).join(", ");
}

async function seedDepartment(
  db: DbPort,
): Promise<{ id: string; created: boolean }> {
  const find = async () => {
    const rows = await db.query(
      `select id from departments
        where upper(btrim(code)) = $1 or upper(btrim(name)) = $1
        order by (upper(btrim(code)) = $1) desc, created_at
        limit 1`,
      [DEPARTMENT_CODE],
    );
    return rows[0] ? String(rows[0].id) : null;
  };
  const existing = await find();
  if (existing) return { id: existing, created: false };
  const inserted = await db.query(
    `insert into departments (name, code) values ($1, $1)
     on conflict (code) do nothing returning id`,
    [DEPARTMENT_CODE],
  );
  if (inserted[0]) return { id: String(inserted[0].id), created: true };
  // Lost a race with a concurrent seed: the row exists now.
  const raced = await find();
  if (!raced) throw new Error("routine seeding: department CSE could not be created or found");
  return { id: raced, created: false };
}

async function seedProgram(
  db: DbPort,
  departmentId: string,
): Promise<{ id: string; created: boolean }> {
  const find = async () => {
    const rows = await db.query(
      `select id from programs where upper(btrim(code)) = $1 limit 1`,
      [PROGRAM_CODE],
    );
    return rows[0] ? String(rows[0].id) : null;
  };
  const existing = await find();
  if (existing) return { id: existing, created: false };
  const inserted = await db.query(
    `insert into programs (department_id, name, code) values ($1, $2, $3)
     on conflict (code) do nothing returning id`,
    [departmentId, PROGRAM_NAME, PROGRAM_CODE],
  );
  if (inserted[0]) return { id: String(inserted[0].id), created: true };
  const raced = await find();
  if (!raced) throw new Error("routine seeding: program BSC-CSE could not be created or found");
  return { id: raced, created: false };
}

export async function seedRoutineAcademicStructure(
  db: DbPort,
  input: {
    uploadId: string;
    actorUserId: string | null;
    sessionId: string;
    entries: RoutineEntry[];
  },
): Promise<RoutineSeedSummary> {
  const { uploadId, actorUserId, sessionId, entries } = input;

  const department = await seedDepartment(db);
  const program = await seedProgram(db, department.id);

  // ---- Batches (distinct printed batch numbers) --------------------
  const batchNos = [
    ...new Set(
      entries
        .map((e) => Number(e.batchNo))
        .filter((n) => Number.isInteger(n) && n > 0),
    ),
  ].sort((a, b) => a - b);
  let batchesCreated = 0;
  const batchIdByNo = new Map<number, string>();
  if (batchNos.length > 0) {
    const inserted = await db.query(
      `insert into batches (program_id, batch_no, name, status)
       values ${batchNos.map((_, i) => `($1, $${2 + i * 2}, $${3 + i * 2}, 'active')`).join(", ")}
       on conflict (program_id, batch_no) do nothing
       returning batch_no`,
      [program.id, ...batchNos.flatMap((n) => [n, ordinal(n)])],
    );
    batchesCreated = inserted.length;
    const rows = await db.query(
      `select id, batch_no from batches
        where program_id = $1 and batch_no in (${placeholders(batchNos.length, 2)})`,
      [program.id, ...batchNos],
    );
    for (const r of rows) batchIdByNo.set(Number(r.batch_no), String(r.id));
  }

  // ---- Sections (distinct batch + printed section, upper-cased) ----
  const sectionKeys = new Map<string, { batchNo: number; name: string }>();
  for (const e of entries) {
    const batchNo = Number(e.batchNo);
    const name = norm(e.section ?? "");
    if (!Number.isInteger(batchNo) || !batchIdByNo.has(batchNo) || !name) continue;
    sectionKeys.set(`${batchNo}:${name}`, { batchNo, name });
  }
  let sectionsCreated = 0;
  const sectionIdByKey = new Map<string, string>();
  if (sectionKeys.size > 0) {
    const batchIds = [...new Set([...sectionKeys.values()].map((s) => batchIdByNo.get(s.batchNo)!))];
    // Reuse an existing section whatever its printed case ("a" vs
    // "A"): the unique constraint is case-sensitive, so inserting the
    // upper-cased name beside a lower-case row would duplicate it.
    const existing = await db.query(
      `select s.id, s.name, b.batch_no from sections s
         join batches b on b.id = s.batch_id
        where s.batch_id in (${placeholders(batchIds.length)})`,
      batchIds,
    );
    for (const r of existing) {
      const key = `${Number(r.batch_no)}:${norm(String(r.name))}`;
      if (sectionKeys.has(key) && !sectionIdByKey.has(key)) {
        sectionIdByKey.set(key, String(r.id));
      }
    }
    const missing = [...sectionKeys.entries()].filter(([key]) => !sectionIdByKey.has(key));
    if (missing.length > 0) {
      const inserted = await db.query(
        `insert into sections (batch_id, name, capacity)
         values ${missing.map((_, i) => `($${1 + i * 2}, $${2 + i * 2}, null)`).join(", ")}
         on conflict (batch_id, name) do nothing
         returning id, batch_id, name`,
        missing.flatMap(([, s]) => [batchIdByNo.get(s.batchNo)!, s.name]),
      );
      sectionsCreated = inserted.length;
      const batchNoById = new Map([...batchIdByNo.entries()].map(([no, id]) => [id, no]));
      for (const r of inserted) {
        const batchNo = batchNoById.get(String(r.batch_id));
        if (batchNo != null) sectionIdByKey.set(`${batchNo}:${norm(String(r.name))}`, String(r.id));
      }
      // Anything still unresolved lost a race: reselect it.
      const unresolved = missing.filter(([key]) => !sectionIdByKey.has(key));
      if (unresolved.length > 0) {
        const rows = await db.query(
          `select s.id, s.name, b.batch_no from sections s
             join batches b on b.id = s.batch_id
            where s.batch_id in (${placeholders(batchIds.length)})`,
          batchIds,
        );
        for (const r of rows) {
          const key = `${Number(r.batch_no)}:${norm(String(r.name))}`;
          if (sectionKeys.has(key) && !sectionIdByKey.has(key)) {
            sectionIdByKey.set(key, String(r.id));
          }
        }
      }
    }
  }

  // ---- Courses (distinct printed short forms) ----------------------
  // Keyed by the normalized short form; the printed form of the first
  // occurrence is what gets stored for a newly seeded course.
  const printedByNorm = new Map<string, string>();
  for (const e of entries) {
    const printed = (e.courseShortForm ?? "").trim();
    if (!printed) continue;
    const key = norm(printed);
    if (!printedByNorm.has(key)) printedByNorm.set(key, printed);
  }
  const courseIdByNorm = new Map<string, string>();
  const createdShortForms: string[] = [];
  const failedCourses: RoutineSeedFailedCourse[] = [];
  let coursesReused = 0;
  if (printedByNorm.size > 0) {
    const norms = [...printedByNorm.keys()];
    const existing = await db.query(
      `select id, code, short_form from courses
        where upper(btrim(short_form)) in (${placeholders(norms.length)})
           or upper(btrim(code)) in (${placeholders(norms.length, norms.length + 1)})`,
      [...norms, ...norms],
    );
    const byShortForm = new Map<string, { id: string; code: string }[]>();
    const byCode = new Map<string, { id: string; shortForm: string | null }[]>();
    for (const r of existing) {
      const sf = r.short_form == null ? null : norm(String(r.short_form));
      if (sf && printedByNorm.has(sf)) {
        byShortForm.set(sf, [...(byShortForm.get(sf) ?? []), { id: String(r.id), code: String(r.code) }]);
      }
      const code = norm(String(r.code));
      if (printedByNorm.has(code)) {
        byCode.set(code, [
          ...(byCode.get(code) ?? []),
          { id: String(r.id), shortForm: r.short_form == null ? null : String(r.short_form) },
        ]);
      }
    }
    const toInsert: { key: string; printed: string }[] = [];
    for (const [key, printed] of printedByNorm) {
      const matches = byShortForm.get(key) ?? [];
      if (matches.length > 1) {
        failedCourses.push({
          shortForm: printed,
          error: `multiple existing courses share the short form "${printed}" — an Admin must merge or rename them before this course can be seeded`,
        });
        continue;
      }
      if (matches.length === 1) {
        // Reused untouched: code/title/credit/department stay as-is.
        courseIdByNorm.set(key, matches[0].id);
        coursesReused += 1;
        continue;
      }
      const codeMatches = byCode.get(key) ?? [];
      if (codeMatches.length > 0) {
        failedCourses.push({
          shortForm: printed,
          error: `an existing course already uses the code "${printed}" (short form ${codeMatches[0].shortForm ? `"${codeMatches[0].shortForm}"` : "not set"}) — seeding "${printed}" would collide with it`,
        });
        continue;
      }
      toInsert.push({ key, printed });
    }
    if (toInsert.length > 0) {
      // code = title = short_form = the printed short form (one
      // shared parameter per row); type + credit from the owner
      // credit rule (lab 1.5, theory 3 — see course-credit.ts),
      // classified with the whole printed batch as partner context.
      const batchContext = [...printedByNorm.values()].map((printed) => ({
        code: printed,
        title: printed,
      }));
      const inserted = await db.query(
        `insert into courses (code, title, short_form, credit, type, department_id)
         values ${toInsert.map((_, i) => `($${1 + i * 4}, $${1 + i * 4}, $${1 + i * 4}, $${2 + i * 4}, $${3 + i * 4}, $${4 + i * 4})`).join(", ")}
         on conflict do nothing
         returning id, short_form`,
        toInsert.flatMap(({ printed }) => {
          const classification = classifyCourseCredit(
            { code: printed, title: printed },
            batchContext,
          );
          return [printed, classification.credit, classification.kind, department.id];
        }),
      );
      for (const r of inserted) {
        const printed = String(r.short_form);
        courseIdByNorm.set(norm(printed), String(r.id));
        createdShortForms.push(printed);
      }
      // A row the insert skipped (concurrent seed / unique race) is
      // reselected; one that still does not resolve fails by name
      // instead of aborting the whole extraction.
      const unresolved = toInsert.filter(({ key }) => !courseIdByNorm.has(key));
      if (unresolved.length > 0) {
        const rows = await db.query(
          `select id, short_form from courses
            where upper(btrim(short_form)) in (${placeholders(unresolved.length)})`,
          unresolved.map(({ key }) => key),
        );
        const found = new Map<string, string[]>();
        for (const r of rows) {
          const key = norm(String(r.short_form));
          found.set(key, [...(found.get(key) ?? []), String(r.id)]);
        }
        for (const { key, printed } of unresolved) {
          const ids = found.get(key) ?? [];
          if (ids.length === 1) {
            courseIdByNorm.set(key, ids[0]);
            coursesReused += 1;
          } else {
            failedCourses.push({
              shortForm: printed,
              error: `course "${printed}" could not be created (a conflicting course row already exists)`,
            });
          }
        }
      }
    }
  }

  // ---- Teacher initials: linkable / unlinked / ambiguous -----------
  const printedInitialByNorm = new Map<string, string>();
  for (const e of entries) {
    const printed = (e.facultyShortForm ?? "").trim();
    if (!printed) continue;
    const key = norm(printed);
    if (!printedInitialByNorm.has(key)) printedInitialByNorm.set(key, printed);
  }
  const linkableProfileByInitial = new Map<string, string>();
  const unlinkedTeacherInitials: string[] = [];
  const ambiguousTeacherInitials: string[] = [];
  if (printedInitialByNorm.size > 0) {
    // Candidate matching (2026-12-13): an initial links only when
    // exactly one APPROVED faculty member could claim it via any
    // name-derived candidate form, and that holder has a host
    // profile to link to.
    const approved = await loadApprovedFaculty((text, params) =>
      db.query(text, params) as Promise<Record<string, unknown>[]>,
    );
    for (const [key, printed] of printedInitialByNorm) {
      const holders = initialHolders(key, approved);
      if (holders.length === 1 && holders[0].hostProfileId) {
        linkableProfileByInitial.set(key, holders[0].hostProfileId);
      } else if (holders.length <= 1) unlinkedTeacherInitials.push(printed);
      else ambiguousTeacherInitials.push(printed);
    }
  }

  // ---- Offerings (distinct course × batch × section) ---------------
  interface OfferingKey {
    courseId: string;
    batchId: string;
    sectionId: string;
    initials: Set<string>;
  }
  const offeringByKey = new Map<string, OfferingKey>();
  for (const e of entries) {
    const courseId = courseIdByNorm.get(norm(e.courseShortForm ?? ""));
    const batchNo = Number(e.batchNo);
    const batchId = batchIdByNo.get(batchNo);
    const sectionId = sectionIdByKey.get(`${batchNo}:${norm(e.section ?? "")}`);
    if (!courseId || !batchId || !sectionId) continue;
    const key = `${courseId}|${batchId}|${sectionId}`;
    let offering = offeringByKey.get(key);
    if (!offering) {
      offering = { courseId, batchId, sectionId, initials: new Set() };
      offeringByKey.set(key, offering);
    }
    const initial = norm(e.facultyShortForm ?? "");
    if (initial) offering.initials.add(initial);
  }
  let offeringsCreated = 0;
  let offeringsReused = 0;
  let facultyLinked = 0;
  if (offeringByKey.size > 0) {
    const offerings = [...offeringByKey.values()];
    const CHUNK = 200;
    for (let i = 0; i < offerings.length; i += CHUNK) {
      const chunk = offerings.slice(i, i + CHUNK);
      // $1 is the session, reused by every tuple; the per-row
      // (course, batch, section) parameters follow it.
      const inserted = await db.query(
        `insert into course_offerings
           (course_id, academic_session_id, semester_id, batch_id, section_id, faculty_profile_id, room, status)
         values ${chunk.map((_, j) => `($${2 + j * 3}, $1, null, $${3 + j * 3}, $${4 + j * 3}, null, null, 'scheduled')`).join(", ")}
         on conflict (course_id, academic_session_id, batch_id, section_id) do nothing
         returning id`,
        [sessionId, ...chunk.flatMap((o) => [o.courseId, o.batchId, o.sectionId])],
      );
      offeringsCreated += inserted.length;
    }
    // Reselect every offering in the set (created + pre-existing).
    const offeringIdByKey = new Map<string, { id: string; facultyProfileId: string | null }>();
    for (let i = 0; i < offerings.length; i += CHUNK) {
      const chunk = offerings.slice(i, i + CHUNK);
      const rows = await db.query(
        `select o.id, o.course_id, o.batch_id, o.section_id, o.faculty_profile_id
           from course_offerings o
           join (values ${valueTuples(chunk.length, 3, 2)}) as k(course_id, batch_id, section_id)
             on k.course_id = o.course_id and k.batch_id = o.batch_id and k.section_id = o.section_id
          where o.academic_session_id = $1`,
        [sessionId, ...chunk.flatMap((o) => [o.courseId, o.batchId, o.sectionId])],
      );
      for (const r of rows) {
        offeringIdByKey.set(`${String(r.course_id)}|${String(r.batch_id)}|${String(r.section_id)}`, {
          id: String(r.id),
          facultyProfileId: (r.faculty_profile_id as string | null) ?? null,
        });
      }
    }
    offeringsReused = offeringIdByKey.size - offeringsCreated;
    if (offeringsReused < 0) offeringsReused = 0;

    // Fill faculty_profile_id only where it is still null, the
    // offering's entries name exactly one teacher initial, and that
    // initial resolves to exactly one APPROVED profile. An existing
    // link is never overwritten.
    const toLink: { offeringId: string; profileId: string }[] = [];
    for (const [key, offering] of offeringByKey) {
      const stored = offeringIdByKey.get(key);
      if (!stored || stored.facultyProfileId) continue;
      if (offering.initials.size !== 1) continue;
      const [initial] = [...offering.initials];
      const profileId = linkableProfileByInitial.get(initial);
      if (profileId) toLink.push({ offeringId: stored.id, profileId });
    }
    for (let i = 0; i < toLink.length; i += CHUNK) {
      const chunk = toLink.slice(i, i + CHUNK);
      const updated = await db.query(
        `update course_offerings o
            set faculty_profile_id = v.profile_id, updated_at = now()
           from (values ${valueTuples(chunk.length, 2)}) as v(id, profile_id)
          where o.id = v.id and o.faculty_profile_id is null
          returning o.id`,
        chunk.flatMap((l) => [l.offeringId, l.profileId]),
      );
      facultyLinked += updated.length;
    }
  }

  const summary: RoutineSeedSummary = {
    departmentId: department.id,
    departmentCreated: department.created,
    programId: program.id,
    programCreated: program.created,
    batches: { created: batchesCreated, reused: batchIdByNo.size - batchesCreated },
    sections: { created: sectionsCreated, reused: sectionIdByKey.size - sectionsCreated },
    courses: {
      created: createdShortForms.length,
      reused: coursesReused,
      createdShortForms: [...createdShortForms].sort(),
      failed: failedCourses,
    },
    offerings: { created: offeringsCreated, reused: offeringsReused, facultyLinked },
    unlinkedTeacherInitials: [...unlinkedTeacherInitials].sort(),
    ambiguousTeacherInitials: [...ambiguousTeacherInitials].sort(),
  };

  await db.query(
    `insert into audit_logs (actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at)
     values ($1, 'routine.academic_seeded', null, 'routine_upload', $2, $3::jsonb, now())`,
    [
      actorUserId,
      uploadId,
      JSON.stringify({ ...summary, sessionId, uploadId }),
    ],
  );

  return summary;
}
