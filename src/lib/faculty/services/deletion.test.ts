/**
 * Faculty account-deletion request tests (Phase 2g, A8).
 *
 * Module-level tests through the real faculty API (`createFacultyApi`)
 * against the host PGLite DB with the REAL UniConnect adapters — the
 * same harness shape as `src/lib/faculty/faculty.test.ts`. Only Auth
 * (needs a live Better Auth session) and Email are doubles.
 *
 * All data is synthetic (*.e2e-test.example). No production data, no
 * push, no deploy.
 *
 * Covered: re-authentication + typed confirmation refusals
 * (missing/invalid → 400/401, nothing written); the successful request
 * (PENDING row, profile + host SUSPENDED, assignments deactivated,
 * sessions revoked, emailVerified false, history + audit rows); the
 * one-pending-request guard (409); the requester's own status read
 * (visible while SUSPENDED, invisible to anyone else); the per-user
 * rate limit (5/hour); `verifyPassword` itself (correct / wrong /
 * unknown user / no credential account).
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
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
import type { ClassroomClient } from "../google/classroomClient.ts";
import { DELETION_CONFIRMATION_TEXT } from "./deletion.ts";

const APP_BASE_URL = "https://uniconnect.tahmidanwarmubin.workers.dev";

class TestEmail implements EmailAdapter {
  sent: { to: string; subject: string; html: string; text: string }[] = [];
  async send(msg: { to: string; subject: string; html: string; text: string }): Promise<void> {
    this.sent.push(msg);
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

// The deletion service never touches Classroom; a stub satisfies Deps.
const stubClassroom = {
  source: "GOOGLE",
  listCourses: async () => [],
  listCourseWork: async () => [],
  listStudents: async () => [],
  listSubmissions: async () => [],
} as unknown as ClassroomClient;

interface Harness {
  pg: PGlite;
  deps: Deps;
  auth: TestAuth;
  call: (
    method: string,
    path: string,
    userId: string | null,
    body?: unknown,
    ip?: string,
  ) => Promise<ApiResponse>;
  makeFaculty: (
    name: string,
    status?: "APPROVED" | "PENDING",
  ) => Promise<{ profileId: string; userId: string; email: string }>;
  seedTeachingHistory: (profileId: string, userId: string) => Promise<{
    sectionCourseId: string;
    sessionId: string;
    sheetId: string;
  }>;
}

const TEST_KEY = randomBytes(32).toString("base64");

async function makeHarness(): Promise<Harness> {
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
     insert into student_profiles(user_id,full_name,phone,personal_email,student_id)
       values('stu-1','Student One','01000000001','student1@e2e-test.example','222-115-068')`,
  );

  const auth = new TestAuth();
  auth.set("admin-1", "ADMIN", "admin@e2e-test.example");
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
    google: new DisabledGoogleOAuthClient(),
    classroom: stubClassroom,
    config,
    activationSecret: "faculty-activation-test-secret-do-not-use",
  };
  const api = createFacultyApi(deps, auth);

  const call = async (method: string, path: string, userId: string | null, body?: unknown, ip = "203.0.113.1") => {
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
      ip,
    });
  };

  // Registration is rate-limited per IP (5/10 min), so each faculty
  // member registers from its own test IP.
  let nextIpOctet = 10;
  const makeFaculty = async (name: string, status: "APPROVED" | "PENDING" = "APPROVED") => {
    const emailAddr = `${name.toLowerCase().replace(/\W+/g, ".")}@e2e-test.example`;
    const ip = `203.0.113.${nextIpOctet++}`;
    const reg = await call("POST", "/faculty/register", null, {
      fullName: name,
      email: emailAddr,
      password: "correct horse battery staple",
      designation: "Lecturer",
      department: "CSE",
    }, ip);
    assert.equal(reg.status, 201, `register failed: ${JSON.stringify(reg.json)}`);
    const profileId = (reg.json as { profileId: string }).profileId;
    const row = await pg.query<{ id: string }>(`select id from "user" where email = $1`, [emailAddr]);
    const userId = row.rows[0].id as string;
    auth.set(userId, "FACULTY", emailAddr);
    if (status === "APPROVED") {
      const approved = await call("POST", `/admin/faculty/${profileId}/approve`, "admin-1", {});
      assert.equal(approved.status, 200, `approve failed: ${JSON.stringify(approved.json)}`);
    }
    return { profileId, userId, email: emailAddr };
  };

  const seedTeachingHistory = async (profileId: string, userId: string) => {
    const sectionCourseId = randomUUID();
    const sessionId = randomUUID();
    const sheetId = randomUUID();
    await pg.exec(
      `insert into fac_section_courses(id,faculty_profile_id,course_code,course_title,batch_ref,batch_label,section_ref,section_label,max_assignment_marks,max_project_marks,max_others_marks,max_attendance_marks,active,created_by,created_at,updated_at)
       values('${sectionCourseId}','${profileId}','CSE-421','Artificial Intelligence','b60','60 Batch','s60a','A',10,15,5,10,true,'${userId}',now(),now());
       insert into fac_attendance_sessions(id,section_course_id,session_date,status,created_by,created_at,updated_at)
       values('${sessionId}','${sectionCourseId}','2026-12-06','HELD','${userId}',now(),now());
       insert into fac_attendance_records(id,session_id,student_ref,status)
       values('${randomUUID()}','${sessionId}','stu-1','PRESENT');
       insert into fac_marks_sheets(id,section_course_id,status,created_at,updated_at)
       values('${sheetId}','${sectionCourseId}','DRAFT',now(),now());
       insert into fac_marks_sheet_entries(id,marks_sheet_id,student_ref,student_number,student_name,assignment_marks,total_marks,updated_at)
       values('${randomUUID()}','${sheetId}','stu-1','222-115-068','Student One',8,8,now())`,
    );
    return { sectionCourseId, sessionId, sheetId };
  };

  return { pg, deps, auth, call, makeFaculty, seedTeachingHistory };
}

const PASSWORD = "correct horse battery staple";

describe("faculty account-deletion request (Phase 2g)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });

  it("refuses a request from a PENDING (unapproved) faculty member", async () => {
    const f = await h.makeFaculty("Pending Person", "PENDING");
    const r = await h.call("POST", "/faculty/deletion-request", f.userId, {
      password: PASSWORD,
      confirmation: DELETION_CONFIRMATION_TEXT,
    });
    assert.equal(r.status, 403, `expected 403, got ${r.status}: ${JSON.stringify(r.json)}`);
    const rows = await h.pg.query<{ n: string }>(`select count(*) as n from faculty_deletion_requests`);
    assert.equal(Number(rows.rows[0].n), 0, "a refused request wrote a row");
  });

  it("refuses missing password, wrong password, missing/wrong confirmation, and a long reason — writing nothing", async () => {
    const f = await h.makeFaculty("Refusal Case");
    const cases: { body: Record<string, unknown>; status: number; label: string }[] = [
      { body: { confirmation: DELETION_CONFIRMATION_TEXT }, status: 400, label: "missing password" },
      { body: { password: "not the password", confirmation: DELETION_CONFIRMATION_TEXT }, status: 401, label: "wrong password" },
      { body: { password: PASSWORD }, status: 400, label: "missing confirmation" },
      { body: { password: PASSWORD, confirmation: "delete my account" }, status: 400, label: "wrong confirmation (case)" },
      { body: { password: PASSWORD, confirmation: "DELETE", }, status: 400, label: "wrong confirmation (short)" },
      { body: { password: PASSWORD, confirmation: DELETION_CONFIRMATION_TEXT, reason: "x".repeat(501) }, status: 400, label: "reason too long" },
    ];
    // NOTE: the per-user rate limit is 5/hour — these six attempts
    // would trip it on a shared user, so each case gets its own
    // freshly registered faculty member.
    for (const c of cases) {
      const fresh = await h.makeFaculty(`Refusal ${c.label.replace(/\W+/g, " ").trim()}`);
      const r = await h.call("POST", "/faculty/deletion-request", fresh.userId, c.body);
      assert.equal(r.status, c.status, `${c.label}: expected ${c.status}, got ${r.status}: ${JSON.stringify(r.json)}`);
    }
    const rows = await h.pg.query<{ n: string }>(`select count(*) as n from faculty_deletion_requests`);
    assert.equal(Number(rows.rows[0].n), 0, "a refused request wrote a row");
    const prof = await h.pg.query<{ approval_status: string }>(
      `select approval_status from fac_faculty_profiles where user_id = $1`, [f.userId],
    );
    assert.equal(prof.rows[0].approval_status, "APPROVED", "a refused request changed the profile");
  });

  it("creates a PENDING request, suspends the account, revokes sessions, blocks sign-in, and preserves teaching history", async () => {
    const f = await h.makeFaculty("Deleteme Teacher");
    const history = await h.seedTeachingHistory(f.profileId, f.userId);
    // A live session for the faculty member (the request must revoke it).
    await h.pg.query(
      `insert into "session"(id,"expiresAt",token,"updatedAt","userId") values($1, now() + interval '7 days', $2, now(), $3)`,
      [randomUUID(), randomUUID(), f.userId],
    );

    const r = await h.call("POST", "/faculty/deletion-request", f.userId, {
      password: PASSWORD,
      confirmation: DELETION_CONFIRMATION_TEXT,
      reason: "Leaving the university",
    });
    assert.equal(r.status, 201, `expected 201, got ${r.status}: ${JSON.stringify(r.json)}`);
    assert.equal((r.json as { status: string }).status, "pending");

    const req = await h.pg.query<{ id: string; status: string; reason: string; faculty_profile_id: string }>(
      `select * from faculty_deletion_requests where user_id = $1`, [f.userId],
    );
    assert.equal(req.rows.length, 1, "expected exactly one request row");
    assert.equal(req.rows[0].status, "pending");
    assert.equal(req.rows[0].reason, "Leaving the university");
    assert.equal(req.rows[0].faculty_profile_id, f.profileId);

    const prof = await h.pg.query<{ approval_status: string }>(
      `select approval_status from fac_faculty_profiles where user_id = $1`, [f.userId],
    );
    assert.equal(prof.rows[0].approval_status, "SUSPENDED");
    const host = await h.pg.query<{ approval_status: string }>(
      `select approval_status from faculty_profiles where user_id = $1`, [f.userId],
    );
    assert.equal(host.rows.length, 1, "host profile missing");
    assert.equal(host.rows[0].approval_status, "SUSPENDED");
    const course = await h.pg.query<{ active: boolean }>(
      `select active from fac_section_courses where id = $1`, [history.sectionCourseId],
    );
    assert.equal(course.rows[0].active, false, "section course stayed active");

    // Sessions revoked + sign-in blocked via the existing
    // email-verification gate (no login code touched).
    const sessions = await h.pg.query<{ n: string }>(`select count(*) as n from "session" where "userId" = $1`, [f.userId]);
    assert.equal(Number(sessions.rows[0].n), 0, "sessions were not revoked");
    const user = await h.pg.query<{ emailVerified: boolean }>(
      `select "emailVerified" from "user" where id = $1`, [f.userId],
    );
    assert.equal(user.rows[0].emailVerified, false, "emailVerified was not cleared");

    // History + audit rows written; teaching history untouched.
    // (created_at ties are possible — assert on the SET of rows, not
    // on ordering.)
    const hist = await h.pg.query<{ from_status: string | null; to_status: string }>(
      `select from_status, to_status from fac_approval_history where faculty_profile_id = $1`,
      [f.profileId],
    );
    const transitions = hist.rows.map((r) => `${r.from_status ?? "NULL"}->${r.to_status}`);
    assert.ok(
      transitions.includes("APPROVED->SUSPENDED"),
      `no APPROVED->SUSPENDED history row: ${JSON.stringify(transitions)}`,
    );
    const audit = await h.pg.query(
      `select action from audit_logs where action = 'FACULTY_DELETION_REQUESTED' and target_id = $1`,
      [req.rows[0].id],
    );
    assert.equal(audit.rows.length, 1, "no FACULTY_DELETION_REQUESTED audit row");
    const records = await h.pg.query<{ n: string }>(`select count(*) as n from fac_attendance_records where session_id = $1`, [history.sessionId]);
    assert.equal(Number(records.rows[0].n), 1, "attendance record was touched");
    const entries = await h.pg.query<{ n: string }>(`select count(*) as n from fac_marks_sheet_entries where marks_sheet_id = $1`, [history.sheetId]);
    assert.equal(Number(entries.rows[0].n), 1, "marks-sheet entry was touched");

    // A second request from the same (now suspended) account is refused.
    // Q-012 (owner decision 2026-12-10) changed the refusal code: a
    // SUSPENDED member now passes the submission guard (they may
    // submit for case-by-case review), so the duplicate-pending check
    // refuses with 409 instead of the old guard's 403. The refusal
    // itself — no second row — is unchanged.
    const second = await h.call("POST", "/faculty/deletion-request", f.userId, {
      password: PASSWORD,
      confirmation: DELETION_CONFIRMATION_TEXT,
    });
    assert.equal(second.status, 409, `second request: expected 409, got ${second.status}`);
  });

  it("refuses a second PENDING request (409) when the profile is APPROVED again", async () => {
    const f = await h.makeFaculty("Double Request");
    // A pending request already on file (as if an admin re-approved
    // the profile while the request was pending).
    await h.pg.query(
      `insert into faculty_deletion_requests(id,user_id,faculty_profile_id,status,reason,requested_at,created_at,updated_at)
       values($1,$2,$3,'pending',null,now(),now(),now())`,
      [randomUUID(), f.userId, f.profileId],
    );
    const r = await h.call("POST", "/faculty/deletion-request", f.userId, {
      password: PASSWORD,
      confirmation: DELETION_CONFIRMATION_TEXT,
    });
    assert.equal(r.status, 409, `expected 409, got ${r.status}: ${JSON.stringify(r.json)}`);
    const rows = await h.pg.query<{ n: string }>(`select count(*) as n from faculty_deletion_requests where user_id = $1`, [f.userId]);
    assert.equal(Number(rows.rows[0].n), 1, "a refused duplicate wrote a second row");
  });

  it("shows the request to the requester (even while SUSPENDED) and to nobody else", async () => {
    const f = await h.makeFaculty("Visible Request");
    const other = await h.makeFaculty("Other Teacher");
    const r = await h.call("POST", "/faculty/deletion-request", f.userId, {
      password: PASSWORD,
      confirmation: DELETION_CONFIRMATION_TEXT,
      reason: "Moving away",
    });
    assert.equal(r.status, 201);
    const mine = await h.call("GET", "/faculty/deletion-request", f.userId);
    assert.equal(mine.status, 200);
    const mineJson = mine.json as { request: { status: string; reason: string } | null; approvalStatus: string };
    assert.equal(mineJson.approvalStatus, "SUSPENDED");
    assert.equal(mineJson.request?.status, "pending");
    assert.equal(mineJson.request?.reason, "Moving away");
    const theirs = await h.call("GET", "/faculty/deletion-request", other.userId);
    assert.equal(theirs.status, 200);
    assert.equal((theirs.json as { request: unknown }).request, null, "another faculty member saw the request");
    const anon = await h.call("GET", "/faculty/deletion-request", null);
    assert.equal(anon.status, 401, `anonymous read: expected 401, got ${anon.status}`);
  });

  it("rate-limits deletion requests to 5/hour per user", async () => {
    const f = await h.makeFaculty("Rate Limited");
    for (let i = 0; i < 5; i += 1) {
      const r = await h.call("POST", "/faculty/deletion-request", f.userId, {
        password: "wrong password",
        confirmation: DELETION_CONFIRMATION_TEXT,
      });
      assert.equal(r.status, 401, `attempt ${i + 1}: expected 401, got ${r.status}`);
    }
    const limited = await h.call("POST", "/faculty/deletion-request", f.userId, {
      password: PASSWORD,
      confirmation: DELETION_CONFIRMATION_TEXT,
    });
    assert.equal(limited.status, 429, `6th attempt: expected 429, got ${limited.status}: ${JSON.stringify(limited.json)}`);
  });

  it("verifyPassword: correct true, wrong false, unknown user false, no credential account false", async () => {
    const f = await h.makeFaculty("Password Check");
    const identity = h.deps.identity;
    assert.equal(typeof identity.verifyPassword, "function", "verifyPassword is not implemented");
    assert.equal(await identity.verifyPassword!(f.userId, PASSWORD), true);
    assert.equal(await identity.verifyPassword!(f.userId, "wrong password"), false);
    assert.equal(await identity.verifyPassword!("no-such-user", PASSWORD), false);
    // A user row with no credential account row at all.
    const bareId = randomUUID();
    await h.pg.query(
      `insert into "user"(id,name,email,"emailVerified") values($1,'Bare User','bare@e2e-test.example',true)`,
      [bareId],
    );
    assert.equal(await identity.verifyPassword!(bareId, PASSWORD), false);
  });

  it("accepts a deletion request from an already-SUSPENDED faculty member (Q-012, case-by-case review)", async () => {
    const f = await h.makeFaculty("Suspended Requester");
    const suspended = await h.call("POST", `/admin/faculty/${f.profileId}/suspend`, "admin-1", { reason: "Under review" });
    assert.equal(suspended.status, 200, JSON.stringify(suspended.json));
    const before = await h.pg.query<{ n: string }>(
      `select count(*) as n from fac_approval_history where faculty_profile_id = $1 and from_status = 'APPROVED' and to_status = 'SUSPENDED'`,
      [f.profileId],
    );
    assert.equal(Number(before.rows[0].n), 1, "the admin suspension wrote one APPROVED->SUSPENDED row");
    const r = await h.call("POST", "/faculty/deletion-request", f.userId, {
      password: PASSWORD,
      confirmation: DELETION_CONFIRMATION_TEXT,
      reason: "Leaving while suspended",
    });
    assert.equal(r.status, 201, `expected 201, got ${r.status}: ${JSON.stringify(r.json)}`);
    assert.equal((r.json as { status: string }).status, "pending");
    const prof = await h.pg.query<{ approval_status: string }>(
      `select approval_status from fac_faculty_profiles where id = $1`,
      [f.profileId],
    );
    assert.equal(prof.rows[0].approval_status, "SUSPENDED", "the request does not change the suspension");
    const after = await h.pg.query<{ n: string }>(
      `select count(*) as n from fac_approval_history where faculty_profile_id = $1 and from_status = 'APPROVED' and to_status = 'SUSPENDED'`,
      [f.profileId],
    );
    assert.equal(Number(after.rows[0].n), 1, "no duplicate APPROVED->SUSPENDED history row for an already-suspended profile");
    const reqs = await h.pg.query<{ n: string }>(
      `select count(*) as n from faculty_deletion_requests where user_id = $1 and status = 'pending'`,
      [f.userId],
    );
    assert.equal(Number(reqs.rows[0].n), 1);
    const audit = await h.pg.query<{ n: string }>(
      `select count(*) as n from audit_logs where action = 'FACULTY_DELETION_REQUESTED' and actor_user_id = $1`,
      [f.userId],
    );
    assert.equal(Number(audit.rows[0].n), 1, "the suspended submission is audited");
  });

  it("re-approval while a deletion request is pending is refused (M-18/D-C10) and cannot bypass it", async () => {
    const f = await h.makeFaculty("Bypass Attempt");
    const r = await h.call("POST", "/faculty/deletion-request", f.userId, {
      password: PASSWORD,
      confirmation: DELETION_CONFIRMATION_TEXT,
      reason: "Leaving the university",
    });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    // The requester is SUSPENDED by the request itself; an unrelated
    // re-approval must not resurrect the account while it is pending.
    const reapprove = await h.call("POST", `/admin/faculty/${f.profileId}/approve`, "admin-1", {});
    assert.equal(reapprove.status, 409, `expected 409, got ${reapprove.status}: ${JSON.stringify(reapprove.json)}`);
    const prof = await h.pg.query<{ approval_status: string }>(
      `select approval_status from fac_faculty_profiles where id = $1`,
      [f.profileId],
    );
    assert.equal(prof.rows[0].approval_status, "SUSPENDED");
    const reqs = await h.pg.query<{ status: string }>(
      `select status from faculty_deletion_requests where user_id = $1`,
      [f.userId],
    );
    assert.equal(reqs.rows[0].status, "pending", "the request is untouched by the refused re-approval");
  });
});
