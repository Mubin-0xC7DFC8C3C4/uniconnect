/**
 * Routine matching (Phase 2 Stage A, design doc §5).
 *
 * Matches extracted routine entries to the academic DB:
 *   course short form -> courses.short_form -> course_offerings
 *   faculty short form -> faculty_profiles.short_form
 *   batch + section -> batches + sections
 *
 * Unknown short forms are flagged `unknown_course` / `unknown_faculty`
 * and NEVER guessed. Matching is a pure function over a small `RoutineDb`
 * port so it is unit-testable without a database; `createSqlRoutineDb`
 * implements the port over `getSql()`.
 */
import type { RoutineEntry } from "./extract.server.ts";
import { getSql } from "../db.ts";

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
   * faculty profile sharing the short form — never a single
   * arbitrary row. Short forms carry NO unique constraint (two
   * faculty may legitimately share one), so the matcher must see
   * all matches to tell "unknown" (0) from "ambiguous" (2+) apart.
   * The caller never auto-links an ambiguous short form.
   */
  findFacultyByShortForm(shortForm: string): Promise<{ id: string }[]>;
  findBatch(batchNo: string): Promise<{ id: string } | null>;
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
  return {
    async findCourseByShortForm(shortForm) {
      const rows = await query<{ id: string; code: string }>(
        `select id, code from courses where upper(btrim(short_form)) = $1 limit 1`,
        [shortForm.trim().toUpperCase()],
      );
      return rows[0] ?? null;
    },
    async findFacultyByShortForm(shortForm) {
      // D8: no `limit 1` — every profile sharing the short form is
      // returned so the matcher can mark the entry ambiguous instead
      // of silently picking one.
      const rows = await query<{ id: string }>(
        `select id from faculty_profiles where upper(btrim(short_form)) = $1`,
        [shortForm.trim().toUpperCase()],
      );
      return rows;
    },
    async findBatch(batchNo) {
      const rows = await query<{ id: string }>(
        `select id from batches where batch_no = $1 limit 1`,
        [Number(batchNo)],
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
  /** Entries whose faculty short form did not resolve (see above). */
  unknownFaculty: number;
  /** Entries whose batch/section did not resolve (see above). */
  missingBatchSection: number;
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
 * - unknown faculty: the matcher counts a short form that was
 *   supplied and did not resolve; the stored `faculty_profile_id`
 *   is the matcher's faculty id, set exactly when it resolved.
 * - missing batch/section: the matcher counts either reference
 *   unresolved; the stored ids surface as nulls exactly then.
 * A `matched` entry has no unresolved references by definition, so
 * it contributes to no failure category even if its stored
 * `faculty_profile_id` was never populated (rows inserted without
 * going through the matcher). An `ambiguous` entry (D8: several
 * faculty profiles share one short form) counts under `ambiguous`
 * only — its faculty reference is unresolved-but-known, not unknown.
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
    if (e.matchStatus === "matched") {
      matched += 1;
      continue;
    }
    if (e.matchStatus === "unknown_course") unknownCourse += 1;
    // D8: an ambiguous entry is NOT an unknown faculty — the short
    // form resolved to several profiles, and the entry waits for an
    // Admin decision rather than a new faculty account.
    if (e.matchStatus === "ambiguous") ambiguous += 1;
    if (e.matchStatus !== "ambiguous" && e.facultyShortForm && e.facultyProfileId == null) unknownFaculty += 1;
    if (e.batchNo == null || e.section == null) missingBatchSection += 1;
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
): Promise<{ entries: MatchedRoutineEntry[]; summary: RoutineMatchSummary }> {
  const courseCache = new Map<string, { id: string; code: string } | null>();
  const facultyCache = new Map<string, { id: string }[]>();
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

    // D8: short-form-first EXACT matching. The lookup returns every
    // profile sharing the short form: 0 → unknown, 1 → link, 2+ →
    // ambiguous — never auto-link, never create a faculty account
    // from the PDF, and no unique constraint on short forms. An
    // ambiguous entry waits for a named Admin decision (correction).
    let faculty: { id: string } | null = null;
    let facultyMatches: { id: string }[] = [];
    let facultyAmbiguous = false;
    if (e.facultyShortForm) {
      const fKey = e.facultyShortForm.trim().toUpperCase();
      facultyMatches = facultyCache.get(fKey) ?? [];
      if (!facultyCache.has(fKey)) {
        facultyMatches = await db.findFacultyByShortForm(e.facultyShortForm);
        facultyCache.set(fKey, facultyMatches);
      }
      if (facultyMatches.length === 1) {
        faculty = facultyMatches[0];
      } else if (facultyMatches.length === 0) {
        if (status === "matched") status = "unknown_faculty";
        notes.push(`unknown faculty short form "${e.facultyShortForm}"`);
      } else {
        facultyAmbiguous = true;
        if (status === "matched") status = "ambiguous";
        notes.push(`multiple faculty profiles share short form "${e.facultyShortForm}" — an Admin must decide which one teaches this class`);
      }
    }

    const batchKey = e.batchNo;
    let batch = batchCache.get(batchKey);
    if (batch === undefined) {
      batch = await db.findBatch(e.batchNo);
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
      // Course + faculty + batch/section all resolve but there is no
      // offering row yet: not an error in the PDF, but the entry cannot
      // be published until Admin creates the offering. Keep it
      // "matched" on identity and say so in the note.
      notes.push("matched on course/faculty/batch/section; offering must be created before publishing");
    }

    // The primary status is the FIRST failure (it drives the
    // validator's one issue per entry and the publish guard). The
    // summary counts every unresolved reference independently, so
    // it agrees with the notes below, which list them all.
    // (D8: the matcher CAN produce an "ambiguous" status — when
    // several faculty profiles share one short form. The validator
    // reports it as a warning; the publish guard still blocks the
    // entry because its status is not "matched".)
    if (status === "matched") summary.matched += 1;
    if (!course) summary.unknownCourse += 1;
    if (e.facultyShortForm && facultyMatches.length === 0) summary.unknownFaculty += 1;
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
