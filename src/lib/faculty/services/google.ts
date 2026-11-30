import { randomBytes } from 'node:crypto';
import type { Principal } from '../adapters/interfaces.ts';
import { AppError, conflict, notFound, validation } from '../domain/errors.ts';
import { formatHundredths as fmt, parseHundredths } from '../domain/decimal.ts';
import type { Hundredths } from '../domain/decimal.ts';;
import { classifyCoursework, mapSubmissionStatus, submissionDate } from '../domain/classroomMapping.ts';
import { ensureObject, newId, sha256 } from '../util.ts';
import type { Deps } from './context.ts';
import { requireApprovedFaculty, requireOwnedSectionCourse } from './guards.ts';
import { recomputeSheet } from './marksSheet.ts';
import { GoogleApiError, GoogleAuthError } from '../google/http.ts';
import { requiredScopes } from '../google/oauth.ts';

const STATE_TTL_MS = 10 * 60 * 1000;
const STALE_SYNC_MS = 10 * 60 * 1000;

export async function startConnect(deps: Deps, p: Principal | null) {
  const { principal } = await requireApprovedFaculty(deps, p);
  if (!deps.rateLimiter.take(`oauth-start:${principal.userId}`, 10, 60_000)) throw new AppError('RATE_LIMITED', 'Too many connection attempts. Please wait a minute.');
  const state = randomBytes(32).toString('base64url');
  const now = deps.clock.now();
  await deps.db.transaction(async (tx) => {
    await tx.run('DELETE FROM fac_oauth_states WHERE expires_at < ?', [now.toISOString()]);
    await tx.run('INSERT INTO fac_oauth_states(state_hash,user_id,expires_at,created_at) VALUES (?,?,?,?)', [sha256(state), principal.userId, new Date(now.getTime() + STATE_TTL_MS).toISOString(), now.toISOString()]);
  });
  return { authUrl: deps.google.buildAuthUrl(state) };
}

/**
 * OAuth redirect handler. The browser arrives with the user's normal session; the state must be one we issued,
 * to THIS user, unexpired and unused (single-use, consumed atomically).
 */
export async function handleCallback(deps: Deps, p: Principal | null, q: Record<string, string>) {
  const { principal } = await requireApprovedFaculty(deps, p);
  if (q.error) return { ok: false as const, reason: q.error === 'access_denied' ? 'You declined the Google permission request.' : 'Google returned an error.' };
  if (!q.code || !q.state) throw validation('Missing code or state');
  const now = deps.clock.now().toISOString();
  const consumed = await deps.db.run('UPDATE fac_oauth_states SET used_at = ? WHERE state_hash = ? AND user_id = ? AND used_at IS NULL AND expires_at >= ?', [now, sha256(q.state), principal.userId, now]);
  if (consumed.changes !== 1) throw validation('Invalid or expired authorization state. Please start the connection again.');

  const tok = await deps.google.exchangeCode(q.code);
  const granted = tok.scope.split(' ');
  const missing = requiredScopes(deps.config.driveVerify).filter((s) => !['openid', 'email'].includes(s) && !granted.includes(s));
  if (missing.length) return { ok: false as const, reason: 'Some requested permissions were not granted. Please reconnect and tick every box.' };
  const email = await deps.google.fetchEmail(tok.accessToken);
  const existing: any = await deps.db.get('SELECT * FROM fac_google_connections WHERE user_id = ?', [principal.userId]);
  const refresh = tok.refreshToken ?? (existing ? deps.cipher.decrypt(existing.encrypted_refresh_token) : undefined);
  if (!refresh) throw new GoogleApiError(502, 'Google did not issue a refresh token. Remove UniConnect from your Google account permissions and reconnect.');
  const expires = new Date(deps.clock.now().getTime() + tok.expiresInSec * 1000).toISOString();
  const values = [email, deps.cipher.encrypt(refresh), deps.cipher.encrypt(tok.accessToken), expires, tok.scope, now];
  if (existing) await deps.db.run(`UPDATE fac_google_connections SET google_email=?, encrypted_refresh_token=?, encrypted_access_token=?, access_token_expires_at=?, granted_scopes=?, status='CONNECTED', last_error=NULL, updated_at=? WHERE id=?`, [...values, existing.id]);
  else await deps.db.run(`INSERT INTO fac_google_connections(id,user_id,google_email,encrypted_refresh_token,encrypted_access_token,access_token_expires_at,granted_scopes,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,'CONNECTED',?,?)`, [newId(), principal.userId, ...values.slice(0, 5), now, now]);
  await deps.audit.write({ actorUserId: principal.userId, actorRole: principal.role, action: 'GOOGLE_CONNECTED', entityType: 'google_connection', metadata: { googleEmail: email } });
  return { ok: true as const };
}

