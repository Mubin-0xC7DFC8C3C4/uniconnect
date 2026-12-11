/**
 * Find-or-create for the PDF-derived academic session (and semester).
 *
 * Owner ruling 2026-12-11: the session comes from inside the PDF, so
 * extraction creates the `academic_sessions` row when the parsed
 * (term, year) has none yet — `unique (term, year)` is the natural
 * key, so the find-or-create is a single upsert. The same row is
 * reused on every later upload of the same session.
 *
 * STATUS (D5, Owner Decision Resolution 2026-12-11): a newly
 * created session is `draft`. It becomes `active` ONLY after BOTH a
 * Routine and a Result have been published for it (either order) —
 * see `maybeActivateSession`, called from the publish paths in the
 * same transaction as the second publication. If another session is
 * already active, the newly qualified session stays `upcoming` and
 * activation is an explicit Super Admin act (P-1: at most one active
 * session, migration 0030; switching stays an explicit admin act).
 * Publishing does not require the session to be `active` — it only
 * needs the session to exist on the upload — so a `draft` derived
 * session still publishes. A publication never deactivates a session
 * and replacement never changes session status.
 *
 * Server-only (uses the shared DbPort). The pure parsing lives in
 * `./session-from-pdf.ts`.
 */

import type { DbPort } from "../registration/register.server.ts";
import type { DerivedSemester, DerivedSession } from "./session-from-pdf.ts";

export interface FoundSession {
  id: string;
  name: string;
  status: string;
  created: boolean;
}

export interface FoundSemester {
  id: string;
  name: string;
  created: boolean;
}

async function selectSession(
  db: DbPort,
  session: DerivedSession,
): Promise<{ id: string; status: string } | null> {
  const rows = await db.query(
    `select id, status from academic_sessions where term = $1 and year = $2 limit 1`,
    [session.term, session.year],
  );
  if (!rows[0]) return null;
  return { id: String(rows[0].id), status: String(rows[0].status) };
}

export async function findOrCreateAcademicSession(
  db: DbPort,
  session: DerivedSession,
): Promise<FoundSession> {
  const existing = await selectSession(db, session);
  if (existing) {
    return { id: existing.id, name: session.name, status: existing.status, created: false };
  }
  // D5: a new session is always created `draft`. Activation happens
  // only via `maybeActivateSession` once both a Routine and a Result
  // have been published for it. A draft can never violate the
  // one-active index, so the only race here is a concurrent
  // creation of the same (term, year) — re-read and use it.
  try {
    const inserted = await db.query(
      `insert into academic_sessions (name, term, year, status) values ($1, $2, $3, 'draft') returning id`,
      [session.name, session.term, session.year],
    );
    return { id: String(inserted[0].id), name: session.name, status: "draft", created: true };
  } catch (err) {
    const again = await selectSession(db, session);
    if (again) {
      return { id: again.id, name: session.name, status: again.status, created: false };
    }
    throw err;
  }
}

/**
 * D5 activation (call from the Routine and Result publish paths, in
 * the same transaction as the publication, with the transaction's
 * `db`).
 *
 * A session becomes `active` only when BOTH milestones hold: at
 * least one Routine version AND at least one Result publication
 * exist for it. If either is missing, nothing changes. If both hold
 * and the session is `draft` or `upcoming`, it is activated; if
 * another session is already active, the one-active index (0030)
 * refuses the flip and this session stays `upcoming` — activation
 * then needs an explicit Super Admin act, and the current session
 * is NEVER silently deactivated. A `closed` session is never
 * activated here. Replacement never calls this with a status
 * change: it only ever flips `draft`/`upcoming` -> `active`.
 */
