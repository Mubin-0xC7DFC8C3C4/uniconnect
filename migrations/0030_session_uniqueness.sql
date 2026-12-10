-- 0030: at most one academic session may be active (P-1, owner 2026-12-09).
--
-- Partial unique index: historical inactive sessions are preserved;
-- activating a second session is refused by the database. This is the
-- backstop for CB-1 (the Admin Control Center generic CRUD could
-- otherwise activate a second session, and the enrolment / approval
-- reads assume exactly one active session).
--
-- Data safety: this migration never deactivates or deletes a session.
-- If it fails on an existing database, two sessions are already
-- active: deactivate all but one manually first, then re-run. The
-- failure is loud by design.
--
-- Switching the active session is two separate saves (deactivate the
-- current one, then activate the next); between them no session is
-- active, and enrolment / approval reads report "no active session"
-- until the new one is activated. There is no transactional switch
-- operation (owner decision, P-1).
create unique index if not exists uq_academic_sessions_one_active
  on academic_sessions ((1))
  where status = 'active';