/** Development-only: creates a clearly labelled DEMO connection (no Google involved). Refused unless demoMode. */
export async function demoConnect(deps: Deps, p: Principal | null) {
  if (!deps.config.demoMode || deps.classroom.source !== 'DEMO') throw new AppError('DEMO_MODE_DISABLED', 'Demo mode is not enabled');
  const { principal } = await requireApprovedFaculty(deps, p);
  const now = deps.clock.now().toISOString();
  await deps.db.run(`INSERT INTO fac_google_connections(id,user_id,google_email,encrypted_refresh_token,granted_scopes,status,created_at,updated_at) VALUES (?,?,?,?,?,'CONNECTED',?,?)
    ON CONFLICT(user_id) DO UPDATE SET status='CONNECTED', updated_at=excluded.updated_at`, [newId(), principal.userId, 'demo@example.invalid', deps.cipher.encrypt('demo'), 'DEMO', now, now]);
  return { ok: true };
}

export async function connectionStatus(deps: Deps, p: Principal | null) {
  const { principal } = await requireApprovedFaculty(deps, p);
  const c: any = await deps.db.get('SELECT google_email,status,last_synced_at,last_error,granted_scopes FROM fac_google_connections WHERE user_id = ?', [principal.userId]);
  return { demoMode: deps.classroom.source === 'DEMO', connected: c?.status === 'CONNECTED', status: c?.status ?? 'NOT_CONNECTED', googleEmail: c?.google_email ?? null, lastSyncedAt: c?.last_synced_at ?? null, lastError: c?.last_error ?? null, isDemoConnection: c?.granted_scopes === 'DEMO' };
}

export async function disconnect(deps: Deps, p: Principal | null) {
  const { principal } = await requireApprovedFaculty(deps, p);
  const c: any = await deps.db.get('SELECT * FROM fac_google_connections WHERE user_id = ?', [principal.userId]);
  if (!c) return { disconnected: false };
  if (c.granted_scopes !== 'DEMO') await deps.google.revoke(deps.cipher.decrypt(c.encrypted_refresh_token));
  await deps.db.run('DELETE FROM fac_google_connections WHERE id = ?', [c.id]); // cascades classroom mappings; synced submissions are kept
  await deps.audit.write({ actorUserId: principal.userId, actorRole: principal.role, action: 'GOOGLE_DISCONNECTED', entityType: 'google_connection', entityId: c.id });
  return { disconnected: true };
}

/** Returns a valid access token, refreshing (and persisting) when within 60 s of expiry. invalid_grant => REVOKED. */
async function accessToken(deps: Deps, conn: any): Promise<string> {
  if (deps.classroom.source === 'DEMO') return 'demo';
  const exp = conn.access_token_expires_at ? new Date(conn.access_token_expires_at).getTime() : 0;
  if (conn.encrypted_access_token && exp - 60_000 > deps.clock.now().getTime()) return deps.cipher.decrypt(conn.encrypted_access_token);
  try {
    const t = await deps.google.refresh(deps.cipher.decrypt(conn.encrypted_refresh_token));
    const now = deps.clock.now();
    await deps.db.run('UPDATE fac_google_connections SET encrypted_access_token=?, access_token_expires_at=?, updated_at=? WHERE id=?',
      [deps.cipher.encrypt(t.accessToken), new Date(now.getTime() + t.expiresInSec * 1000).toISOString(), now.toISOString(), conn.id]);
    return t.accessToken;
  } catch (e) {
    if (e instanceof GoogleApiError && (e.reason === 'invalid_grant' || e.httpStatus === 400 || e.httpStatus === 401)) {
      await deps.db.run(`UPDATE fac_google_connections SET status='REVOKED', last_error=?, updated_at=? WHERE id=?`, ['Google access was revoked or expired. Please reconnect.', deps.clock.now().toISOString(), conn.id]);
      throw new AppError('GOOGLE_NOT_CONNECTED', 'Your Google connection is no longer valid. Please reconnect Google Classroom.');
    }
    throw e;
  }
}
async function myConnection(deps: Deps, userId: string) {
  const c: any = await deps.db.get('SELECT * FROM fac_google_connections WHERE user_id = ?', [userId]);
  if (!c || c.status !== 'CONNECTED') throw new AppError('GOOGLE_NOT_CONNECTED', 'Connect Google Classroom first');
  return c;
}

