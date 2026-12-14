/**
 * Routine matching (Phase 2 Stage A, design doc §5).
 *
 * Matches extracted routine entries to the academic DB:
 *   course short form -> courses.short_form -> course_offerings
 *   faculty short form -> faculty_profiles.short_form
 *   batch + section -> batches + sections
 *
 * An unknown course short form is flagged `unknown_course` and NEVER
 * guessed. A teacher initial that resolves to no faculty profile (or
 * to several) does NOT block the entry (owner directive 2026-12-12):
 * the entry can still be `matched` with `facultyProfileId` null and a
 * "teacher not linked yet" note — the initial is preserved on the
 * stored row and linking happens when the faculty account exists.
 * Matching is a pure function over a small `RoutineDb`
 * port so it is unit-testable without a database; `createSqlRoutineDb`
 * implements the port over `getSql()`.
 */
import type { RoutineEntry } from "./extract.server.ts";
import { getSql } from "../db.ts";
import {
  initialHolders,
  loadApprovedFaculty,
  type ApprovedFaculty,
} from "../faculty/approved-faculty.ts";

export type RoutineMatchStatus =
  | "matched"
  | "unknown_course"
  | "unknown_faculty"
  | "missing_batch_section"
  | "ambiguous"
  | "removed";

export interface MatchedRoutineEntry extends RoutineEntry {
  matchStatus: RoutineMatchStatus;
  matchNotes: string | null;
  courseId: string | null;
  courseOfferingId: string | null;
  batchId: string | null;
  sectionId: string | null;
  facultyProfileId: string | null;
}

/** Minimal DB port the matcher needs (implemented by createSqlRoutineDb). */
export interface RoutineDb {
  findCourseByShortForm(shortForm: string): Promise<{ id: string; code: string } | null>;
  /**
   * D8 (Owner Decision Resolution 2026-12-11): returns EVERY
   * approved faculty member who could claim the short form —
   * never a single arbitrary row. Short forms carry NO unique
   * constraint (two faculty may legitimately share one), so the
   * matcher must see all matches to tell "unknown" (0) from
   * "ambiguous" (2+) apart. The caller never auto-links an
   * ambiguous short form. Since 2026-12-13 the match is
   * candidate-based: a routine initial matches a faculty member
   * when it is ANY of their name-derived candidate forms
   * ("Tajbin Jahan" claims both "TJ" and "TJN"), and the
   * sole-approved-holder guard applies across candidates. `id`
   * is the host `faculty_profiles.id` to link, or null for an
   * approved faculty member with no host row yet (counts as a
   * holder for ambiguity, but there is nothing to link to).
   */
  findFacultyByShortForm(shortForm: string): Promise<{ id: string | null }[]>;
  /**
   * Batch numbers are unique per program, not globally. Callers that
   * know the program (extraction seeds BSc CSE; correction/restore
   * derive it from the stored batch or the seeded program) pass
   * `programId` so a same-numbered batch in another program can
   * never be picked. Omitted = legacy unscoped lookup.
   */
  findBatch(batchNo: string, programId?: string | null): Promise<{ id: string } | null>;
  findSection(batchId: string, name: string): Promise<{ id: string } | null>;
  findOffering(courseId: string, sessionId: string | null, batchId: string, sectionId: string): Promise<{ id: string } | null>;
}

export function createSqlRoutineDb(
  sqlProvider: () => Promise<import("../db.ts").Sql> = getSql,
): RoutineDb {
  return buildRoutineDb(async (text, params) => {
    const sql = await sqlProvider();
    return sql.query(text, params);
  });
}

/**
 * The same port over a `DbPort` — for callers that must match
 * INSIDE a transaction (D6 restore revalidates inside the version
 * transaction). The matcher must read through the transaction's
 * connection: reading through the shared pool / a second client
 * from inside a PGLite transaction deadlocks (the transaction
 * waits for the matcher query, which waits for the connection the
 * transaction holds). Production Postgres has the same hazard in
 * miniature (a second pool client would see pre-transaction state).
 */
export function createRoutineDbFromPort(db: import("../registration/register.server.ts").DbPort): RoutineDb {
  return buildRoutineDb(async (text, params) => db.query(text, params) as Promise<never[]>);
}