export async function maybeActivateSession(
  db: DbPort,
  sessionId: string,
): Promise<{ activated: boolean; status: string }> {
  const rows = await db.query(
    `select status from academic_sessions where id = $1 limit 1`,
    [sessionId],
  );
  if (!rows[0]) return { activated: false, status: "unknown" };
  const current = String(rows[0].status);
  if (current === "active" || current === "closed") {
    return { activated: false, status: current };
  }
  const milestones = await db.query(
    `select
       (exists (select 1 from routine_versions where academic_session_id = $1)) as has_routine,
       (exists (select 1 from result_publications where academic_session_id = $1)) as has_result`,
    [sessionId],
  );
  const m = milestones[0] as { has_routine?: unknown; has_result?: unknown } | undefined;
  if (!m?.has_routine || !m?.has_result) {
    return { activated: false, status: current };
  }
  // D5 activation, race-safe inside a surrounding transaction.
  //
  // BUG (found by the D5 routine test 2026-12-11): the first version
  // of this function caught the one-active index violation and then
  // ran a fallback UPDATE to 'upcoming' — but in Postgres a failed
  // statement ABORTS the whole surrounding transaction, so the
  // fallback failed with 25P02 and the entire publication rolled
  // back (the publish that had just qualified the session failed
  // with it). Two fixes, both needed:
  //  1. The activation UPDATE carries a NOT EXISTS guard, so it
  //     updates zero rows (instead of violating) when another
  //     session is already active — the common blocked case never
  //     errors at all.
  //  2. The attempt runs behind a SAVEPOINT, so the residual race
  //     (a concurrent activation committing between the guard check
  //     and the index insert) rolls back only to the savepoint and
  //     the surrounding publication transaction survives.
  // A qualified session that is blocked stays `upcoming`, never
  // `draft` — and the current session is never deactivated.
  // SAVEPOINT errors outside a transaction block ("SAVEPOINT can
  // only be used in transaction blocks"), so a direct call (no
  // surrounding transaction) simply proceeds without one: there
  // each statement is its own transaction and a violation aborts
  // nothing but itself.
  let savepoint = false;
  try {
    await db.query(`SAVEPOINT d5_activate_session`, []);
    savepoint = true;
  } catch {
    savepoint = false;
  }
  try {
    const updated = await db.query(
      `update academic_sessions set status = 'active', updated_at = now()
         where id = $1 and status <> 'active'
           and not exists (select 1 from academic_sessions where status = 'active' and id <> $1)
         returning id`,
      [sessionId],
    );
    if (savepoint) {
      await db.query(`RELEASE SAVEPOINT d5_activate_session`, []);
    }
    if (updated.length > 0) {
      return { activated: true, status: "active" };
    }
    await db.query(
      `update academic_sessions set status = 'upcoming', updated_at = now() where id = $1 and status <> 'active'`,
      [sessionId],
    );
    return { activated: false, status: "upcoming" };
  } catch (err) {
    const message = err instanceof Error ? err.message : "";
    if (/uq_academic_sessions_one_active/.test(message)) {
      // Roll the failed attempt back to the savepoint so the
      // surrounding publication transaction survives. Without a
      // surrounding transaction there is no savepoint and the
      // failed statement already rolled itself back.
      if (savepoint) {
        try {
          await db.query(`ROLLBACK TO SAVEPOINT d5_activate_session`, []);
        } catch {
          /* nothing to roll back */
        }
        try {
          await db.query(`RELEASE SAVEPOINT d5_activate_session`, []);
        } catch {
          /* ignore */
        }
      }
      await db.query(
        `update academic_sessions set status = 'upcoming', updated_at = now() where id = $1 and status <> 'active'`,
        [sessionId],
      );
      return { activated: false, status: "upcoming" };
    }
    throw err;
  }
}

/**
 * D5: whether a session has met both publication milestones.
 * Used by the explicit-activation guard (an Admin may only activate
 * a session that has both a Routine and a Result published).
 */
export async function sessionHasBothMilestones(
  db: DbPort,
  sessionId: string,
): Promise<boolean> {
  const rows = await db.query(
    `select
       (exists (select 1 from routine_versions where academic_session_id = $1)) as has_routine,
       (exists (select 1 from result_publications where academic_session_id = $1)) as has_result`,
    [sessionId],
  );
  const m = rows[0] as { has_routine?: unknown; has_result?: unknown } | undefined;
  return Boolean(m?.has_routine && m?.has_result);
}

async function selectSemester(
  db: DbPort,
  sessionId: string,
  semester: DerivedSemester,
): Promise<{ id: string } | null> {
  const rows = await db.query(
    `select id from semesters where academic_session_id = $1 and name = $2 limit 1`,
    [sessionId, semester.name],
  );
  if (!rows[0]) return null;
  return { id: String(rows[0].id) };
}

/**
 * Find-or-create the semester under a session. `semesters` has no
 * unique constraint on (academic_session_id, name) — the select-then-
 * insert is the find-or-create, and a concurrent duplicate insert
 * re-reads the first row (a duplicate row is harmless: callers use
 * the returned id).
 */
export async function findOrCreateSemester(
  db: DbPort,
  sessionId: string,
  semester: DerivedSemester,
): Promise<FoundSemester> {
  const existing = await selectSemester(db, sessionId, semester);
  if (existing) return { id: existing.id, name: semester.name, created: false };
  try {
    const inserted = await db.query(
      `insert into semesters (academic_session_id, name, year_no, term_no) values ($1, $2, $3, $4) returning id`,
      [sessionId, semester.name, semester.yearNo, semester.termNo],
    );
    return { id: String(inserted[0].id), name: semester.name, created: true };
  } catch (err) {
    const again = await selectSemester(db, sessionId, semester);
    if (again) return { id: again.id, name: semester.name, created: false };
    throw err;
  }
}
