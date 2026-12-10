/**
 * Faculty result summary tests (Phase 2D, PDF p. 4).
 *
 * `GET /faculty/results` must return ONLY the caller's own assigned
 * courses (linked offerings), aggregated from OFFICIALLY PUBLISHED
 * records for students ENROLLED in each offering — proven here
 * against a throwaway PGlite with the REAL faculty API (same
 * harness shape as `routine-read.test.ts`):
 * - faculty A sees only A's courses; faculty B sees only B's; the
 *   two responses are disjoint;
 * - a published record for a student NOT enrolled in the offering
 *   is never counted (no whole-course leakage);
 * - unpublished records never count;
 * - one grade per student: the LATEST attempt wins (an F*(R)
 *   attempt 1 replaced by an F*(S) attempt 2 counts once, as F*(S));
 * - F*(R) and F*(S) are distinct distribution buckets;
 * - pass/fail are null with a blocked reason while the grading
 *   policy is unconfigured, and computed from `passing_grades`
 *   once it is configured;
 * - an approved faculty member with nothing assigned gets an honest
 *   empty result; pending / suspended faculty and admins are refused.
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
  api: ReturnType<typeof createFacultyApi>;
  auth: TestAuth;
  call: (method: string, path: string, userId: string | null, body?: unknown) => Promise<ApiResponse>;
  makeFaculty: (name: string) => Promise<{ profileId: string; userId: string }>;
  approve: (profileId: string, shortForm: string) => Promise<ApiResponse>;
  assign: (facultyProfileId: string, courseCode: string, courseTitle: string, sectionRef: string, sectionLabel: string) => Promise<string>;
}

async function makeHarness(): Promise<Harness> {
  const { pg, sql } = await createTestPglite();
  const sqlProvider = () => Promise.resolve(sql);
  await pg.exec(
    `insert into departments(id,name,code) values('d1','Computer Science and Engineering','CSE');
     insert into programs(id,department_id,name,code) values('p1','d1','BSc CSE','BSC-CSE');
     insert into batches(id,program_id,batch_no,name) values('b60','p1',60,'60th');
     insert into sections(id,batch_id,name) values('s60a','b60','A'),('s60b','b60','B');
     insert into academic_sessions(id,name,term,year,status) values('as1','Spring 2026','Spring',2026,'active');
     insert into semesters(id,academic_session_id,name,year_no,term_no) values('sem1','as1','3rd year 1st term',3,1);
     insert into courses(id,code,title,short_form,credit) values
       ('c134','CSE-134','Data Structure Lab','DSP','1.5'),
       ('c238','CSE-238','Microprocessor and Interfacing Lab','MPL','1.5');
     insert into course_offerings(id,course_id,academic_session_id,batch_id,section_id,semester_id)
       values('o-134-a','c134','as1','b60','s60a','sem1'),
              ('o-238-a','c238','as1','b60','s60a','sem1'),
              ('o-134-b','c134','as1','b60','s60b','sem1');
     insert into "user"(id,name,email,"emailVerified") values
       ('admin-1','Test Admin','admin@e2e-test.example',true),
       ('stu-a','Student A','a@e2e-test.example',true),
       ('stu-b','Student B','b@e2e-test.example',true),
       ('stu-c','Student C','c@e2e-test.example',true),
       ('stu-d','Student D','d@e2e-test.example',true);
     insert into admin_roles(user_id,role) values('admin-1','platform_admin');
     insert into student_profiles(user_id,full_name,phone,personal_email,student_id)
       values ('stu-a','Student A','01000000001','a@e2e-test.example','232-115-001'),
              ('stu-b','Student B','01000000002','b@e2e-test.example','232-115-002'),
              ('stu-c','Student C','01000000003','c@e2e-test.example','232-115-003'),
              ('stu-d','Student D','01000000004','d@e2e-test.example','232-115-004');
     insert into enrollments(id,student_user_id,course_offering_id,batch_id,section_id,status)
       values ('e-a134','stu-a','o-134-a','b60','s60a','enrolled'),
              ('e-a238','stu-a','o-238-a','b60','s60a','enrolled'),
              ('e-b134','stu-b','o-134-a','b60','s60a','enrolled'),
              ('e-c134','stu-c','o-134-b','b60','s60b','enrolled')`,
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
  const makeFaculty = async (name: string) => {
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
    return { profileId, userId };
  };
  const approve = async (profileId: string, shortForm: string) => {
    const r = await call("POST", `/admin/faculty/${profileId}/approve`, "admin-1", { shortForm });
    assert.equal(r.status, 200, `approve failed: ${JSON.stringify(r.json)}`);
    return r;
  };
  const assign = async (facultyProfileId: string, courseCode: string, courseTitle: string, sectionRef: string, sectionLabel: string) => {
    const r = await call("POST", "/admin/assignments", "admin-1", {
      facultyProfileId,
      courseCode,
      courseTitle,
      batchRef: "b60",
      batchLabel: "60",
      sectionRef,
      sectionLabel,
      maxAssignmentMarks: "10",
      maxProjectMarks: "15",
      maxOthersMarks: "5",
      maxAttendanceMarks: "10",
      schedules: [{ dayOfWeek: 0, startTime: "09:00", endTime: "10:30", room: "R-301" }],
    });
    assert.equal(r.status, 201, `assign failed: ${JSON.stringify(r.json)}`);
    return (r.json as { id: string }).id;
  };
  return { pg, deps, api, auth, call, makeFaculty, approve, assign };
}

interface SummaryJson {
  offeringId: string;
  courseCode: string;
  courseTitle: string;
  batchNo: number | null;
  section: string | null;
  totalStudents: number;
  passed: number | null;
  failed: number | null;
  distribution: Record<string, number>;
}

async function seedResults(h: Harness): Promise<void> {
  await h.pg.exec(
    `insert into result_uploads(id, uploaded_by, original_filename, storage_key, academic_session_id, semester_id, status)
       values ('u1','admin-1','results.pdf','k-u1','as1','sem1','published');
     insert into result_publications(id, academic_session_id, semester_id, result_upload_id, published_by, is_current)
       values ('pub1','as1','sem1','u1','admin-1',true);
     insert into result_records(id, result_upload_id, student_user_id, student_id_raw, course_id, course_code_raw, letter_grade, grade_point, status, semester_id, academic_session_id, attempt_no, match_status, is_published, published_at)
       values
       ('rr-a134','u1','stu-a','232-115-001','c134','CSE-134','A-','3.5','regular','sem1','as1',1,'matched',true,now()),
       ('rr-a238','u1','stu-a','232-115-001','c238','CSE-238','B+','3.25','regular','sem1','as1',1,'matched',true,now()),
       -- Student B, CSE-134: attempt 1 F*(R), attempt 2 F*(S). Latest wins: counts ONCE, as F*(S).
       ('rr-b134-1','u1','stu-b','232-115-002','c134','CSE-134','F','0','retake','sem1','as1',1,'matched',true,now()),
       ('rr-b134-2','u1','stu-b','232-115-002','c134','CSE-134','F','0','supplementary','sem1','as1',2,'matched',true,now()),
       -- Student C, CSE-134 section B: B's class only.
       ('rr-c134','u1','stu-c','232-115-003','c134','CSE-134','A+','4','regular','sem1','as1',1,'matched',true,now()),
       -- Student D, CSE-134: published but NOT enrolled in any offering — must count for nobody.
       ('rr-d134','u1','stu-d','232-115-004','c134','CSE-134','A','3.75','regular','sem1','as1',1,'matched',true,now()),
       -- Unpublished record for student A, CSE-238 (attempt 2, so it
       -- does not collide with the published attempt 1): must never count.
       ('rr-a238-unpub','u1','stu-a','232-115-001','c238','CSE-238','C','2.25','regular','sem1','as1',2,'matched',false,null)`,
  );
}

async function resultsFor(h: Harness, userId: string) {
  const res = await h.call("GET", "/faculty/results", userId);
  assert.equal(res.status, 200, `GET /faculty/results failed: ${JSON.stringify(res.json)}`);
  return res.json as {
    hostFacultyProfileId: string | null;
    linkedOfferingIds: string[];
    summaries: SummaryJson[];
    passFailBlockedReason: string | null;
  };
}

describe("GET /faculty/results (Phase 2D)", () => {
  let h: Harness;
  let a: { profileId: string; userId: string };
  let b: { profileId: string; userId: string };
  let c: { profileId: string; userId: string };

  beforeEach(async () => {
    h = await makeHarness();
    a = await h.makeFaculty("Alice Results");
    b = await h.makeFaculty("Bob Results");
    c = await h.makeFaculty("Carol Results");
    await h.approve(a.profileId, "ALR");
    await h.approve(b.profileId, "BOB");
    await h.approve(c.profileId, "CAR");
    await h.assign(a.profileId, "CSE 134", "Data Structure Lab", "s60a", "A");
    await h.assign(a.profileId, "CSE 238", "Microprocessor and Interfacing Lab", "s60a", "A");
    await h.assign(b.profileId, "CSE 134", "Data Structure Lab", "s60b", "B");
    // Carol is approved but has no assignment.
    await seedResults(h);
  });

  it("returns only the caller's own courses, from published records of enrolled students", async () => {
    const mine = await resultsFor(h, a.userId);
    assert.equal(mine.summaries.length, 2, `A must see exactly 2 summaries, got ${JSON.stringify(mine.summaries)}`);
    const byCode = new Map(mine.summaries.map((s) => [s.courseCode, s]));
    const s134 = byCode.get("CSE-134");
    assert.ok(s134);
    assert.equal(s134.section, "A");
    assert.equal(s134.batchNo, 60);
    // Two enrolled students (A-, and B's latest F*(S)); the
    // unenrolled student's A and the section-B student's A+ are not here.
    assert.equal(s134.totalStudents, 2);
    assert.equal(s134.distribution["A-"], 1);
    assert.equal(s134.distribution["F*(S)"], 1);
    assert.equal(s134.distribution["F*(R)"], 0, "attempt 1 F*(R) was replaced by the latest attempt");
    assert.equal(s134.distribution["A+"], 0, "section-B student's A+ must not leak into section A");
    assert.equal(s134.distribution["A"], 0, "unenrolled student's A must not leak in");
    const s238 = byCode.get("CSE-238");
    assert.ok(s238);
    assert.equal(s238.totalStudents, 1, "the unpublished C for student A must not count");
    assert.equal(s238.distribution["B+"], 1);
    assert.equal(s238.distribution["C"], 0);
    assert.deepEqual([...mine.linkedOfferingIds].sort(), ["o-134-a", "o-238-a"]);
  });

  it("a second faculty member sees only their own section — the two responses are disjoint", async () => {
    const mineA = await resultsFor(h, a.userId);
    const mineB = await resultsFor(h, b.userId);
    assert.equal(mineB.summaries.length, 1);
    const s134b = mineB.summaries[0];
    assert.equal(s134b.courseCode, "CSE-134");
    assert.equal(s134b.section, "B");
    assert.equal(s134b.totalStudents, 1);
    assert.equal(s134b.distribution["A+"], 1);
    assert.equal(s134b.distribution["A-"], 0);
    const idsA = new Set(mineA.summaries.map((s) => s.offeringId));
    const idsB = new Set(mineB.summaries.map((s) => s.offeringId));
    assert.equal([...idsA].filter((id) => idsB.has(id)).length, 0, "no offering may appear in both responses");
  });

  it("pass/fail are null with a blocked reason while the grading policy is unconfigured", async () => {
    const mine = await resultsFor(h, a.userId);
    assert.ok(mine.passFailBlockedReason, "expected a blocked reason");
    assert.ok(mine.passFailBlockedReason.includes("grading policy is not configured"));
    assert.ok(mine.summaries.every((s) => s.passed === null && s.failed === null));
    // The distribution still shows from stored grades.
    assert.equal(mine.summaries.find((s) => s.courseCode === "CSE-134")?.distribution["A-"], 1);
  });

  it("pass/fail follow passing_grades once the policy is configured", async () => {
    await h.pg.exec(
      `insert into academic_policies(key, value) values
         ('grading_scale', '{"scale": [{"grade": "A+", "point": 4}, {"grade": "A", "point": 3.75}, {"grade": "A-", "point": 3.5}, {"grade": "B+", "point": 3.25}, {"grade": "B", "point": 3}, {"grade": "F", "point": 0}], "passing_grades": ["A+", "A", "A-", "B+", "B"], "retake": "latest", "max_point": 4}'::jsonb),
         ('pass_mark', '{"minimum_grade": "D"}'::jsonb),
         ('retake_policy', '{"mode": "latest"}'::jsonb)`,
    );
    const mine = await resultsFor(h, a.userId);
    assert.equal(mine.passFailBlockedReason, null);
    const s134 = mine.summaries.find((s) => s.courseCode === "CSE-134");
    assert.ok(s134);
    assert.equal(s134.passed, 1, "only the A- passes; F*(S) fails");
    assert.equal(s134.failed, 1);
    const s238 = mine.summaries.find((s) => s.courseCode === "CSE-238");
    assert.equal(s238?.passed, 1);
    assert.equal(s238?.failed, 0);
  });

  it("an approved faculty member with nothing assigned gets an honest empty result", async () => {
    const mine = await resultsFor(h, c.userId);
    assert.deepEqual(mine.summaries, []);
    assert.deepEqual(mine.linkedOfferingIds, []);
    assert.ok(mine.hostFacultyProfileId, "Carol still has a host profile — just no courses");
  });

  it("refuses a pending faculty member, a suspended faculty member, and an admin (403)", async () => {
    const pending = await h.makeFaculty("Paul Pending");
    const denied = await h.call("GET", "/faculty/results", pending.userId);
    assert.equal(denied.status, 403);

    const susp = await h.call("POST", `/admin/faculty/${a.profileId}/suspend`, "admin-1", {
      reason: "Test suspension",
    });
    assert.equal(susp.status, 200, `suspend failed: ${JSON.stringify(susp.json)}`);
    const suspended = await h.call("GET", "/faculty/results", a.userId);
    assert.equal(suspended.status, 403);

    const admin = await h.call("GET", "/faculty/results", "admin-1");
    assert.equal(admin.status, 403);

    const anon = await h.call("GET", "/faculty/results", null);
    assert.equal(anon.status, 401);
  });
});