export async function listClassroomCourses(deps: Deps, p: Principal | null) {
  const { principal } = await requireApprovedFaculty(deps, p);
  const conn = await myConnection(deps, principal.userId);
  return { source: deps.classroom.source, courses: await deps.classroom.listCourses(await accessToken(deps, conn)) };
}

export async function mapClassroomCourse(deps: Deps, p: Principal | null, courseId: string, body: unknown) {
  const { principal } = await requireOwnedSectionCourse(deps, p, courseId);
  const classroomCourseId = typeof ensureObject(body).classroomCourseId === 'string' ? (ensureObject(body).classroomCourseId as string) : '';
  if (!classroomCourseId) throw validation('classroomCourseId is required');
  const conn = await myConnection(deps, principal.userId);
  const mine = await deps.classroom.listCourses(await accessToken(deps, conn)); // must be a class this teacher can actually see
  const target = mine.find((c) => c.id === classroomCourseId);
  if (!target) throw validation('That Classroom course is not available to your Google account');
  const now = deps.clock.now().toISOString();
  try {
    await deps.db.transaction(async (tx) => {
      await tx.run('DELETE FROM fac_classroom_mappings WHERE section_course_id = ?', [courseId]);
      await tx.run('INSERT INTO fac_classroom_mappings(id,section_course_id,google_connection_id,classroom_course_id,classroom_course_name,created_at) VALUES (?,?,?,?,?,?)', [newId(), courseId, conn.id, classroomCourseId, target.name, now]);
    });
  } catch (e: any) {
    if (/UNIQUE|unique|duplicate/i.test(String(e?.message))) throw conflict('That Classroom course is already linked to another section');
    throw e;
  }
  await deps.audit.write({ actorUserId: principal.userId, actorRole: principal.role, action: 'CLASSROOM_COURSE_MAPPED', entityType: 'section_course', entityId: courseId, metadata: { classroomCourseId } });
  return { mapped: true, classroomCourseName: target.name };
}