function buildRoutineDb(
  query: <T>(text: string, params: unknown[]) => Promise<T[]>,
): RoutineDb {
  // Approved faculty + candidate initials, loaded once per matcher
  // instance (extraction / correction / restore) — the candidate
  // set is small and the same for every entry in the run.
  let approvedPromise: Promise<ApprovedFaculty[]> | null = null;
  const approvedFaculty = () => {
    approvedPromise ??= loadApprovedFaculty(
      query as (text: string, params: unknown[]) => Promise<Record<string, unknown>[]>,
    );
    return approvedPromise;
  };
  return {
    async findCourseByShortForm(shortForm) {
      // limit 2: several courses sharing one normalized short form
      // is ambiguous data — never pick one arbitrarily. The entry
      // stays unknown_course until an Admin merges/renames them
      // (seeding reports the same failure by name).
      const rows = await query<{ id: string; code: string }>(
        `select id, code from courses where upper(btrim(short_form)) = $1 limit 2`,
        [shortForm.trim().toUpperCase()],
      );
      return rows.length === 1 ? rows[0] : null;
    },
    async findFacultyByShortForm(shortForm) {
      // D8 + variant matching (2026-12-13): every APPROVED faculty
      // member whose candidate initials include the printed form —
      // no `limit 1`, so the matcher can mark the entry ambiguous
      // instead of silently picking one holder.
      const approved = await approvedFaculty();
      return initialHolders(shortForm, approved).map((faculty) => ({
        id: faculty.hostProfileId,
      }));
    },
    async findBatch(batchNo, programId) {
      const rows = await query<{ id: string }>(
        `select id from batches
          where batch_no = $1 and ($2::text is null or program_id = $2)
          limit 1`,
        [Number(batchNo), programId ?? null],
      );
      return rows[0] ?? null;
    },
    async findSection(batchId, name) {
      const rows = await query<{ id: string }>(
        `select id from sections where batch_id = $1 and upper(btrim(name)) = $2 limit 1`,
        [batchId, name.trim().toUpperCase()],
      );
      return rows[0] ?? null;
    },
    async findOffering(courseId, sessionId, batchId, sectionId) {
      if (!sessionId) return null;
      const rows = await query<{ id: string }>(
        `select id from course_offerings
          where course_id = $1 and academic_session_id = $2 and batch_id = $3 and section_id = $4 limit 1`,
        [courseId, sessionId, batchId, sectionId],
      );
      return rows[0] ?? null;
    },
  };
}

export interface RoutineMatchSummary {
  total: number;
  /** Entries whose primary match status is `matched`. */
  matched: number;
  /**
   * Entries whose course short form did not resolve. Counted
   * independently of the other categories: one entry can carry
   * several unresolved references at once (its notes list them
   * all), so these counts are NOT a partition of `total` — they
   * are "entries with this problem", and they must agree with the
   * per-entry notes. (Live 2026-12-11: every entry had an unknown
   * course AND an unknown faculty AND a missing batch/section,
   * while the summary said "0 unknown faculty · 0 missing
   * batch/section" because it counted only each entry's FIRST
   * failure.)
   */
  unknownCourse: number;
  /**
   * Entries whose teacher initial resolved to no faculty profile
   * ("teacher not linked yet"). Information only since 2026-12-12:
   * counted among matched entries too, never a publish blocker.
   */
  unknownFaculty: number;
  /** Entries whose batch/section did not resolve (see above). */
  missingBatchSection: number;
  /** Entries whose teacher initial is shared by 2+ profiles. */
  ambiguous: number;
  /**
   * Entries the Admin removed while resolving a conflict (0045).
   * A removed entry is kept, never published and never re-validated;
   * it counts here and nowhere else.
   */
  removed: number;
}

/**
 * A stored routine-entry row, as the preview reads it back: the
 * primary match status plus the resolved-reference ids the matcher
 * wrote. `batchNo` / `section` come from the preview's batch/section
 * join, so they are null exactly when the stored batch/section id
 * is null (or the referenced row is gone).
 */
export interface RoutineStoredEntryRef {
  matchStatus: string;
  facultyShortForm: string | null;
  facultyProfileId: string | null;
  batchNo: number | null;
  section: string | null;
  /**
   * The matcher's stored note. A `matched` entry whose teacher is
   * not linked yet carries the reason here (no profile vs several
   * profiles sharing the initial); the stored row has no other
   * field that tells those apart, so the live counts read it.
   */
  matchNotes?: string | null;
}

