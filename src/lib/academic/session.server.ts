/**
 * Find-or-create for the PDF-derived academic session (and semester).
 *
 * Owner ruling 2026-12-11: the session comes from inside the PDF, so
 * extraction creates the `academic_sessions` row when the parsed
 * (term, year) has none yet — `unique (term, year)` is the natural
 * key, so the find-or-create is a single upsert. The same row is
 * reused on every later upload of the same session.
 *
 * STATUS: a newly created session becomes `active` only when no
 * session is active yet (the first session in an empty system — the
 * demo case). When another session is already active the new one is
 * created `upcoming`: a routine upload must NEVER silently deactivate
 * the current session (P-1: at most one active session, migration
 * 0030; switching stays an explicit admin act). Publishing does not
 * require the session to be `active` — it only needs the session to
 * exist on the upload — so an `upcoming` derived session still
 * publishes. Races (two extractions deriving the same session, or
 * two deriving different sessions while none is active) are handled:
 * a unique-violation re-reads the row, and a one-active violation
 * retries as `upcoming`.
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
  const active = await db.query(
    `select count(*)::int as n from academic_sessions where status = 'active'`,
  );
  let status = (Number(active[0]?.n ?? 0) === 0 ? "active" : "upcoming") as "active" | "upcoming";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const inserted = await db.query(
        `insert into academic_sessions (name, term, year, status) values ($1, $2, $3, $4) returning id`,
        [session.name, session.term, session.year, status],
      );
      return { id: String(inserted[0].id), name: session.name, status, created: true };
    } catch (err) {
      // Race: another extraction created this session between the
      // select and the insert — use it.
      const again = await selectSession(db, session);
      if (again) {
        return { id: again.id, name: session.name, status: again.status, created: false };
      }
      const message = err instanceof Error ? err.message : "";
      if (attempt === 0 && /uq_academic_sessions_one_active/.test(message)) {
        // Race: another extraction activated a different session
        // while none was active — this one becomes upcoming.
        status = "upcoming";
        continue;
      }
      throw err;
    }
  }
  throw new Error(
    `Could not create the academic session "${session.name}" — please try the upload again.`,
  );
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
