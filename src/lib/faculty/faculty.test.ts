/**
 * Faculty module scenario tests (Phase 2 Stage A).
 *
 * Ports the Faculty System module's integration scenarios
 * (registrationApproval, coursesOwnership, attendance, marksSheetAdmin,
 * googleOAuth, classroomSyncMarks) to run against the HOST PGLite DB
 * with the REAL UniConnect adapters (PgDb, Identity, Directory, Audit)
 * — only Auth (needs a live Better Auth session) and Email (needs a
 * provider) are test doubles, and Google is a mocked client (live
 * Google is UNPROVEN — no credentials).
 *
 * All data is synthetic (*.e2e-test.example). The real application
 * c25b3803 is never touched. No production data, no push, no deploy.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createTestPglite } from "../test-pglite.ts";
import type { PGlite } from "@electric-sql/pglite";
import { createFacultyApi } from "./api/router.ts";
import type { ApiResponse } from "./api/router.ts";
import { createFacultyMount } from "./mount.server.ts";
import type { AuthAdapter, EmailAdapter, Principal, RawRequest } from "./adapters/interfaces.ts";
import { AesGcmTokenCipher, InMemoryRateLimiter, systemClock } from "./adapters/defaults.ts";
import {
  DisabledGoogleOAuthClient,
  UniConnectAuditSink,
  UniConnectDirectoryAdapter,
  UniConnectIdentityAdapter,
  createTestPgDb,
} from "./adapters.ts";
import type { Deps, ModuleConfig } from "./services/context.ts";
import type { ClassroomClient } from "./google/classroomClient.ts";
import type { GoogleOAuthClient } from "./google/oauth.ts";

const APP_BASE_URL = "https://uniconnect.tahmidanwarmubin.workers.dev";

interface SentEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
}

class TestEmail implements EmailAdapter {
  sent: SentEmail[] = [];
  failNext = false;
  async send(msg: SentEmail): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("SMTP down (test double)");
    }
    this.sent.push(msg);
  }
}

class TestAuth implements AuthAdapter {
  private principals = new Map<string, Principal>();
  set(userId: string, role: string, email?: string) {
    this.principals.set(userId, { userId, role, email });
  }
  clear(userId: string) {
    this.principals.delete(userId);
  }
  async authenticate(req: RawRequest): Promise<Principal | null> {
    return this.principals.get(req.headers["x-test-user"] ?? "") ?? null;
  }
}

// NOTE: GoogleOAuthClient is a class with private members, so a fake
// cannot `implements` it — it is cast at the use site instead.
class FakeGoogleOAuth {
  buildAuthUrl(state: string): string {
    return `https://accounts.google.com/o/oauth2/v2/auth?state=${state}`;
  }
  async exchangeCode() {
    return {
      accessToken: "fake-access",
      refreshToken: "fake-refresh",
      expiresInSec: 3600,
      // Must include every scope requiredScopes(false) demands, or
      // handleCallback returns { ok: false } (redirect google=failed).
      scope: [
        "openid",
        "email",
        "https://www.googleapis.com/auth/classroom.courses.readonly",
        "https://www.googleapis.com/auth/classroom.coursework.students.readonly",
        "https://www.googleapis.com/auth/classroom.rosters.readonly",
        "https://www.googleapis.com/auth/classroom.profile.emails",
      ].join(" "),
    };
  }
  async refresh() {
    return { accessToken: "fake-access-2", expiresInSec: 3600, scope: "openid email" };
  }
  async fetchEmail() {
    return "teacher@e2e-test.example";
  }
  async revoke() {}
}

class FakeClassroom implements ClassroomClient {
  readonly source = "GOOGLE" as const;
  async listCourses() {
    return [{ id: "gc-1", name: "CSE 421 (mock)", section: "A", courseState: "ACTIVE" }];
  }
  async listCourseWork() {
    return [
      { id: "w1", title: "Homework 1", maxPoints: 6, dueAt: null, workType: "ASSIGNMENT" },
      { id: "w2", title: "Term Project", maxPoints: 15, dueAt: null, workType: "ASSIGNMENT" },
      { id: "w3", title: "Quiz 1", maxPoints: 5, dueAt: null, workType: "ASSIGNMENT" },
    ];
  }
  async listStudents() {
    return [
      { userId: "g-u1", email: "student1@e2e-test.example", name: "Student One" },
      { userId: "g-u2", email: "student2@e2e-test.example", name: "Student Two" },
      { userId: "g-x", email: "stranger@e2e-test.example", name: "Not In UniConnect" },
    ];
  }
  async listSubmissions() {
    return [
      { id: "w1-1", courseWorkId: "w1", userId: "g-u1", state: "TURNED_IN", attachments: [], submissionHistory: [] },
      { id: "w1-2", courseWorkId: "w1", userId: "g-u2", state: "RETURNED", attachments: [], submissionHistory: [] },
      { id: "w2-1", courseWorkId: "w2", userId: "g-u1", state: "TURNED_IN", attachments: [], submissionHistory: [] },
    ];
  }
}

interface Harness {
  pg: PGlite;
  deps: Deps;
  api: ReturnType<typeof createFacultyApi>;
  auth: TestAuth;
  email: TestEmail;
  batchId: string;
  sectionId: string;
  adminId: string;
  studentIds: string[];
  call: (
    method: string,
    path: string,
    userId: string | null,
    body?: unknown,
  ) => Promise<ApiResponse>;
  makeFaculty: (
    name: string,
    status?: "APPROVED" | "PENDING",
  ) => Promise<{ profileId: string; userId: string }>;
  assign: (facultyProfileId: string, over?: Record<string, unknown>) => Promise<string>;
}

const TEST_KEY = randomBytes(32).toString("base64");

async function makeHarness(opts: { google?: GoogleOAuthClient; classroom?: ClassroomClient } = {}): Promise<Harness> {
  const { pg, sql } = await createTestPglite();
  const sqlProvider = () => Promise.resolve(sql);
  await pg.exec(
    `insert into departments(id,name,code) values('d1','CSE','CSE');
     insert into programs(id,department_id,name,code) values('p1','d1','BSc CSE','BSC-CSE');
     insert into batches(id,program_id,batch_no,name) values('b60','p1',60,'60th');
     insert into sections(id,batch_id,name) values('s60a','b60','A');
     insert into academic_sessions(id,name,term,year) values('as1','Autumn 2026','Autumn',2026);
     insert into courses(id,code,title,short_form) values('c1','CSE-421','Artificial Intelligence','AI');
     insert into course_offerings(id,course_id,academic_session_id,batch_id,section_id)
       values('o1','c1','as1','b60','s60a');
     insert into "user"(id,name,email,"emailVerified") values('admin-1','Test Admin','admin@e2e-test.example',true);
     insert into admin_roles(user_id,role) values('admin-1','platform_admin');
     insert into "user"(id,name,email,"emailVerified") values('stu-1','Student One','student1@e2e-test.example',true);
     insert into "user"(id,name,email,"emailVerified") values('stu-2','Student Two','student2@e2e-test.example',true);
     insert into student_profiles(user_id,full_name,phone,personal_email,student_id)
       values('stu-1','Student One','01000000001','student1@e2e-test.example','222-115-068'),
              ('stu-2','Student Two','01000000002','student2@e2e-test.example','222-115-133');
     insert into enrollments(id,student_user_id,course_offering_id,batch_id,section_id)
       values('e1','stu-1','o1','b60','s60a'),('e2','stu-2','o1','b60','s60a')`,
  );

  const auth = new TestAuth();
  auth.set("admin-1", "ADMIN", "admin@e2e-test.example");
  auth.set("stu-1", "STUDENT", "student1@e2e-test.example");
  auth.set("stu-2", "STUDENT", "student2@e2e-test.example");
  const email = new TestEmail();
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
    email,
    cipher: new AesGcmTokenCipher(TEST_KEY),
    rateLimiter: new InMemoryRateLimiter(),
    clock: systemClock,
    audit: new UniConnectAuditSink(sqlProvider),
    google: opts.google ?? new DisabledGoogleOAuthClient(),
    classroom: opts.classroom ?? new FakeClassroom(),
    config,
    // Faculty activation links are HMAC-signed with this test secret
    // (see ./activation-tokens.ts); production loads it from the
    // environment in createFacultyDeps.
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
      headers: {
        "content-type": "application/json",
        "x-test-user": userId ?? undefined,
      },
      body,
      ip: "203.0.113.1",
    });
  };

  const makeFaculty = async (name: string, status: "APPROVED" | "PENDING" = "APPROVED") => {
    const emailAddr = `${name.toLowerCase().replace(/\W+/g, ".")}@e2e-test.example`;
    const reg = await call("POST", "/faculty/register", null, {
      fullName: name,
      email: emailAddr,
      password: "CorrectHorse9!",
      designation: "Lecturer",
      department: "CSE",
    });
    assert.equal(reg.status, 201, `register failed: ${JSON.stringify(reg.json)}`);
    const profileId = (reg.json as { profileId: string }).profileId;
    const row = await pg.query<{ id: string }>(`select id from "user" where email = $1`, [emailAddr]);
    const userId = row.rows[0].id as string;
    auth.set(userId, "FACULTY", emailAddr);
    if (status === "APPROVED") {
      const approved = await call("POST", `/admin/faculty/${profileId}/approve`, "admin-1", {});
      assert.equal(approved.status, 200, `approve failed: ${JSON.stringify(approved.json)}`);
    }
    return { profileId, userId };
  };

  const assign = async (facultyProfileId: string, over: Record<string, unknown> = {}) => {
    const r = await call("POST", "/admin/assignments", "admin-1", {
      facultyProfileId,
      courseCode: "CSE 421",
      courseTitle: "Artificial Intelligence",
      batchRef: "b60",
      batchLabel: "60 Batch",
      sectionRef: "s60a",
      sectionLabel: "A",
      maxAssignmentMarks: "10",
      maxProjectMarks: "15",
      maxOthersMarks: "5",
      maxAttendanceMarks: "10",
      schedules: [
        { dayOfWeek: 0, startTime: "09:00", endTime: "10:30", room: "R-301" },
        { dayOfWeek: 2, startTime: "11:00", endTime: "12:30", room: "R-301" },
      ],
      ...over,
    });
    assert.equal(r.status, 201, `assign failed: ${JSON.stringify(r.json)}`);
    return (r.json as { id: string }).id;
  };

  return { pg, deps, api, auth, email, batchId: "b60", sectionId: "s60a", adminId: "admin-1", studentIds: ["stu-1", "stu-2"], call, makeFaculty, assign };
}

const regBody = (over: Record<string, unknown> = {}) => ({
  fullName: "Dr Test Faculty",
  email: "test.faculty@e2e-test.example",
  password: "CorrectHorse9!",
  designation: "Lecturer",
  department: "CSE",
  ...over,
});

describe("faculty registration + approval (host PGLite, real adapters)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });

  it("creates a PENDING profile with history and never stores the password", async () => {
    const r = await h.call("POST", "/faculty/register", null, regBody());
    assert.equal(r.status, 201);
    assert.equal((r.json as { approvalStatus: string }).approvalStatus, "PENDING");
    const prof = await h.pg.query<{ approval_status: string; user_id: string }>(
      `select * from fac_faculty_profiles where designation = 'Lecturer'`,
    );
    assert.equal(prof.rows[0].approval_status, "PENDING");
    const hist = await h.pg.query(`select * from fac_approval_history where faculty_profile_id = $1`, [
      (r.json as { profileId: string }).profileId,
    ]);
    assert.equal(hist.rows.length, 1);
    const dump = JSON.stringify(prof.rows[0]);
    assert.ok(!dump.includes("CorrectHorse9!"));
  });

  it("rejects non-institutional email, malformed email, weak password, missing fields", async () => {
    assert.equal((await h.call("POST", "/faculty/register", null, regBody({ email: "someone@gmail.com" }))).status, 400);
    assert.equal((await h.call("POST", "/faculty/register", null, regBody({ email: "not-an-email" }))).status, 400);
    assert.equal((await h.call("POST", "/faculty/register", null, regBody({ password: "short" }))).status, 400);
    assert.equal((await h.call("POST", "/faculty/register", null, regBody({ department: "" }))).status, 400);
  });

  // ── Short form derived from name initials (owner directive
  // 2026-12-12, superseding Q-002): faculty give no short form;
  // "Dr Test Faculty" derives "DTF" (prefixes count as words).

  it("derives the routine short form from the name initials at sign-up", async () => {
    const r = await h.call("POST", "/faculty/register", null, regBody());
    assert.equal(r.status, 201);
    const prof = await h.pg.query<{ short_form: string | null }>(
      `select short_form from fac_faculty_profiles where id = $1`,
      [(r.json as { profileId: string }).profileId],
    );
    assert.equal(prof.rows[0].short_form, "DTF");
  });

  it("ignores any short form supplied at sign-up (no faculty-facing input)", async () => {
    const r = await h.call("POST", "/faculty/register", null, regBody({ shortForm: "sas" }));
    assert.equal(r.status, 201);
    const prof = await h.pg.query<{ short_form: string | null }>(
      `select short_form from fac_faculty_profiles where id = $1`,
      [(r.json as { profileId: string }).profileId],
    );
    assert.equal(prof.rows[0].short_form, "DTF", "derived value, not the supplied one");
    const malformed = await h.call(
      "POST",
      "/faculty/register",
      null,
      regBody({ email: "other.faculty@e2e-test.example", shortForm: "S" }),
    );
    assert.equal(malformed.status, 201, "a supplied value is ignored, never validated");
  });

  it("approval without an admin edit lands the derived short form on the host row", async () => {
    const r = await h.call("POST", "/faculty/register", null, regBody());
    assert.equal(r.status, 201);
    const profileId = (r.json as { profileId: string }).profileId;
    const approved = await h.call("POST", `/admin/faculty/${profileId}/approve`, "admin-1", {});
    assert.equal(approved.status, 200);
    const host = await h.pg.query<{ short_form: string | null }>(
      `select short_form from faculty_profiles where user_id = (select user_id from fac_faculty_profiles where id = $1)`,
      [profileId],
    );
    assert.equal(host.rows[0].short_form, "DTF");
  });

  it("admin edit at approval overrides the derived short form on host + module rows", async () => {
    const r = await h.call("POST", "/faculty/register", null, regBody());
    assert.equal(r.status, 201);
    const profileId = (r.json as { profileId: string }).profileId;
    // The admin page prefills the approval box with the derived
    // value; the admin edits it to fix a routine mismatch.
    const approved = await h.call("POST", `/admin/faculty/${profileId}/approve`, "admin-1", {
      shortForm: "SAS",
    });
    assert.equal(approved.status, 200);
    const host = await h.pg.query<{ short_form: string | null }>(
      `select short_form from faculty_profiles where user_id = (select user_id from fac_faculty_profiles where id = $1)`,
      [profileId],
    );
    assert.equal(host.rows[0].short_form, "SAS");
    const prof = await h.pg.query<{ short_form: string | null }>(
      `select short_form from fac_faculty_profiles where id = $1`,
      [profileId],
    );
    assert.equal(prof.rows[0].short_form, "SAS", "module row kept in step with the admin edit");
  });

  it("prevents duplicate accounts (case-insensitive)", async () => {
    assert.equal((await h.call("POST", "/faculty/register", null, regBody())).status, 201);
    assert.equal(
      (await h.call("POST", "/faculty/register", null, regBody({ email: "TEST.Faculty@E2E-Test.Example" }))).status,
      409,
    );
  });

  it("pending faculty can see status but cannot reach faculty resources; approval activates access + sends one HTML email", async () => {
    const f = await h.makeFaculty("Pending Person", "PENDING");
    const me = await h.call("GET", "/faculty/me", f.userId);
    assert.equal(me.status, 200);
    assert.equal((me.json as { approvalStatus: string }).approvalStatus, "PENDING");
    for (const p of ["/faculty/dashboard", "/faculty/courses", "/google/status"]) {
      const r = await h.call("GET", p, f.userId);
      assert.equal(r.status, 403, p);
    }
    const r = await h.call("POST", `/admin/faculty/${f.profileId}/approve`, "admin-1", {});
    assert.equal(r.status, 200);
    assert.equal((r.json as { emailSent: boolean }).emailSent, true);
    assert.equal(h.email.sent.length, 1);
    assert.ok(h.email.sent[0].html.includes("<html"));
    assert.equal((await h.call("GET", "/faculty/dashboard", f.userId)).status, 200);
  });

  it("approval email carries a 7-day activation link, never a sign-in link", async () => {
    const f = await h.makeFaculty("Link Person", "PENDING");
    const r = await h.call("POST", `/admin/faculty/${f.profileId}/approve`, "admin-1", {});
    assert.equal(r.status, 200);
    assert.equal(h.email.sent.length, 1);
    const html = h.email.sent[0].html;
    assert.ok(html.includes("/activate?token=v1."), "approval email must carry the activation link");
    assert.ok(!html.includes("/login"), "approval email must not point at sign-in before activation");
    assert.ok(html.includes("7 days"));
  });

  it("rejection needs a reason, blocks access, sends exactly one rejection email, and is final (A9)", async () => {
    const f = await h.makeFaculty("Rejected Person", "PENDING");
    assert.equal((await h.call("POST", `/admin/faculty/${f.profileId}/reject`, "admin-1", {})).status, 400);
    assert.equal(h.email.sent.length, 0);
    const r = await h.call(
      "POST",
      `/admin/faculty/${f.profileId}/reject`,
      "admin-1",
      { reason: "Could not verify employment" },
    );
    assert.equal(r.status, 200);
    assert.equal((r.json as { emailSent: boolean }).emailSent, true);
    assert.equal(h.email.sent.length, 1);
    assert.equal(h.email.sent[0].subject, "Your UniConnect account application update");
    assert.match(h.email.sent[0].text, /faculty account/);
    assert.match(h.email.sent[0].text, /Could not verify employment/);
    assert.equal((await h.call("GET", "/faculty/dashboard", f.userId)).status, 403);
    assert.equal((await h.call("POST", `/admin/faculty/${f.profileId}/approve`, "admin-1", {})).status, 409);
    // A second rejection is impossible (REJECTED is terminal) and sends
    // nothing more.
    assert.equal((await h.call("POST", `/admin/faculty/${f.profileId}/reject`, "admin-1", { reason: "Again" })).status, 409);
    assert.equal(h.email.sent.length, 1);
  });

  it("suspension blocks access and reinstatement restores it with no second welcome email", async () => {
    const f = await h.makeFaculty("Suspend Person");
    assert.equal(h.email.sent.length, 1);
    assert.equal(
      (await h.call("POST", `/admin/faculty/${f.profileId}/suspend`, "admin-1", { reason: "Under review" })).status,
      200,
    );
    assert.equal((await h.call("GET", "/faculty/courses", f.userId)).status, 403);
    assert.equal((await h.call("POST", `/admin/faculty/${f.profileId}/approve`, "admin-1", {})).status, 200);
    assert.equal((await h.call("GET", "/faculty/courses", f.userId)).status, 200);
    assert.equal(h.email.sent.length, 1);
  });

  it("an email outage does not undo approval and is audited in audit_logs", async () => {
    const f = await h.makeFaculty("Email Fail", "PENDING");
    h.email.failNext = true;
    const r = await h.call("POST", `/admin/faculty/${f.profileId}/approve`, "admin-1", {});
    assert.equal(r.status, 200);
    assert.equal((r.json as { emailSent: boolean }).emailSent, false);
    const rows = await h.pg.query(
      `select * from audit_logs where action = 'FACULTY_APPROVAL_EMAIL_FAILED'`,
    );
    assert.equal(rows.rows.length, 1);
  });

  it("anonymous = 401; student and faculty = 403 on admin routes; body/query cannot forge identity", async () => {
    const f = await h.makeFaculty("Normal Faculty");
    const routes: Array<[string, string]> = [
      ["GET", "/admin/faculty"],
      ["POST", "/admin/faculty/x/approve"],
      ["GET", "/admin/assignments"],
      ["POST", "/admin/assignments"],
      ["GET", "/admin/marks-sheets"],
    ];
    for (const [m, p] of routes) {
      assert.equal((await h.call(m, p, null, {})).status, 401, `anon ${p}`);
      assert.equal((await h.call(m, p, "stu-1", {})).status, 403, `student ${p}`);
      assert.equal((await h.call(m, p, f.userId, {})).status, 403, `faculty ${p}`);
    }
    const forged = await h.api.handle({
      method: "GET",
      path: "/admin/faculty",
      query: { userId: "admin-1", role: "ADMIN" },
      headers: { "x-test-user": f.userId },
      ip: "203.0.113.1",
    });
    assert.equal(forged.status, 403);
  });
});

describe("faculty API mount (route glue)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });

  const BASE = "https://uniconnect.tahmidanwarmubin.workers.dev";

  it("strips the /api/faculty prefix and forwards the request", async () => {
    const f = await h.makeFaculty("Mount Person");
    const mount = createFacultyMount({ ...h.deps, auth: h.auth });
    const res = await mount.handle(
      new Request(`${BASE}/api/faculty/faculty/me`, {
        headers: { "x-test-user": f.userId },
      }),
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as { approvalStatus: string };
    assert.equal(json.approvalStatus, "APPROVED");
  });

  it("unknown paths are 404 and the bare prefix maps to / (404)", async () => {
    const f = await h.makeFaculty("Mount Person");
    const mount = createFacultyMount({ ...h.deps, auth: h.auth });
    const headers = { "x-test-user": f.userId };
    assert.equal(
      (await mount.handle(new Request(`${BASE}/api/faculty/nope`, { headers }))).status,
      404,
    );
    assert.equal(
      (await mount.handle(new Request(`${BASE}/api/faculty`, { headers }))).status,
      404,
    );
  });

  it("an invalid JSON body is 400 VALIDATION_FAILED", async () => {
    const mount = createFacultyMount({ ...h.deps, auth: h.auth });
    const res = await mount.handle(
      new Request(`${BASE}/api/faculty/faculty/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not json",
      }),
    );
    assert.equal(res.status, 400);
    assert.match(JSON.stringify(await res.json()), /VALIDATION_FAILED/);
  });

  it("CSV downloads carry cache-control: no-store (NEW-2)", async () => {
    // Retargeted 2026-12-10: the faculty routine CSV was removed
    // (routine download deferred for both Student and Faculty,
    // v1.1.2). The mount's generic CSV branch is now pinned through
    // the surviving marks-sheet CSV — same branch, same headers.
    const f = await h.makeFaculty("Mount Person");
    const courseId = await h.assign(f.profileId);
    const mount = createFacultyMount({ ...h.deps, auth: h.auth });
    const res = await mount.handle(
      new Request(`${BASE}/api/faculty/faculty/sections/${courseId}/marks-sheet.csv`, {
        headers: { "x-test-user": f.userId },
      }),
    );
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/csv/);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.match(await res.text(), /^Student ID,Student Name,Assignment/);
  });

  it("the removed faculty routine CSV is 404 (routine download deferred, v1.1.2)", async () => {
    const f = await h.makeFaculty("Mount Person");
    const mount = createFacultyMount({ ...h.deps, auth: h.auth });
    const res = await mount.handle(
      new Request(`${BASE}/api/faculty/faculty/routine.csv`, {
        headers: { "x-test-user": f.userId },
      }),
    );
    assert.equal(res.status, 404);
  });

  it("the module router's Origin check rejects a foreign Origin on non-GET", async () => {
    const mount = createFacultyMount({ ...h.deps, auth: h.auth });
    const res = await mount.handle(
      new Request(`${BASE}/api/faculty/faculty/register`, {
        method: "POST",
        headers: { origin: "https://evil.example", "content-type": "application/json" },
        body: "{}",
      }),
    );
    assert.equal(res.status, 403);
  });
});

describe("faculty assignments + ownership", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });

  it("admin assigns to approved faculty only; maxima are required; duplicates conflict", async () => {
    const pending = await h.makeFaculty("Pending Faculty", "PENDING");
    assert.equal(
      (await h.call("POST", "/admin/assignments", "admin-1", {
        facultyProfileId: pending.profileId,
        courseCode: "CSE 421",
        courseTitle: "Artificial Intelligence",
        batchRef: "b60",
        batchLabel: "60 Batch",
        sectionRef: "s60a",
        sectionLabel: "A",
        maxAssignmentMarks: "10",
        maxProjectMarks: "15",
        maxOthersMarks: "5",
        maxAttendanceMarks: "10",
        schedules: [],
      })).status,
      409,
    );
    const f = await h.makeFaculty("Approved Faculty");
    assert.equal(
      (await h.call("POST", "/admin/assignments", "admin-1", {
        facultyProfileId: f.profileId,
        courseCode: "CSE 421",
        courseTitle: "Artificial Intelligence",
        batchRef: "b60",
        batchLabel: "60 Batch",
        sectionRef: "s60a",
        sectionLabel: "A",
        maxAssignmentMarks: "10",
        maxProjectMarks: "15",
        maxOthersMarks: "5",
        schedules: [],
      })).status,
      400,
    );
    const id = await h.assign(f.profileId);
    assert.ok(id);
    // Same course/batch/section twice -> conflict (unique constraint).
    const dup = await h.call("POST", "/admin/assignments", "admin-1", {
      facultyProfileId: f.profileId,
      courseCode: "CSE 421",
      courseTitle: "Artificial Intelligence",
      batchRef: "b60",
      batchLabel: "60 Batch",
      sectionRef: "s60a",
      sectionLabel: "A",
      maxAssignmentMarks: "10",
      maxProjectMarks: "15",
      maxOthersMarks: "5",
      maxAttendanceMarks: "10",
      schedules: [],
    });
    assert.equal(dup.status, 409);
    // Unknown batch/section -> validation error.
    const bad = await h.call("POST", "/admin/assignments", "admin-1", {
      facultyProfileId: f.profileId,
      courseCode: "CSE 999",
      courseTitle: "Nope",
      batchRef: "b-nope",
      batchLabel: "x",
      sectionRef: "s-nope",
      sectionLabel: "x",
      maxAssignmentMarks: "10",
      maxProjectMarks: "15",
      maxOthersMarks: "5",
      maxAttendanceMarks: "10",
      schedules: [],
    });
    assert.equal(bad.status, 400);
  });

  it("faculty A cannot read faculty B's course (403); own course works", async () => {
    const a = await h.makeFaculty("Faculty A");
    const b = await h.makeFaculty("Faculty B");
    const courseId = await h.assign(a.profileId);
    assert.equal((await h.call("GET", `/faculty/sections/${courseId}`, b.userId)).status, 403);
    assert.equal((await h.call("GET", `/faculty/sections/${courseId}`, a.userId)).status, 200);
    const mine = await h.call("GET", "/faculty/courses", a.userId);
    assert.equal(mine.status, 200);
    assert.equal(((mine.json as unknown[]) ?? []).length, 1);
    const theirs = await h.call("GET", "/faculty/courses", b.userId);
    assert.equal(((theirs.json as unknown[]) ?? []).length, 0);
  });
});

describe("attendance + marks sheet", () => {
  let h: Harness;
  let faculty: { profileId: string; userId: string };
  let courseId: string;
  beforeEach(async () => {
    h = await makeHarness();
    faculty = await h.makeFaculty("Attendance Faculty");
    courseId = await h.assign(faculty.profileId);
  });

  const fullRoster = (statuses: Array<"PRESENT" | "ABSENT">) =>
    h.studentIds.map((studentRef, i) => ({ studentRef, status: statuses[i] }));

  it("requires every enrolled student, recalculates marks, and honours cancel/reopen", async () => {
    const date = "2026-03-02";
    // Missing one student -> 400.
    const partial = await h.call("PUT", `/faculty/sections/${courseId}/attendance`, faculty.userId, {
      date,
      records: [{ studentRef: "stu-1", status: "PRESENT" }],
    });
    assert.equal(partial.status, 400);
    // Full roster: 1 present, 1 absent.
    const saved = await h.call("PUT", `/faculty/sections/${courseId}/attendance`, faculty.userId, {
      date,
      records: fullRoster(["PRESENT", "ABSENT"]),
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal((saved.json as { present: number }).present, 1);
    const matrix = await h.call("GET", `/faculty/sections/${courseId}/attendance/matrix`, faculty.userId);
    const m = matrix.json as {
      heldDays: number;
      students: { studentId: string; percentage: string; attendanceMarks: string }[];
    };
    assert.equal(m.heldDays, 1);
    // max attendance is 10: 1/1 present -> 10.00, 0/1 -> 0.00.
    assert.equal(m.students.find((s) => s.studentId === "222-115-068")?.attendanceMarks, "10.00");
    assert.equal(m.students.find((s) => s.studentId === "222-115-133")?.attendanceMarks, "0.00");
    // Cancel -> save is locked (423); reopen -> save works again.
    assert.equal(
      (await h.call("POST", `/faculty/sections/${courseId}/attendance/cancel`, faculty.userId, { date, reason: "Holiday" })).status,
      200,
    );
    assert.equal(
      (await h.call("PUT", `/faculty/sections/${courseId}/attendance`, faculty.userId, { date, records: fullRoster(["PRESENT", "PRESENT"]) })).status,
      423,
    );
    assert.equal(
      (await h.call("POST", `/faculty/sections/${courseId}/attendance/reopen`, faculty.userId, { date, reason: "Rescheduled" })).status,
      200,
    );
    assert.equal(
      (await h.call("PUT", `/faculty/sections/${courseId}/attendance`, faculty.userId, { date, records: fullRoster(["PRESENT", "PRESENT"]) })).status,
      200,
    );
  });

  it("marks entry validation, sheet submit locks (423), admin return unlocks; drafts hidden from admin (A13)", async () => {
    // Over-max and negative are rejected.
    const over = await h.call("PUT", `/faculty/sections/${courseId}/marks-sheet`, faculty.userId, {
      entries: [{ studentRef: "stu-1", assignment: "99" }],
      expectedVersion: 1,
    });
    assert.equal(over.status, 400);
    const neg = await h.call("PUT", `/faculty/sections/${courseId}/marks-sheet`, faculty.userId, {
      entries: [{ studentRef: "stu-1", assignment: "-1" }],
      expectedVersion: 1,
    });
    assert.equal(neg.status, 400);
    // Valid entries: assignment 8/10 + project 12/15, others 4/5; attendance auto from matrix (no sessions yet -> 0).
    const saved = await h.call("PUT", `/faculty/sections/${courseId}/marks-sheet`, faculty.userId, {
      entries: [
        { studentRef: "stu-1", assignment: "8", project: "12", others: "4" },
        { studentRef: "stu-2", assignment: "6", project: "10", others: "3" },
      ],
      expectedVersion: 1,
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    const sheet = await h.call("GET", `/faculty/sections/${courseId}/marks-sheet`, faculty.userId);
    const entries = (sheet.json as { entries: { studentId: string; total: string }[] }).entries;
    assert.equal(entries.find((e) => e.studentId === "222-115-068")?.total, "24.00");
    // Admin list must NOT show the draft (A13).
    const before = await h.call("GET", "/admin/marks-sheets", "admin-1");
    assert.equal(((before.json as unknown[]) ?? []).length, 0);
    // Submit -> locked.
    assert.equal((await h.call("POST", `/faculty/sections/${courseId}/marks-sheet/submit`, faculty.userId, {})).status, 200);
    assert.equal(
      (await h.call("PUT", `/faculty/sections/${courseId}/marks-sheet`, faculty.userId, {
        entries: [{ studentRef: "stu-1", assignment: "9" }],
        expectedVersion: 2,
      })).status,
      423,
    );
    // Admin now sees it; return needs a 5+ char reason.
    const after = await h.call("GET", "/admin/marks-sheets", "admin-1");
    assert.equal(((after.json as unknown[]) ?? []).length, 1);
    const sheetId = (after.json as { sheetId: string }[])[0].sheetId;
    assert.equal(
      (await h.call("POST", `/admin/marks-sheets/${sheetId}/return`, "admin-1", { reason: "no" })).status,
      400,
    );
    assert.equal(
      (await h.call("POST", `/admin/marks-sheets/${sheetId}/return`, "admin-1", { reason: "Assignment marks look wrong" })).status,
      200,
    );
    // Editable again after return — read the live version first.
    const afterReturn = await h.call("GET", `/faculty/sections/${courseId}/marks-sheet`, faculty.userId);
    const liveVersion = (afterReturn.json as { sheet: { version: number } }).sheet.version;
    const again = await h.call("PUT", `/faculty/sections/${courseId}/marks-sheet`, faculty.userId, {
      entries: [{ studentRef: "stu-1", assignment: "9" }],
      expectedVersion: liveVersion,
    });
    assert.equal(again.status, 200, JSON.stringify(again.json));
  });
});

describe("attendance history + authorization (Phase 2B)", () => {
  let h: Harness;
  let faculty: { profileId: string; userId: string };
  let courseId: string;
  beforeEach(async () => {
    h = await makeHarness();
    faculty = await h.makeFaculty("History Faculty");
    courseId = await h.assign(faculty.profileId);
    // Enrolled-only roster: a dropped enrollment and a student with no
    // enrollment at all must never appear on any roster.
    await h.pg.exec(
      `insert into "user"(id,name,email,"emailVerified") values
         ('stu-3','Student Three','student3@e2e-test.example',true),
         ('stu-4','Student Four','student4@e2e-test.example',true);
       insert into student_profiles(user_id,full_name,phone,personal_email,student_id)
         values('stu-3','Student Three','01000000003','student3@e2e-test.example','222-115-200'),
               ('stu-4','Student Four','01000000004','student4@e2e-test.example','222-115-201');
       insert into enrollments(id,student_user_id,course_offering_id,batch_id,section_id,status)
         values('e3','stu-3','o1','b60','s60a','dropped')`,
    );
  });

  const fullRoster = (statuses: Array<"PRESENT" | "ABSENT">) =>
    h.studentIds.map((studentRef, i) => ({ studentRef, status: statuses[i] }));
  const save = (date: string, statuses: Array<"PRESENT" | "ABSENT">) =>
    h.call("PUT", `/faculty/sections/${courseId}/attendance`, faculty.userId, { date, records: fullRoster(statuses) });
  const history = async () => {
    const r = await h.call("GET", `/faculty/sections/${courseId}/attendance/history`, faculty.userId);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json as {
      sessions: { date: string; status: string; total: number; attended: number; notAttended: number; percentage: string }[];
    };
  };

  it("history lists per-session totals; a re-save overwrites without a duplicate session and is audited", async () => {
    assert.equal((await save("2026-03-02", ["PRESENT", "ABSENT"])).status, 200);
    assert.equal((await save("2026-03-03", ["PRESENT", "PRESENT"])).status, 200);
    let hs = await history();
    assert.equal(hs.sessions.length, 2);
    assert.equal(hs.sessions[0].date, "2026-03-03"); // newest first
    assert.deepEqual(
      [hs.sessions[0].total, hs.sessions[0].attended, hs.sessions[0].notAttended, hs.sessions[0].percentage],
      [2, 2, 0, "100.00"],
    );
    assert.deepEqual(
      [hs.sessions[1].total, hs.sessions[1].attended, hs.sessions[1].notAttended, hs.sessions[1].percentage],
      [2, 1, 1, "50.00"],
    );
    // Correction: re-saving the same date overwrites the records.
    assert.equal((await save("2026-03-02", ["PRESENT", "PRESENT"])).status, 200);
    hs = await history();
    assert.equal(hs.sessions.length, 2, "re-save must not create a second session row");
    assert.equal(hs.sessions.find((s) => s.date === "2026-03-02")?.attended, 2);
    assert.equal(hs.sessions.find((s) => s.date === "2026-03-02")?.percentage, "100.00");
    const sessionRows = await h.pg.query<{ n: string }>(
      `select count(*) as n from fac_attendance_sessions where section_course_id = $1`, [courseId],
    );
    assert.equal(Number(sessionRows.rows[0].n), 2);
    const audits = await h.pg.query<{ n: string }>(
      `select count(*) as n from audit_logs where action = 'ATTENDANCE_SAVED'
        and target_id in (select id from fac_attendance_sessions where section_course_id = $1)`,
      [courseId],
    );
    assert.equal(Number(audits.rows[0].n), 3, "each save (incl. the correction) is audited");
  });

  it("another faculty member gets 403, a forged section-course id gets 404, a pending faculty member gets 403", async () => {
    const other = await h.makeFaculty("Other Faculty");
    assert.equal((await h.call("GET", `/faculty/sections/${courseId}/attendance/history`, other.userId)).status, 403);
    assert.equal((await h.call("GET", `/faculty/sections/${courseId}/attendance?date=2026-03-02`, other.userId)).status, 403);
    assert.equal((await h.call("PUT", `/faculty/sections/${courseId}/attendance`, other.userId, { date: "2026-03-02", records: fullRoster(["PRESENT", "PRESENT"]) })).status, 403);
    assert.equal((await h.call("GET", `/faculty/sections/no-such-course/attendance/history`, faculty.userId)).status, 404);
    assert.equal((await h.call("GET", `/faculty/sections/no-such-course/attendance?date=2026-03-02`, faculty.userId)).status, 404);
    const pending = await h.makeFaculty("Pending Faculty", "PENDING");
    assert.equal((await h.call("GET", `/faculty/sections/${courseId}/attendance/history`, pending.userId)).status, 403);
    assert.equal((await h.call("PUT", `/faculty/sections/${courseId}/attendance`, pending.userId, { date: "2026-03-02", records: fullRoster(["PRESENT", "PRESENT"]) })).status, 403);
  });

  it("roster is section-wide and enrolled-only; a dropped student cannot be saved", async () => {
    const day = await h.call("GET", `/faculty/sections/${courseId}/attendance?date=2026-03-02`, faculty.userId);
    assert.equal(day.status, 200, JSON.stringify(day.json));
    const ids = (day.json as { students: { studentId: string }[] }).students.map((s) => s.studentId).sort();
    assert.deepEqual(ids, ["222-115-068", "222-115-133"]);
    const bad = await h.call("PUT", `/faculty/sections/${courseId}/attendance`, faculty.userId, {
      date: "2026-03-02",
      records: [
        { studentRef: "stu-1", status: "PRESENT" },
        { studentRef: "stu-3", status: "PRESENT" },
      ],
    });
    assert.equal(bad.status, 400);
  });

  it("cancel keeps records but excludes the session from held counts; reopen restores it; both are audited", async () => {
    const date = "2026-03-02";
    assert.equal((await save(date, ["PRESENT", "ABSENT"])).status, 200);
    assert.equal(
      (await h.call("POST", `/faculty/sections/${courseId}/attendance/cancel`, faculty.userId, { date, reason: "Holiday" })).status,
      200,
    );
    const hs = await history();
    assert.equal(hs.sessions.length, 1);
    assert.equal(hs.sessions[0].status, "CANCELLED");
    assert.equal(hs.sessions[0].total, 2, "cancelled records are preserved in history");
    const matrix = await h.call("GET", `/faculty/sections/${courseId}/attendance/matrix`, faculty.userId);
    assert.equal((matrix.json as { heldDays: number }).heldDays, 0, "a cancelled class is never counted as held");
    assert.equal(
      (await h.call("POST", `/faculty/sections/${courseId}/attendance/reopen`, faculty.userId, { date, reason: "Rescheduled" })).status,
      200,
    );
    const matrix2 = await h.call("GET", `/faculty/sections/${courseId}/attendance/matrix`, faculty.userId);
    assert.equal((matrix2.json as { heldDays: number }).heldDays, 1);
    for (const action of ["CLASS_CANCELLED", "CLASS_REOPENED"]) {
      const rows = await h.pg.query<{ n: string }>(
        `select count(*) as n from audit_logs where action = $1
          and target_id in (select id from fac_attendance_sessions where section_course_id = $2)`,
        [action, courseId],
      );
      assert.equal(Number(rows.rows[0].n), 1, `${action} must be audited once`);
    }
  });
});

describe("google classroom (mocked — live Google UNPROVEN)", () => {
  it("connect is refused with a clear message when Google is not configured", async () => {
    const h = await makeHarness();
    const f = await h.makeFaculty("Google Faculty");
    const r = await h.call("POST", "/google/connect", f.userId, {});
    assert.equal(r.status, 409);
    assert.match((r.json as { error: { message: string } }).error.message, /not configured/i);
  });

  it("mocked OAuth + sync stores coursework, classifies categories, and links submissions", async () => {
    const h = await makeHarness({ google: new FakeGoogleOAuth() as unknown as GoogleOAuthClient, classroom: new FakeClassroom() });
    const f = await h.makeFaculty("Sync Faculty");
    const courseId = await h.assign(f.profileId);
    const start = await h.call("POST", "/google/connect", f.userId, {});
    assert.equal(start.status, 200, JSON.stringify(start.json));
    assert.ok((start.json as { authUrl: string }).authUrl.includes("accounts.google.com"));
    // Drive the callback through the router with a fake code/state.
    const stateRow = await h.pg.query<{ state_hash: string }>(`select state_hash from fac_oauth_states`);
    assert.equal(stateRow.rows.length, 1);
    // The state value itself is not stored (only its hash); the callback
    // needs the raw state, which the test cannot recover — so exercise
    // the rest of the flow via a direct state insert with a KNOWN value.
    const { sha256 } = await import("./util.ts");
    const rawState = "test-state-value";
    await h.pg.exec(
      `delete from fac_oauth_states;
       insert into fac_oauth_states(state_hash,user_id,expires_at,created_at)
         values('${sha256(rawState)}','${f.userId}',now() + interval '10 minutes',now())`,
    );
    const cb = await h.call("GET", `/google/callback?code=fake-code&state=${rawState}`, f.userId);
    assert.equal(cb.status, 302, JSON.stringify(cb.json));
    assert.ok((cb.redirect ?? "").includes("google=connected"), `callback redirect: ${cb.redirect}`);
    const status = await h.call("GET", "/google/status", f.userId);
    assert.equal((status.json as { connected: boolean }).connected, true);
    // Map + sync.
    assert.equal(
      (await h.call("PUT", `/faculty/sections/${courseId}/classroom-mapping`, f.userId, { classroomCourseId: "gc-1" })).status,
      200,
    );
    const sync = await h.call("POST", `/faculty/sections/${courseId}/sync`, f.userId, {});
    assert.equal(sync.status, 200, JSON.stringify(sync.json));
    const items = await h.pg.query<{ title: string; category: string }>(
      `select title, category from fac_coursework_items order by title`,
    );
    // "Term Project" -> PROJECT (keyword), "Quiz 1" -> OTHERS, "Homework 1" -> ASSIGNMENT.
    const byTitle = new Map(items.rows.map((r) => [r.title, r.category]));
    assert.equal(byTitle.get("Term Project"), "PROJECT");
    assert.equal(byTitle.get("Quiz 1"), "OTHERS");
    assert.equal(byTitle.get("Homework 1"), "ASSIGNMENT");
    const subs = await h.pg.query(`select count(*)::int as n from fac_student_submissions`);
    assert.equal((subs.rows[0] as { n: number }).n, 3);
  });
});

describe("faculty mount (Request -> Response)", () => {
  it("serves a public register route through the /api/faculty prefix and rejects unauthenticated access", async () => {
    const h = await makeHarness();
    const { createFacultyMount } = await import("./mount.server.ts");
    const mount = createFacultyMount({ ...h.deps, auth: h.auth });
    const req = new Request(`${APP_BASE_URL}/api/faculty/faculty/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(regBody({ email: "mount@e2e-test.example", fullName: "Mount User" })),
    });
    const res = await mount.handle(req);
    assert.equal(res.status, 201);
    const bodyJson = (await res.json()) as { approvalStatus: string };
    assert.equal(bodyJson.approvalStatus, "PENDING");
    // Unauthenticated GET on a protected route -> 401 (not a crash).
    const unauth = await mount.handle(
      new Request(`${APP_BASE_URL}/api/faculty/faculty/dashboard`),
    );
    assert.equal(unauth.status, 401);
  });
});
