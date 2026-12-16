/**
 * Course-workspace auto-provisioning + attendance Late tests
 * (owner brief 2026-12-13).
 *
 * Proven here against a throwaway PGlite with the REAL faculty API:
 * - a published routine + approved faculty auto-creates the
 *   attendance workspace (fac_section_courses + schedules + offering
 *   pointer + faculty_assignments) with NO manual assignment —
 *   including variant initials ("Tajbin Jahan" stored TJ, routine
 *   prints TJN);
 * - provisioning is idempotent;
 * - `GET /faculty/courses` (the attendance page's Batch → Section
 *   → Course source) lazily provisions and returns workspace ids;
 * - approval provisions immediately;
 * - an initial two approved faculty could claim provisions
 *   nothing (sole-holder guard across candidates);
 * - a workspace transfers to the routine's teacher only with no
 *   academic history; with attendance recorded it is never stolen;
 * - attendance accepts Present/Late/Absent, Late counts as
 *   attended in history, and saving attendance never touches
 *   Better Auth session rows (owner report 2026-12-16).
 *
 * All data is synthetic (*.e2e-test.example). No production data.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createTestPglite } from "../../test-pglite.ts";
import type { PGlite } from "@electric-sql/pglite";
import { createFacultyApi } from "../api/router.ts";
import type { ApiResponse } from "../api/router.ts";
import type { AuthAdapter, EmailAdapter, Principal, RawRequest } from "../adapters/interfaces.ts";
import { AesGcmTokenCipher, InMemoryRateLimiter, systemClock } from "../adapters/defaults.ts";
import {
  DisabledGoogleOAuthClient,
  UniConnectAuditSink,
  UniConnectDirectoryAdapter,
  UniConnectIdentityAdapter,
  createTestPgDb,
} from "../adapters.ts";
import type { Deps, ModuleConfig } from "./context.ts";
import {
  syncFacultyWorkspaces,
  workspaceSyncPortFromModuleDb,
} from "./workspace-sync.ts";

const APP_BASE_URL = "https://uniconnect.tahmidanwarmubin.workers.dev";
const TEST_KEY = randomBytes(32).toString("base64");

class TestEmail implements EmailAdapter {
  sent: { to: string; subject: string }[] = [];
  async send(msg: { to: string; subject: string; html: string; text: string }): Promise<void> {
    this.sent.push({ to: msg.to, subject: msg.subject });
  }
}

class TestAuth implements AuthAdapter {
  private principals = new Map<string, Principal>();
  set(userId: string, role: string, email?: string) {
    this.principals.set(userId, { userId, role, email });
  }
  async authenticate(req: RawRequest): Promise<Principal | null> {
    return this.principals.get(req.headers["x-test-user"] ?? "") ?? null;
  }
}

interface Harness {
  pg: PGlite;
  deps: Deps;
  call: (method: string, path: string, userId: string | null, body?: unknown) => Promise<ApiResponse>;
  makeFaculty: (name: string) => Promise<{ profileId: string; userId: string }>;
  approve: (profileId: string, shortForm?: string) => Promise<ApiResponse>;
}

async function makeHarness(): Promise<Harness> {
  const { pg, sql } = await createTestPglite();
  const sqlProvider = () => Promise.resolve(sql);
  await pg.exec(
    `insert into departments(id,name,code) values('d1','Computer Science and Engineering','CSE');
     insert into programs(id,department_id,name,code) values('p1','d1','BSc CSE','BSC-CSE');
     insert into batches(id,program_id,batch_no,name) values('b60','p1',60,'60th'),('b62','p1',62,'62nd');
     insert into sections(id,batch_id,name) values('s60a','b60','A'),('s60b','b60','B'),('s62a','b62','A');
     insert into academic_sessions(id,name,term,year,status) values('as1','Autumn 2026','Autumn',2026,'active');
     insert into courses(id,code,title,short_form) values('c1','CSE-421','Artificial Intelligence','AI'),('c2','DBMS','DBMS','DBMS');
     insert into course_offerings(id,course_id,academic_session_id,batch_id,section_id)
       values('o-ai-a','c1','as1','b60','s60a'),
              ('o-ai-b','c1','as1','b60','s60b'),
              ('o-dbms-a','c2','as1','b62','s62a');
     insert into "user"(id,name,email,"emailVerified") values('admin-1','Test Admin','admin@e2e-test.example',true);
     insert into admin_roles(user_id,role) values('admin-1','platform_admin')`,
  );
  const auth = new TestAuth();
  auth.set("admin-1", "ADMIN", "admin@e2e-test.example");
  const config: ModuleConfig = {
    allowedEmailDomains: ["e2e-test.example"],
    adminRoles: ["ADMIN"],
    reopenRoles: ["FACULTY", "ADMIN"],
    categoryRules: { projectKeywords: ["project"], othersKeywords: ["quiz", "presentation", "lab", "viva", "participation"] },
    appBaseUrl: APP_BASE_URL,
    demoMode: false,
    driveVerify: false,
  };
  const deps: Deps = {
    db: createTestPgDb(pg),
    identity: new UniConnectIdentityAdapter(sqlProvider),
    directory: new UniConnectDirectoryAdapter(sqlProvider),
    email: new TestEmail(),
    cipher: new AesGcmTokenCipher(TEST_KEY),
    rateLimiter: new InMemoryRateLimiter(),
    clock: systemClock,
    audit: new UniConnectAuditSink(sqlProvider),
    google: new DisabledGoogleOAuthClient(),
    classroom: {
      source: "GOOGLE",
      async listCourses() { return []; },
      async listCourseWork() { return []; },
      async listStudents() { return []; },
      async listSubmissions() { return []; },
    } as never,
    config,
    activationSecret: "faculty-activation-test-secret-do-not-use",
  };
  const api = createFacultyApi(deps, auth);
  const call = async (method: string, path: string, userId: string | null, body?: unknown) => {
    const [p, qs] = path.split("?");
    const query = Object.fromEntries(new URLSearchParams(qs ?? ""));
    return api.handle({
      method,
      path: p,
      query,
      headers: { "content-type": "application/json", "x-test-user": userId ?? undefined },
      body,
      ip: "203.0.113.1",
    });
  };
  let counter = 0;
  const makeFaculty = async (name: string) => {
    counter += 1;
    const emailAddr = `${name.toLowerCase().replace(/\W+/g, ".")}.${counter}@e2e-test.example`;
    const reg = await call("POST", "/faculty/register", null, {
      fullName: name,
      email: emailAddr,
      password: "correct horse battery",
      designation: "Lecturer",
      department: "CSE",
    });
    assert.equal(reg.status, 201, `register failed: ${JSON.stringify(reg.json)}`);
    const profileId = (reg.json as { profileId: string }).profileId;
    const row = await pg.query<{ id: string }>(`select id from "user" where email = $1`, [emailAddr]);
    const userId = row.rows[0].id as string;
    auth.set(userId, "FACULTY", emailAddr);
    return { profileId, userId };
  };
  const approve = async (profileId: string, shortForm?: string) => {
    const r = await call("POST", `/admin/faculty/${profileId}/approve`, "admin-1", shortForm ? { shortForm } : {});
    assert.equal(r.status, 200, `approve failed: ${JSON.stringify(r.json)}`);
    return r;
  };
  return { pg, deps, call, makeFaculty, approve };
}

/** Publish a routine whose entries carry the given teacher initial. */
async function seedPublishedRoutine(
  h: Harness,
  entries: { id: string; offering: string; batch: string; section: string; initial: string; day?: number }[],
): Promise<void> {
  await h.pg.exec(
    `insert into routine_uploads(id, uploaded_by, original_filename, storage_key, academic_session_id, status)
       values ('u-cur','admin-1','cur.pdf','k-cur','as1','published');
     insert into routine_versions(id, academic_session_id, routine_upload_id, version_no, published_by, is_current)
       values ('v1','as1','u-cur',1,'admin-1',true)`,
  );
  for (const e of entries) {
    await h.pg.query(
      `insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, faculty_profile_id, course_short_form_raw, faculty_short_form_raw, match_status, routine_version_id)
       values ($1,'u-cur',$2,$3,'09:00','10:30','503',$4,$5,NULL,'AI',$6,'matched','v1')`,
      [e.id, e.offering, e.day ?? 1, e.batch, e.section, e.initial],
    );
  }
}