/**
 * The preview header's match counts, counted LIVE from the stored
 * rows — the same source the validator re-validates from — so the
 * header, the error box and the per-entry notes agree on every
 * upload, including one extracted before a counting fix. The stored
 * `extraction_summary` is NOT the source for these numbers: it is
 * written once at extraction time (with the matcher's then-current
 * counting rules) and never updated by corrections or conflict
 * resolutions, so on an older upload it disagrees with the notes
 * (live 2026-12-11: the Autumn 2026 upload's stored summary still
 * said "0 unknown faculty · 0 missing batch/section" while every
 * entry's note named an unknown faculty and a missing
 * batch/section).
 *
 * Equivalence with `matchRoutineEntries`' summary, for rows the
 * matcher wrote:
 * - unknown course: the matcher assigns the primary status from the
 *   FIRST failure and a course failure always wins it, so an
 *   unresolved course is exactly the entries whose primary status
 *   is `unknown_course`.
 * - unknown faculty (teacher not linked yet): counted as
 *   INFORMATION, including among `matched` entries — an unlinked
 *   teacher no longer blocks publishing (owner directive
 *   2026-12-12), but the header still says how many classes have
 *   no linked teacher. The stored `faculty_profile_id` is set
 *   exactly when the initial resolved to one profile.
 * - ambiguous: several faculty profiles share the initial. The
 *   entry is `matched` with no linked teacher; the stored note is
 *   what tells it apart from a plain unlinked teacher.
 * - missing batch/section: the matcher counts either reference
 *   unresolved; the stored ids surface as nulls exactly then.
 * Legacy rows written before 2026-12-12 can still carry the
 * `unknown_faculty` / `ambiguous` primary statuses; they count the
 * same way here and convert to `matched` on re-extraction.
 */
