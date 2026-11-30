import { defaultRetry, requestJson } from './http.ts';
import type { FetchLike, RetryOptions } from './http.ts';;
import type { ClassroomSubmissionLike } from '../domain/classroomMapping.ts';

export interface ClassroomCourse { id: string; name: string; section?: string; courseState?: string }
export interface ClassroomCourseWork { id: string; title: string; maxPoints?: number; dueAt: string | null; workType: string }
export interface ClassroomStudent { userId: string; email: string | null; name: string }
export interface ClassroomAttachment { kind: 'DRIVE_FILE' | 'LINK'; title: string; url: string; driveFileId?: string }
export interface ClassroomSubmission extends ClassroomSubmissionLike { id: string; courseWorkId: string; userId: string; attachments: ClassroomAttachment[] }

export interface ClassroomClient {
  readonly source: 'GOOGLE' | 'DEMO';
  listCourses(accessToken: string): Promise<ClassroomCourse[]>;
  listCourseWork(accessToken: string, courseId: string): Promise<ClassroomCourseWork[]>;
  listStudents(accessToken: string, courseId: string): Promise<ClassroomStudent[]>;
  listSubmissions(accessToken: string, courseId: string): Promise<ClassroomSubmission[]>;
  /** true = this account can read the file's metadata; false = no access / missing. Only used when driveVerify is enabled. */
  verifyDriveFile?(accessToken: string, fileId: string): Promise<boolean>;
}

const BASE = 'https://classroom.googleapis.com/v1';

export class HttpClassroomClient implements ClassroomClient {
  readonly source = 'GOOGLE' as const;
  private readonly fetchFn: FetchLike;
  private readonly retry: RetryOptions;
  constructor(fetchFn: FetchLike, retry: RetryOptions = defaultRetry) { this.fetchFn = fetchFn; this.retry = retry; }

  private async paged<T>(accessToken: string, path: string, params: Record<string, string>, key: string): Promise<T[]> {
    const out: T[] = [];
    let pageToken: string | undefined;
    do {
      const u = new URL(`${BASE}${path}`);
      for (const [k, v] of Object.entries({ pageSize: '100', ...params })) u.searchParams.set(k, v);
      if (pageToken) u.searchParams.set('pageToken', pageToken);
      const j = await requestJson(this.fetchFn, u.toString(), { headers: { authorization: `Bearer ${accessToken}` } }, this.retry);
      out.push(...((j[key] as T[]) ?? []));
      pageToken = j.nextPageToken;
    } while (pageToken);
    return out;
  }

  async listCourses(t: string) {
    // teacherId=me => only classes where the connected account is a teacher
    const rows = await this.paged<any>(t, '/courses', { teacherId: 'me', courseStates: 'ACTIVE' }, 'courses');
    return rows.map((c) => ({ id: String(c.id), name: String(c.name ?? ''), section: c.section, courseState: c.courseState }));
  }

  async listCourseWork(t: string, courseId: string) {
    const rows = await this.paged<any>(t, `/courses/${encodeURIComponent(courseId)}/courseWork`, { courseWorkStates: 'PUBLISHED' }, 'courseWork');
    return rows.map((w) => ({
      id: String(w.id), title: String(w.title ?? '(untitled)'), maxPoints: typeof w.maxPoints === 'number' ? w.maxPoints : undefined,
      dueAt: w.dueDate ? new Date(Date.UTC(w.dueDate.year, (w.dueDate.month ?? 1) - 1, w.dueDate.day ?? 1, w.dueTime?.hours ?? 23, w.dueTime?.minutes ?? 59)).toISOString() : null,
      workType: String(w.workType ?? 'COURSE_WORK_TYPE_UNSPECIFIED'),
    }));
  }

  async listStudents(t: string, courseId: string) {
    const rows = await this.paged<any>(t, `/courses/${encodeURIComponent(courseId)}/students`, {}, 'students');
    return rows.map((s) => ({ userId: String(s.userId), email: s.profile?.emailAddress ? String(s.profile.emailAddress).toLowerCase() : null, name: String(s.profile?.name?.fullName ?? '') }));
  }

  async listSubmissions(t: string, courseId: string) {
    // "-" = all coursework in the course, one paged stream instead of one request per assignment
    const rows = await this.paged<any>(t, `/courses/${encodeURIComponent(courseId)}/courseWork/-/studentSubmissions`, {}, 'studentSubmissions');
    return rows.map((s): ClassroomSubmission => ({
      id: String(s.id), courseWorkId: String(s.courseWorkId), userId: String(s.userId), state: s.state, updateTime: s.updateTime, submissionHistory: s.submissionHistory,
      attachments: ((s.assignmentSubmission?.attachments as any[]) ?? []).flatMap((a): ClassroomAttachment[] => {
        if (a.driveFile?.alternateLink) return [{ kind: 'DRIVE_FILE', title: String(a.driveFile.title ?? 'Drive file'), url: String(a.driveFile.alternateLink), driveFileId: a.driveFile.id }];
        if (a.link?.url) return [{ kind: 'LINK', title: String(a.link.title ?? a.link.url), url: String(a.link.url) }];
        return [];
      }),
    }));
  }

  async verifyDriveFile(t: string, fileId: string) {
    try {
      await requestJson(this.fetchFn, `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id&supportsAllDrives=true`, { headers: { authorization: `Bearer ${t}` } }, this.retry);
      return true;
    } catch (e: any) {
      if (e?.httpStatus === 403 || e?.httpStatus === 404) return false;
      throw e;
    }
  }
}