async function workspaceRows(h: Harness) {
  const rows = await h.pg.query(
    `select id, faculty_profile_id, course_code, batch_label, section_label, course_offering_id, active
       from fac_section_courses order by course_code, batch_label, section_label`,
  );
  return rows.rows as Record<string, unknown>[];
}

describe("course-workspace auto-provisioning", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });

  it("published routine + approved faculty (variant initial TJN) provisions workspace, schedules, pointer, assignment — idempotently", async () => {
    const tajbin = await h.makeFaculty("Tajbin Jahan");
    await seedPublishedRoutine(h, [
      { id: "e1", offering: "o-ai-a", batch: "b60", section: "s60a", initial: "TJN", day: 1 },
      { id: "e2", offering: "o-ai-a", batch: "b60", section: "s60a", initial: "TJN", day: 3 },
      { id: "e3", offering: "o-ai-b", batch: "b60", section: "s60b", initial: "TJ", day: 2 },
    ]);
    // Approval itself provisions (stored short form derives to TJ;
    // the routine prints TJN for one section and TJ for the other).
    await h.approve(tajbin.profileId);

    const workspaces = await workspaceRows(h);
    assert.equal(workspaces.length, 2, JSON.stringify(workspaces));
    assert.ok(workspaces.every((w) => w.faculty_profile_id === tajbin.profileId));
    assert.ok(workspaces.every((w) => w.active === true));

    const schedules = await h.pg.query<{ n: number }>(`select count(*)::int as n from fac_section_schedules`);
    assert.equal(schedules.rows[0].n, 3);
    const offerings = await h.pg.query<{ n: number }>(
      `select count(*)::int as n from course_offerings where faculty_profile_id is not null`,
    );
    assert.equal(offerings.rows[0].n, 2);
    const assignments = await h.pg.query<{ n: number }>(`select count(*)::int as n from faculty_assignments where active = true`);
    assert.equal(assignments.rows[0].n, 2);

    // Idempotent: a second sync creates nothing.
    const again = await syncFacultyWorkspaces(
      workspaceSyncPortFromModuleDb(h.deps.db),
      { actorUserId: "admin-1" },
    );
    assert.equal(again.created, 0);
    assert.equal(again.transferred, 0);
    assert.equal((await workspaceRows(h)).length, 2);
  });

  it("GET /faculty/courses lazily provisions for an already-approved faculty member (attendance dropdown source)", async () => {
    const golam = await h.makeFaculty("Golam Mostofa Nayem");
    await h.approve(golam.profileId);
    // Routine published AFTER approval, no sync trigger in between:
    // the courses load itself must provision.
    await seedPublishedRoutine(h, [
      { id: "e1", offering: "o-dbms-a", batch: "b62", section: "s62a", initial: "GMN" },
    ]);
    assert.equal((await workspaceRows(h)).length, 0);

    const r = await h.call("GET", "/faculty/courses", golam.userId);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const courses = r.json as { id: string | null; courseCode: string; batch: string; section: string }[];
    const dbms = courses.find((c) => c.courseCode === "DBMS");
    assert.ok(dbms, JSON.stringify(courses));
    assert.ok(dbms.id, "attendance course must carry a workspace id");
    assert.equal(dbms.batch, "62");
    assert.equal(dbms.section, "A");
    assert.equal((await workspaceRows(h)).length, 1);
  });

  it("an initial two approved faculty could claim provisions nothing", async () => {
    const a = await h.makeFaculty("Tajbin Jahan");
    const b = await h.makeFaculty("Tanvir Jaman");
    await h.approve(a.profileId);
    await h.approve(b.profileId);
    await seedPublishedRoutine(h, [
      { id: "e1", offering: "o-ai-a", batch: "b60", section: "s60a", initial: "TJN" },
    ]);
    const summary = await syncFacultyWorkspaces(
      workspaceSyncPortFromModuleDb(h.deps.db),
      { actorUserId: "admin-1" },
    );
    assert.equal(summary.created, 0);
    assert.equal(summary.unresolvedInitials, 1);
    assert.equal((await workspaceRows(h)).length, 0);
  });

  it("workspace transfers to the routine's teacher only with no academic history", async () => {
    const first = await h.makeFaculty("First Teacher");
    const second = await h.makeFaculty("Second Teacher");
    await seedPublishedRoutine(h, [
      { id: "e1", offering: "o-ai-a", batch: "b60", section: "s60a", initial: "ST" },
    ]);
    await h.approve(first.profileId);
    // Simulate a pre-existing workspace owned by the first teacher
    // (created before the second teacher was approved).
    await h.pg.query(
      `insert into fac_section_courses(id,faculty_profile_id,course_code,course_title,batch_ref,batch_label,section_ref,section_label,course_offering_id,max_assignment_marks,max_project_marks,max_others_marks,max_attendance_marks,active,created_by,created_at,updated_at)
       values('ws1',$1,'CSE-421','Artificial Intelligence','b60','60','s60a','A','o-ai-a',10,15,5,10,true,'admin-1',now(),now())`,
      [first.profileId],
    );
    // Approving the routine's teacher provisions by transfer (no
    // history yet); a further sync is then a no-op.
    await h.approve(second.profileId);
    const afterApprove = await workspaceRows(h);
    assert.equal(
      afterApprove[0].faculty_profile_id,
      second.profileId,
      `approval should transfer: ${JSON.stringify(afterApprove)}`,
    );
    let summary = await syncFacultyWorkspaces(
      workspaceSyncPortFromModuleDb(h.deps.db),
      { actorUserId: "admin-1" },
    );
    assert.equal(summary.transferred, 0);
    let rows = await workspaceRows(h);
    assert.equal(rows[0].faculty_profile_id, second.profileId);

    // Give it attendance history and point the routine back at the
    // first teacher: now it must NOT be stolen.
    await h.pg.exec(
      `insert into fac_attendance_sessions(id,section_course_id,session_date,status,created_by,created_at,updated_at)
       values('sess1','ws1','2026-12-13','HELD','admin-1',now(),now());
       update routine_entries set faculty_short_form_raw = 'FT' where id = 'e1'`,
    );
    summary = await syncFacultyWorkspaces(
      workspaceSyncPortFromModuleDb(h.deps.db),
      { actorUserId: "admin-1" },
    );
    assert.equal(summary.transferred, 0);
    assert.equal(summary.skipped, 1);
    rows = await workspaceRows(h);
    assert.equal(rows[0].faculty_profile_id, second.profileId);
  });

  it("attendance accepts Late and counts it as attended in history", async () => {
    const golam = await h.makeFaculty("Golam Mostofa Nayem");
    await h.approve(golam.profileId);
    await seedPublishedRoutine(h, [
      { id: "e1", offering: "o-dbms-a", batch: "b62", section: "s62a", initial: "GMN" },
    ]);
    // Two enrolled students in 62/A.
    await h.pg.exec(
      `insert into "user"(id,name,email,"emailVerified") values
         ('stu1','Student One','stu1@e2e-test.example',true),
         ('stu2','Student Two','stu2@e2e-test.example',true);
       insert into student_profiles(user_id,full_name,phone,student_id,personal_email,status)
         values('stu1','Student One','01700000001','232-115-001','stu1@e2e-test.example','active'),
               ('stu2','Student Two','01700000002','232-115-002','stu2@e2e-test.example','active');
       insert into enrollments(id,student_user_id,course_offering_id,batch_id,section_id,status)
         values('en1','stu1','o-dbms-a','b62','s62a','enrolled'),
               ('en2','stu2','o-dbms-a','b62','s62a','enrolled')`,
    );
    const courses = await h.call("GET", "/faculty/courses", golam.userId);
    const workspaceId = (courses.json as { id: string }[])[0].id;
    assert.ok(workspaceId);

    // Auth sessions for the faculty member and a student must be
    // byte-for-byte untouched by an attendance save: the save writes
    // attendance rows only, never session/cookie/auth state.
    await h.pg.query(
      `insert into "session"(id,"expiresAt",token,"createdAt","updatedAt","userId")
       values('auth-session-faculty',now() + interval '7 days','faculty-token',now(),now(),$1),
              ('auth-session-student',now() + interval '7 days','student-token',now(),now(),'stu1')`,
      [golam.userId],
    );
    const authSessionsBefore = (
      await h.pg.query(
        `select id, token, "userId", "expiresAt", "updatedAt" from "session" order by id`,
      )
    ).rows;

    const save = await h.call(
      "PUT",
      `/faculty/sections/${workspaceId}/attendance`,
      golam.userId,
      {
        date: "2026-12-13",
        records: [
          { studentRef: "stu1", status: "LATE" },
          { studentRef: "stu2", status: "ABSENT" },
        ],
      },
    );
    assert.equal(save.status, 200, JSON.stringify(save.json));
    assert.deepEqual(
      {
        present: (save.json as any).present,
        late: (save.json as any).late,
        absent: (save.json as any).absent,
      },
      { present: 0, late: 1, absent: 1 },
    );

    const authSessionsAfter = (
      await h.pg.query(
        `select id, token, "userId", "expiresAt", "updatedAt" from "session" order by id`,
      )
    ).rows;
    assert.deepEqual(authSessionsAfter, authSessionsBefore);

    const history = await h.call(
      "GET",
      `/faculty/sections/${workspaceId}/attendance/history`,
      golam.userId,
    );
    assert.equal(history.status, 200, JSON.stringify(history.json));
    const session = (history.json as any).sessions[0];
    assert.equal(session.total, 2);
    assert.equal(session.attended, 1);
    assert.equal(session.late, 1);
    assert.equal(session.percentage, "50.00");
  });
});