export function liveRoutineMatchCounts(
  entries: RoutineStoredEntryRef[],
): RoutineMatchSummary {
  let matched = 0;
  let unknownCourse = 0;
  let unknownFaculty = 0;
  let missingBatchSection = 0;
  let ambiguous = 0;
  let removed = 0;
  for (const e of entries) {
    if (e.matchStatus === "removed") {
      // 0045: a removed class is kept but counts in no failure
      // category — it is not unknown, not ambiguous, not missing.
      removed += 1;
      continue;
    }
    if (e.matchStatus === "matched") matched += 1;
    else if (e.matchStatus === "unknown_course") unknownCourse += 1;
    // Teacher linkage is information, not a blocker: count it for
    // matched and unmatched entries alike. An ambiguous initial
    // (several profiles share it — legacy `ambiguous` status, or
    // the matcher's note on a matched row) is NOT an unknown
    // faculty: it resolved, just not to one person.
    const teacherAmbiguous =
      e.matchStatus === "ambiguous" ||
      (e.facultyProfileId == null &&
        (e.matchNotes ?? "").includes("multiple faculty profiles share short form"));
    if (teacherAmbiguous && e.facultyShortForm) ambiguous += 1;
    else if (e.facultyShortForm && e.facultyProfileId == null) unknownFaculty += 1;
    if (e.matchStatus !== "matched" && (e.batchNo == null || e.section == null)) missingBatchSection += 1;
  }
  return {
    total: entries.length,
    matched,
    unknownCourse,
    unknownFaculty,
    missingBatchSection,
    ambiguous,
    removed,
  };
}
export async function matchRoutineEntries(
  entries: RoutineEntry[],
  db: RoutineDb,
  academicSessionId: string | null,
  opts: { programId?: string | null } = {},
): Promise<{ entries: MatchedRoutineEntry[]; summary: RoutineMatchSummary }> {
  const courseCache = new Map<string, { id: string; code: string } | null>();
  const facultyCache = new Map<string, { id: string | null }[]>();
  const batchCache = new Map<string, { id: string } | null>();
  const sectionCache = new Map<string, { id: string } | null>();
  const offeringCache = new Map<string, { id: string } | null>();

  const out: MatchedRoutineEntry[] = [];
  const summary: RoutineMatchSummary = {
    total: entries.length,
    matched: 0,
    unknownCourse: 0,
    unknownFaculty: 0,
    missingBatchSection: 0,
    ambiguous: 0,
    removed: 0,
  };

  for (const e of entries) {
    const notes: string[] = [];
    let status: RoutineMatchStatus = "matched";

    const courseKey = e.courseShortForm.trim().toUpperCase();
    let course = courseCache.get(courseKey);
    if (course === undefined) {
      course = await db.findCourseByShortForm(e.courseShortForm);
      courseCache.set(courseKey, course);
    }
    if (!course) {
      status = "unknown_course";
      notes.push(`unknown course short form "${e.courseShortForm}"`);
    }

    // D8 + owner directives 2026-12-12 / 2026-12-13: candidate
    // matching against approved faculty. The lookup returns every
    // approved holder of the printed initial (any candidate form):
    // exactly one with a host profile → link; none, several, or a
    // holder with no host row yet → the teacher is simply not
    // linked yet. That NEVER sets the primary status and never
    // blocks publishing — the class is real whether or not the
    // teacher has an account — and no faculty account is ever
    // created from the PDF. The note keeps the reason visible, and
    // the initial itself is preserved on the stored row.
    let faculty: { id: string } | null = null;
    let facultyMatches: { id: string | null }[] = [];
    let facultyAmbiguous = false;
    if (e.facultyShortForm) {
      const fKey = e.facultyShortForm.trim().toUpperCase();
      facultyMatches = facultyCache.get(fKey) ?? [];
      if (!facultyCache.has(fKey)) {
        facultyMatches = await db.findFacultyByShortForm(e.facultyShortForm);
        facultyCache.set(fKey, facultyMatches);
      }
      if (facultyMatches.length === 1 && facultyMatches[0].id) {
        faculty = { id: facultyMatches[0].id };
      } else if (facultyMatches.length <= 1) {
        notes.push(`teacher "${e.facultyShortForm}" not linked yet`);
      } else {
        facultyAmbiguous = true;
        notes.push(`multiple faculty profiles share short form "${e.facultyShortForm}" — teacher not linked yet; an Admin must decide which one teaches this class`);
      }
    }

    const batchKey = `${opts.programId ?? ""}:${e.batchNo}`;
    let batch = batchCache.get(batchKey);
    if (batch === undefined) {
      batch = await db.findBatch(e.batchNo, opts.programId ?? null);
      batchCache.set(batchKey, batch);
    }
    let section: { id: string } | null = null;
    if (batch) {
      const sKey = `${batch.id}:${e.section}`;
      section = sectionCache.get(sKey) ?? null;
      if (!sectionCache.has(sKey)) {
        section = await db.findSection(batch.id, e.section);
        sectionCache.set(sKey, section);
      }
    }
    if (!batch || !section) {
      if (status === "matched") status = "missing_batch_section";
      notes.push(`batch ${e.batchNo} section ${e.section} not found in the academic DB`);
    }

    let offering: { id: string } | null = null;
    if (course && batch && section) {
      const oKey = `${course.id}:${academicSessionId}:${batch.id}:${section.id}`;
      offering = offeringCache.get(oKey) ?? null;
      if (!offeringCache.has(oKey)) {
        offering = await db.findOffering(course.id, academicSessionId, batch.id, section.id);
        offeringCache.set(oKey, offering);
      }
      if (!offering) {
        notes.push(
          academicSessionId
            ? `no course offering for ${course.code} in this session for batch ${e.batchNo} section ${e.section}`
            : "no academic session selected — offering cannot be resolved",
        );
      }
    }

    if (status === "matched" && !offering) {
      // Course + batch/section resolve but there is no offering row
      // yet: not an error in the PDF, but the entry cannot be
      // published until the offering exists (extraction seeding
      // normally creates it). Keep it "matched" on identity and
      // say so in the note.
      notes.push("matched on course/batch/section; offering must be created before publishing");
    }

    // The primary status is the FIRST blocking failure (unknown
    // course, then missing batch/section — it drives the
    // validator's one issue per entry and the publish guard). An
    // unlinked or ambiguous teacher is never a primary status. The
    // summary counts every unresolved reference independently —
    // unlinked/ambiguous teachers included, as information — so it
    // agrees with the notes, which list them all.
    if (status === "matched") summary.matched += 1;
    if (!course) summary.unknownCourse += 1;
    if (e.facultyShortForm && !faculty && !facultyAmbiguous) summary.unknownFaculty += 1;
    if (facultyAmbiguous) summary.ambiguous += 1;
    if (!batch || !section) summary.missingBatchSection += 1;
    out.push({
      ...e,
      matchStatus: status,
      matchNotes: notes.length > 0 ? notes.join("; ") : null,
      courseId: course?.id ?? null,
      courseOfferingId: offering?.id ?? null,
      batchId: batch?.id ?? null,
      sectionId: section?.id ?? null,
      facultyProfileId: faculty?.id ?? null,
    });
  }
  return { entries: out, summary };
}