export async function syncSection(deps: Deps, p: Principal | null, courseId: string) {
  const { principal, course } = await requireOwnedSectionCourse(deps, p, courseId);
  if (!deps.rateLimiter.take(`sync:${principal.userId}`, 6, 5 * 60_000)) throw new AppError('RATE_LIMITED', 'Too many synchronizations. Please wait a few minutes.');
  const mapping: any = await deps.db.get('SELECT * FROM fac_classroom_mappings WHERE section_course_id = ?', [courseId]);
  if (!mapping) throw new AppError('GOOGLE_NOT_CONNECTED', 'Link this section to a Google Classroom course first');
  const conn = await myConnection(deps, principal.userId);

  const startedAt = deps.clock.now();
  const runId = newId();
  await deps.db.run(`UPDATE fac_sync_runs SET status='FAILED', error='Timed out', finished_at=? WHERE section_course_id=? AND status='RUNNING' AND started_at < ?`, [startedAt.toISOString(), courseId, new Date(startedAt.getTime() - STALE_SYNC_MS).toISOString()]);
  try {
    await deps.db.run(`INSERT INTO fac_sync_runs(id,section_course_id,started_by,status,started_at) VALUES (?,?,?,'RUNNING',?)`, [runId, courseId, principal.userId, startedAt.toISOString()]);
  } catch (e: any) {
    if (/UNIQUE|unique|duplicate/i.test(String(e?.message))) throw conflict('A synchronization is already running for this section');
    throw e;
  }

  try {
    const token = await accessToken(deps, conn);
    const cid = mapping.classroom_course_id as string;
    const [work, students, subs] = await Promise.all([deps.classroom.listCourseWork(token, cid), deps.classroom.listStudents(token, cid), deps.classroom.listSubmissions(token, cid)]);
    const roster = await deps.directory.listEnrolledStudents(course.batchRef, course.sectionRef);
    const byEmail = new Map(roster.filter((r) => r.email).map((r) => [r.email!.toLowerCase(), r]));
    const userToStudent = new Map<string, string>(); // classroom userId -> UniConnect studentRef
    let unmatched = 0;
    for (const s of students) {
      const hit = s.email ? byEmail.get(s.email) : undefined;
      if (hit) userToStudent.set(s.userId, hit.studentRef); else unmatched++;
    }
    // Optional Drive verification: never expose a link we know the teacher cannot open
    const access = new Map<string, boolean>();
    if (deps.config.driveVerify && deps.classroom.verifyDriveFile) {
      for (const sub of subs) for (const a of sub.attachments) if (a.driveFileId && !access.has(a.driveFileId)) access.set(a.driveFileId, await deps.classroom.verifyDriveFile(token, a.driveFileId));
    }
    const source = deps.classroom.source; const now = deps.clock.now().toISOString();
    const stats = await deps.db.transaction(async (tx) => {
      const idByCw = new Map<string, string>();
      for (const w of work) {
        const existing: any = await tx.get('SELECT id, category, category_overridden FROM fac_coursework_items WHERE section_course_id = ? AND classroom_coursework_id = ?', [courseId, w.id]);
        const category = existing && (existing.category_overridden === true || existing.category_overridden === 1) ? existing.category : classifyCoursework({ title: w.title, workType: w.workType }, deps.config.categoryRules);
        const max = w.maxPoints !== undefined ? fmt(Math.round(w.maxPoints * 100)) : null;
        if (existing) { idByCw.set(w.id, existing.id); await tx.run('UPDATE fac_coursework_items SET title=?, category=?, max_points=COALESCE(?, max_points), due_at=?, source=?, synced_at=? WHERE id=?', [w.title, category, max, w.dueAt, source, now, existing.id]); }
        else { const id = newId(); idByCw.set(w.id, id); await tx.run('INSERT INTO fac_coursework_items(id,section_course_id,classroom_coursework_id,title,category,max_points,due_at,source,synced_at) VALUES (?,?,?,?,?,?,?,?,?)', [id, courseId, w.id, w.title, category, max, w.dueAt, source, now]); }
      }
      let upserted = 0, submitted = 0, noAccessTotal = 0;
      for (const s of subs) {
        const itemId = idByCw.get(s.courseWorkId); const ref = userToStudent.get(s.userId);
        if (!itemId || !ref) continue;
        const status = mapSubmissionStatus(s);
        const attachments = s.attachments.filter((a) => !a.driveFileId || access.get(a.driveFileId) !== false).map((a) => ({ kind: a.kind, title: a.title, url: a.url, access: a.driveFileId && access.get(a.driveFileId) === true ? 'VERIFIED' : 'LINK_PROVIDED' }));
        const noAccess = s.attachments.length - attachments.length;
        await tx.run(`INSERT INTO fac_student_submissions(id,coursework_item_id,student_ref,classroom_submission_id,classroom_state,status,submitted_at,attachments,source,synced_at) VALUES (?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(coursework_item_id, student_ref) DO UPDATE SET classroom_submission_id=excluded.classroom_submission_id, classroom_state=excluded.classroom_state, status=excluded.status, submitted_at=excluded.submitted_at, attachments=excluded.attachments, source=excluded.source, synced_at=excluded.synced_at`,
          [newId(), itemId, ref, s.id, s.state ?? 'UNKNOWN', status, submissionDate(s), JSON.stringify(attachments), source, now]);
        upserted++; if (status === 'SUBMITTED') submitted++;
        noAccessTotal += noAccess;
      }
      await recomputeSheet(tx, course, roster, now);
      return { coursework: work.length, submissionsStored: upserted, submitted, unmatchedClassroomStudents: unmatched, attachmentsWithoutAccess: noAccessTotal };
    });
    await deps.db.run('UPDATE fac_google_connections SET last_synced_at = ? WHERE id = ?', [now, conn.id]);
    await deps.db.run(`UPDATE fac_sync_runs SET status='SUCCESS', stats=?, finished_at=? WHERE id=?`, [JSON.stringify({ ...stats, source }), now, runId]);
    await deps.audit.write({ actorUserId: principal.userId, actorRole: principal.role, action: 'CLASSROOM_SYNCED', entityType: 'section_course', entityId: courseId, metadata: { ...stats, source } });
    return { ...stats, source };
  } catch (e) {
    const msg = e instanceof AppError ? e.message : 'Unexpected synchronization error';
    await deps.db.run(`UPDATE fac_sync_runs SET status='FAILED', error=?, finished_at=? WHERE id=?`, [msg, deps.clock.now().toISOString(), runId]);
    if (e instanceof GoogleAuthError) {
      await deps.db.run(`UPDATE fac_google_connections SET status='ERROR', last_error=? WHERE id=?`, [msg, conn.id]);
    }
    throw e;
  }
}
export { notFound, parseHundredths };
export type { Hundredths };
