import type { AuthAdapter, RawRequest } from '../adapters/interfaces.ts';
import { AppError, forbidden } from '../domain/errors.ts';
import type { Deps } from '../services/context.ts';
import * as faculty from '../services/faculty.ts';
import * as deletion from '../services/deletion.ts';
import * as courses from '../services/courses.ts';
import * as routineRead from '../services/routine-read.ts';
import * as resultSummary from '../services/result-summary.ts';
import * as linking from '../services/linking.ts';
import * as attendance from '../services/attendance.ts';
import * as attendanceExport from '../services/attendance-export.ts';
import * as resultExport from '../services/result-export.ts';
import * as coursework from '../services/coursework.ts';
import * as sheet from '../services/marksSheet.ts';
import * as google from '../services/google.ts';

export interface ApiResponse { status: number; json?: unknown; csv?: { filename: string; csv: string }; xlsx?: { filename: string; buffer: Buffer }; redirect?: string }
type Ctx = { deps: Deps; principal: Awaited<ReturnType<AuthAdapter['authenticate']>>; req: RawRequest; params: Record<string, string> };
type Handler = (c: Ctx) => Promise<ApiResponse>;
interface Route { method: string; pattern: RegExp; keys: string[]; handler: Handler; public?: boolean }

const routes: Route[] = [];
function add(method: string, path: string, handler: Handler, opts: { public?: boolean } = {}) {
  const keys: string[] = [];
  const re = new RegExp('^' + path.replace(/[.]/g, '\\.').replace(/:([A-Za-z]+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, pattern: re, keys, handler, public: opts.public });
}
const ok = (json: unknown, status = 200): ApiResponse => ({ status, json });
const csv = (r: { filename: string; csv: string }): ApiResponse => ({ status: 200, csv: r });
const xlsx = (r: { filename: string; buffer: Buffer }): ApiResponse => ({ status: 200, xlsx: r });

/* ---- Faculty registration & profile ---- */
add('POST', '/faculty/register', async ({ deps, req }) => {
  if (!deps.rateLimiter.take(`register:${req.ip ?? 'unknown'}`, 5, 10 * 60_000)) throw new AppError('RATE_LIMITED', 'Too many registration attempts. Try again later.');
  return ok(await faculty.registerFaculty(deps, req.body), 201);
}, { public: true });
add('GET', '/faculty/me', async ({ deps, principal }) => {
  const { principal: pr } = await (await import("../services/guards.ts")).requireFacultyAny(deps, principal);
  return ok(await faculty.getMyProfile(deps, pr.userId));
});

/* ---- Faculty Settings: account deletion request (Phase 2g, A8) ---- */
add('POST', '/faculty/deletion-request', async ({ deps, principal, req }) => {
  // Password-guessing bound, same shape as the registration limit:
  // 5 attempts/hour per user. The service itself refuses missing /
  // invalid credentials before writing anything.
  const userId = principal?.userId ?? 'unknown';
  if (!deps.rateLimiter.take(`deletion-request:${userId}`, 5, 60 * 60_000)) throw new AppError('RATE_LIMITED', 'Too many deletion requests. Try again later.');
  return ok(await deletion.requestFacultyDeletion(deps, principal, req.body), 201);
});
add('GET', '/faculty/deletion-request', async ({ deps, principal }) => ok(await deletion.getMyDeletionRequest(deps, principal)));

/* ---- Dashboard & courses ---- */
add('GET', '/faculty/dashboard', async ({ deps, principal, req }) => ok(await courses.weeklyDashboard(deps, principal, req.query)));
add('GET', '/faculty/routine.csv', async ({ deps, principal }) => csv(await courses.routineCsv(deps, principal)));
add('GET', '/faculty/routine', async ({ deps, principal }) => ok(await routineRead.getMyFacultyRoutine(deps, principal)));
add('GET', '/faculty/results', async ({ deps, principal }) => ok(await resultSummary.getMyFacultyResults(deps, principal)));
add('GET', '/faculty/courses', async ({ deps, principal }) => ok(await courses.listMyCourses(deps, principal)));
add('GET', '/faculty/sections/:id', async ({ deps, principal, params }) => ok(await courses.getMyCourse(deps, principal, params.id)));

/* ---- Tab 1: classroom submissions & inline marks ---- */
add('GET', '/faculty/sections/:id/submissions', async ({ deps, principal, params }) => ok(await coursework.getSubmissionsGrid(deps, principal, params.id)));
add('PUT', '/faculty/sections/:id/marks', async ({ deps, principal, params, req }) => ok(await coursework.saveMarks(deps, principal, params.id, req.body)));
add('PATCH', '/faculty/sections/:id/coursework/:itemId', async ({ deps, principal, params, req }) => ok(await coursework.updateCourseworkItem(deps, principal, params.id, params.itemId, req.body)));

/* ---- Tab 2: attendance ---- */
add('GET', '/faculty/sections/:id/attendance', async ({ deps, principal, params, req }) => ok(await attendance.getDay(deps, principal, params.id, req.query.date)));
add('PUT', '/faculty/sections/:id/attendance', async ({ deps, principal, params, req }) => ok(await attendance.saveAttendance(deps, principal, params.id, req.body)));
add('POST', '/faculty/sections/:id/attendance/cancel', async ({ deps, principal, params, req }) => ok(await attendance.cancelClass(deps, principal, params.id, req.body)));
add('POST', '/faculty/sections/:id/attendance/reopen', async ({ deps, principal, params, req }) => ok(await attendance.reopenClass(deps, principal, params.id, req.body)));
add('GET', '/faculty/sections/:id/attendance/matrix', async ({ deps, principal, params }) => ok(await attendance.getMatrix(deps, principal, params.id)));
add('GET', '/faculty/sections/:id/attendance/history', async ({ deps, principal, params }) => ok(await attendance.getHistory(deps, principal, params.id)));
add('GET', '/faculty/sections/:id/attendance.xlsx', async ({ deps, principal, params }) => xlsx(await attendanceExport.getAttendanceXlsx(deps, principal, params.id)));
add('GET', '/faculty/sections/:id/results.xlsx', async ({ deps, principal, params }) => xlsx(await resultExport.getResultsXlsx(deps, principal, params.id)));

/* ---- Tab 3: marks sheet ---- */
add('GET', '/faculty/sections/:id/marks-sheet', async ({ deps, principal, params }) => ok(await sheet.getFacultySheet(deps, principal, params.id)));
add('PUT', '/faculty/sections/:id/marks-sheet', async ({ deps, principal, params, req }) => ok(await sheet.updateSheetEntries(deps, principal, params.id, req.body)));
add('GET', '/faculty/sections/:id/marks-sheet.csv', async ({ deps, principal, params }) => csv(await sheet.facultySheetCsv(deps, principal, params.id)));
add('POST', '/faculty/sections/:id/marks-sheet/submit', async ({ deps, principal, params }) => ok(await sheet.submitSheet(deps, principal, params.id)));

/* ---- Google ---- */
add('GET', '/google/status', async ({ deps, principal }) => ok(await google.connectionStatus(deps, principal)));
add('POST', '/google/connect', async ({ deps, principal }) => ok(await google.startConnect(deps, principal)));
add('GET', '/google/callback', async ({ deps, principal, req }) => {
  const r = await google.handleCallback(deps, principal, req.query);
  return { status: 302, redirect: `${deps.config.appBaseUrl}/faculty/dashboard?google=${r.ok ? 'connected' : 'failed'}${r.ok ? '' : '&reason=' + encodeURIComponent(r.reason)}` };
});
add('POST', '/google/disconnect', async ({ deps, principal }) => ok(await google.disconnect(deps, principal)));
add('POST', '/google/demo-connect', async ({ deps, principal }) => ok(await google.demoConnect(deps, principal)));
add('GET', '/google/classroom-courses', async ({ deps, principal }) => ok(await google.listClassroomCourses(deps, principal)));
add('PUT', '/faculty/sections/:id/classroom-mapping', async ({ deps, principal, params, req }) => ok(await google.mapClassroomCourse(deps, principal, params.id, req.body)));
add('POST', '/faculty/sections/:id/sync', async ({ deps, principal, params }) => ok(await google.syncSection(deps, principal, params.id)));

/* ---- Admin ---- */
add('GET', '/admin/faculty', async ({ deps, principal, req }) => ok(await faculty.listFaculty(deps, principal, req.query.status)));
add('GET', '/admin/faculty/:id', async ({ deps, principal, params }) => ok(await faculty.facultyHistory(deps, principal, params.id)));
add('POST', '/admin/faculty/:id/approve', async ({ deps, principal, params, req }) => ok(await faculty.decideFaculty(deps, principal, params.id, 'APPROVED', (req.body as any)?.reason, { shortForm: (req.body as any)?.shortForm })));
add('POST', '/admin/faculty/:id/reject', async ({ deps, principal, params, req }) => ok(await faculty.decideFaculty(deps, principal, params.id, 'REJECTED', (req.body as any)?.reason)));
add('POST', '/admin/faculty/:id/suspend', async ({ deps, principal, params, req }) => ok(await faculty.decideFaculty(deps, principal, params.id, 'SUSPENDED', (req.body as any)?.reason)));
add('POST', '/admin/faculty/:id/resend-activation', async ({ deps, principal, params }) => ok(await faculty.resendFacultyActivation(deps, principal, params.id)));
add('GET', '/admin/assignments', async ({ deps, principal }) => ok(await courses.adminListAssignments(deps, principal)));
add('POST', '/admin/assignments', async ({ deps, principal, req }) => ok(await courses.adminCreateAssignment(deps, principal, req.body), 201));
add('POST', '/admin/assignments/:id/link', async ({ deps, principal, params, req }) => ok(await linking.linkSectionCourseToOffering(deps, principal, params.id, (req.body as any)?.courseOfferingId)));
add('POST', '/admin/assignments/:id/unlink', async ({ deps, principal, params }) => ok(await linking.unlinkSectionCourseFromOffering(deps, principal, params.id)));
add('GET', '/admin/marks-sheets', async ({ deps, principal, req }) => ok(await sheet.adminListSheets(deps, principal, req.query)));
add('GET', '/admin/marks-sheets/:id', async ({ deps, principal, params }) => ok(await sheet.adminGetSheet(deps, principal, params.id)));
add('GET', '/admin/marks-sheets/:id/csv', async ({ deps, principal, params }) => csv(await sheet.adminSheetCsv(deps, principal, params.id)));
add('POST', '/admin/marks-sheets/:id/return', async ({ deps, principal, params, req }) => ok(await sheet.adminReturnForCorrection(deps, principal, params.id, (req.body as any)?.reason)));
add('POST', '/admin/marks-sheets/:id/approve', async ({ deps, principal, params }) => ok(await sheet.adminApproveSheet(deps, principal, params.id)));
add('POST', '/admin/marks-sheets/:id/reopen', async ({ deps, principal, params, req }) => ok(await sheet.adminReopenSheet(deps, principal, params.id, (req.body as any)?.reason)));

/**
 * Framework-agnostic entry point. Mount it from Express/Fastify/Next/etc: build a RawRequest, call handle(),
 * then write the ApiResponse. `path` must already have the mount prefix removed (e.g. "/faculty/dashboard").
 */
export function createFacultyApi(deps: Deps, auth: AuthAdapter) {
  const origin = new URL(deps.config.appBaseUrl).origin;
  return {
    async handle(req: RawRequest): Promise<ApiResponse> {
      try {
        const route = routes.find((r) => r.method === req.method && r.pattern.test(req.path));
        if (!route) {
          if (routes.some((r) => r.pattern.test(req.path))) return { status: 405, json: { error: { code: 'METHOD_NOT_ALLOWED', message: 'Method not allowed' } } };
          return { status: 404, json: { error: { code: 'NOT_FOUND', message: 'Route not found' } } };
        }
        // CSRF defence in depth (host should still use its own CSRF protection for cookie sessions):
        if (req.method !== 'GET') {
          const o = req.headers['origin'];
          if (o && o !== origin) throw forbidden('Cross-origin request rejected');
          const ct = req.headers['content-type'] ?? '';
          if (req.body !== undefined && !ct.toLowerCase().startsWith('application/json')) throw new AppError('VALIDATION_FAILED', 'Content-Type must be application/json');
        }
        const m = route.pattern.exec(req.path)!;
        const params = Object.fromEntries(route.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
        const principal = route.public ? null : await auth.authenticate(req);
        return await route.handler({ deps, principal, req, params });
      } catch (e) {
        if (e instanceof AppError) return { status: e.status, json: { error: { code: e.code, message: e.message, ...(e.details && e.code !== 'GOOGLE_ERROR' ? { details: e.details } : {}) } } };
        console.error('[faculty-module] unexpected error', e instanceof Error ? e.message : e); // never log request bodies/tokens
        return { status: 500, json: { error: { code: 'INTERNAL', message: 'Something went wrong' } } };
      }
    },
  };
}
