/**
 * Phase 2a linkage tests (A2, A3, A4, D-5).
 *
 * Offering resolution (match / no-match / ambiguous), assignment
 * creation with its offering link + `faculty_assignments` population,
 * explicit link/unlink, the D-5 re-link block while attendance or
 * marks exist, and the host `faculty_profiles` upsert + mirroring on
 * approve / suspend / reinstate / reject — including the rollback
 * case (a failed upsert rolls the whole approval back).
 *
 * Runs against a throwaway PGlite with the REAL adapters (same shape
 * as `faculty.test.ts`); all data is synthetic (*.e2e-test.example).
 * No production data, no push, no deploy.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createTestPglite } from "../test-pglite.ts";
import type { PGlite } from "@electric-sql/pglite";
import { createFacultyApi } from "./api/router.ts";
import type { ApiResponse } from "./api/router.ts";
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
  email: TestEmail;
  call: (method: string, path: string, userId: string | null, body?: unknown) => Promise<ApiResponse>;
  makeFaculty: (name: string, over?: Record<string, unknown>) => Promise<{ profileId: string; userId: string }>;
  approve: (profileId: string, body?: Record<string, unknown>) => Promise<ApiResponse>;
  assign: (facultyProfileId: string, over?: Record<string, unknown>) => Promise<string>;
}

async function makeHarness(): Promise<Harness> {
  const { pg, sql } = await createTestPglite();
  const sqlProvider = () => Promise.resolve(sql);
  await pg.exec(
    `insert into departments(id,name,code) values('d1','Computer Science and Engineering','CSE');
     insert into programs(id,department_id,name,code) values('p1','d1','BSc CSE','BSC-CSE');
     insert into batches(id,program_id,batch_no,name) values('b60','p1',60,'60th');
     insert into sections(id,batch_id,name) values('s60a','b60','A'),('s60b','b60','B');
     insert into academic_sessions(id,name,term,year,status) values('as1','Autumn 2026','Autumn',2026,'active'),('as2','Spring 2027','Spring',2027,'upcoming');
     insert into courses(id,code,title,short_form) values('c1','CSE-421','Artificial Intelligence','AI'),('c2','CSE-134','Data Structures Lab','DSP');
     insert into course_offerings(id,course_id,academic_session_id,batch_id,section_id)
       values('o1','c1','as1','b60','s60a');
     insert into "user"(id,name,email,"emailVerified") values('admin-1','Test Admin','admin@e2e-test.example',true);
     insert into admin_roles(user_id,role) values('admin-1','platform_admin')`,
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
      async listCourses() {
        return [];
      },
      async listCourseWork() {
        return [];
      },
      async listStudents() {
        return [];
      },
      async listSubmissions() {
        return [];
      },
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
  const makeFaculty = async (name: string, over: Record<string, unknown> = {}) => {
    const emailAddr = `${name.toLowerCase().replace(/\W+/g, ".")}@e2e-test.example`;
    const reg = await call("POST", "/faculty/register", null, {
      fullName: name,
      email: emailAddr,
      password: "CorrectHorse9!",
      designation: "Lecturer",
      department: "CSE",
      ...over,
    });
    assert.equal(reg.status, 201, `register failed: ${JSON.stringify(reg.json)}`);
    const profileId = (reg.json as { profileId: string }).profileId;
    const row = await pg.query<{ id: string }>(`select id from "user" where email = $1`, [emailAddr]);
    const userId = row.rows[0].id as string;
    auth.set(userId, "FACULTY", emailAddr);
    return { profileId, userId };
  };
  const approve = async (profileId: string, body: Record<string, unknown> = {}) => {
    const r = await call("POST", `/admin/faculty/${profileId}/approve`, "admin-1", body);
    assert.equal(r.status, 200, `approve failed: ${JSON.stringify(r.json)}`);
    return r;
  };
  const assign = async (facultyProfileId: string, over: Record<string, unknown> = {}) => {
    const r = await call("POST", "/admin/assignments", "admin-1", {
      facultyProfileId,
      courseCode: "CSE 421",
      courseTitle: "Artificial Intelligence",
      batchRef: "b60",
      batchLabel: "60",
      sectionRef: "s60a",
      sectionLabel: "A",
      maxAssignmentMarks: "10",
      maxProjectMarks: "15",
      maxOthersMarks: "5",
      maxAttendanceMarks: "10",
      schedules: [{ dayOfWeek: 0, startTime: "09:00", endTime: "10:30", room: "R-301" }],
      ...over,
    });
    assert.equal(r.status, 201, `assign failed: ${JSON.stringify(r.json)}`);
    return (r.json as { id: string }).id;
  };
  return { pg, deps, api, auth, email, call, makeFaculty, approve, assign };
}

describe("offering resolution (linking.resolveOffering)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });

  it("matches a course code ignoring case, spaces and hyphens, scoped to a session", async () => {
    const { resolveOffering } = await import("./services/linking.ts");
    const r = await resolveOffering(h.deps.db, {
      courseCode: "cse 421",
      batchRef: "b60",
      sectionRef: "s60a",
      academicSessionId: "as1",
    });
    assert.equal(r.status, "matched");
    if (r.status === "matched") assert.equal(r.offering.id, "o1");
  });

  it("reports no_course for an unknown course code", async () => {
    const { resolveOffering } = await import("./services/linking.ts");
    const r = await resolveOffering(h.deps.db, {
      courseCode: "CSE-999",
      batchRef: "b60",
      sectionRef: "s60a",
    });
    assert.equal(r.status, "no_course");
  });

  it("reports no_offering for a known course with no offering for the batch/section", async () => {
    const { resolveOffering } = await import("./services/linking.ts");
    const r = await resolveOffering(h.deps.db, {
      courseCode: "CSE-134",
      batchRef: "b60",
      sectionRef: "s60a",
    });
    assert.equal(r.status, "no_offering");
  });

  it("reports ambiguous across sessions without a session, and resolves with one", async () => {
    // A second session's offering for the same course/batch/section.
    await h.pg.exec(
      `insert into course_offerings(id,course_id,academic_session_id,batch_id,section_id)
       values('o2','c1','as2','b60','s60a')`,
    );
    const { resolveOffering } = await import("./services/linking.ts");
    const ambiguous = await resolveOffering(h.deps.db, {
      courseCode: "CSE-421",
      batchRef: "b60",
      sectionRef: "s60a",
    });
    assert.equal(ambiguous.status, "ambiguous");
    const scoped = await resolveOffering(h.deps.db, {
      courseCode: "CSE-421",
      batchRef: "b60",
      sectionRef: "s60a",
      academicSessionId: "as2",
    });
    assert.equal(scoped.status, "matched");
    if (scoped.status === "matched") assert.equal(scoped.offering.id, "o2");
  });

  it("rejects an explicit offering id for a different batch/section", async () => {
    const { resolveOffering } = await import("./services/linking.ts");
    await assert.rejects(
      () =>
        resolveOffering(h.deps.db, {
          courseCode: "CSE-421",
          batchRef: "b60",
          sectionRef: "s60b", // o1 is section A, not B
          courseOfferingId: "o1",
        }),
      /different course, batch or section/,
    );
  });
});

describe("assignment creation link (A2/A4)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });

  it("links the assignment, points the offering at the host profile, and populates faculty_assignments", async () => {
    const f = await h.makeFaculty("Link Teacher");
    await h.approve(f.profileId, { shortForm: "LNK" });
    const id = await h.assign(f.profileId);
    const sc = await h.pg.query<{ course_offering_id: string }>(
      `select course_offering_id from fac_section_courses where id = $1`,
      [id],
    );
    assert.equal(sc.rows[0].course_offering_id, "o1");
    const host = await h.pg.query<{ id: string }>(
      `select id from faculty_profiles where user_id = $1`,
      [f.userId],
    );
    assert.equal(host.rows.length, 1);
    const offering = await h.pg.query<{ faculty_profile_id: string }>(
      `select faculty_profile_id from course_offerings where id = 'o1'`,
    );
    assert.equal(offering.rows[0].faculty_profile_id, host.rows[0].id);
    const fa = await h.pg.query<{
      faculty_profile_id: string;
      max_assignment_marks: string;
      max_attendance_marks: string;
      active: boolean;
    }>(`select * from faculty_assignments where course_offering_id = 'o1'`);
    assert.equal(fa.rows.length, 1);
    assert.equal(fa.rows[0].faculty_profile_id, host.rows[0].id);
    assert.equal(fa.rows[0].max_assignment_marks, "10.00");
    assert.equal(fa.rows[0].max_attendance_marks, "10.00");
    assert.equal(fa.rows[0].active, true);
  });

  it("fails with a clear error naming the missing offering and creates no assignment", async () => {
    const f = await h.makeFaculty("No Offering Teacher");
    await h.approve(f.profileId);
    const r = await h.call("POST", "/admin/assignments", "admin-1", {
      facultyProfileId: f.profileId,
      courseCode: "CSE-134",
      courseTitle: "Data Structures Lab",
      batchRef: "b60",
      batchLabel: "60",
      sectionRef: "s60a",
      sectionLabel: "A",
      maxAssignmentMarks: "10",
      maxProjectMarks: "15",
      maxOthersMarks: "5",
      maxAttendanceMarks: "10",
      schedules: [],
    });
    assert.equal(r.status, 400, JSON.stringify(r.json));
    assert.match(
      (r.json as { error: { message: string } }).error.message,
      /No course offering exists for CSE-134.*create the offering/i,
    );
    const count = await h.pg.query<{ n: number }>(
      `select count(*)::int as n from fac_section_courses`,
    );
    assert.equal(count.rows[0].n, 0);
  });

  it("fails when the explicit offering is for a different batch/section", async () => {
    const f = await h.makeFaculty("Mismatch Teacher");
    await h.approve(f.profileId);
    const r = await h.call("POST", "/admin/assignments", "admin-1", {
      facultyProfileId: f.profileId,
      courseCode: "CSE 421",
      courseTitle: "Artificial Intelligence",
      batchRef: "b60",
      batchLabel: "60",
      sectionRef: "s60b",
      sectionLabel: "B",
      maxAssignmentMarks: "10",
      maxProjectMarks: "15",
      maxOthersMarks: "5",
      maxAttendanceMarks: "10",
      schedules: [],
      courseOfferingId: "o1", // o1 is section A
    });
    assert.equal(r.status, 400, JSON.stringify(r.json));
  });
});

describe("explicit link / unlink (A2, D-5)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });

  /** A pre-2A section course row (unlinked), inserted directly. */
  async function seedUnlinked(facultyProfileId: string, courseCode = "CSE 421"): Promise<string> {
    const id = `sc-${Math.random().toString(36).slice(2, 10)}`;
    await h.pg.exec(
      `insert into fac_section_courses(id,faculty_profile_id,course_code,course_title,batch_ref,batch_label,section_ref,section_label,max_assignment_marks,max_project_marks,max_others_marks,max_attendance_marks,created_by,created_at,updated_at)
       values('${id}','${facultyProfileId}','${courseCode}','Artificial Intelligence','b60','60','s60a','A',10,15,5,10,'admin-1',now(),now())`,
    );
    return id;
  }

  it("links an unlinked row and unlinks it again, deactivating (not deleting) the assignment", async () => {
    const f = await h.makeFaculty("Manual Link Teacher");
    await h.approve(f.profileId, { shortForm: "MLT" });
    const scId = await seedUnlinked(f.profileId);
    const linked = await h.call("POST", `/admin/assignments/${scId}/link`, "admin-1", { courseOfferingId: "o1" });
    assert.equal(linked.status, 200, JSON.stringify(linked.json));
    assert.equal((linked.json as { courseOfferingId: string }).courseOfferingId, "o1");
    const fa = await h.pg.query<{ active: boolean }>(
      `select active from faculty_assignments where course_offering_id = 'o1'`,
    );
    assert.equal(fa.rows.length, 1);
    assert.equal(fa.rows[0].active, true);
    const unlinked = await h.call("POST", `/admin/assignments/${scId}/unlink`, "admin-1", {});
    assert.equal(unlinked.status, 200, JSON.stringify(unlinked.json));
    const sc = await h.pg.query<{ course_offering_id: string | null }>(
      `select course_offering_id from fac_section_courses where id = $1`,
      [scId],
    );
    assert.equal(sc.rows[0].course_offering_id, null);
    const faAfter = await h.pg.query<{ active: boolean }>(
      `select active from faculty_assignments where course_offering_id = 'o1'`,
    );
    assert.equal(faAfter.rows.length, 1, "assignment row is preserved, not deleted");
    assert.equal(faAfter.rows[0].active, false);
    const offering = await h.pg.query<{ faculty_profile_id: string | null }>(
      `select faculty_profile_id from course_offerings where id = 'o1'`,
    );
    assert.equal(offering.rows[0].faculty_profile_id, null);
  });

  it("refuses to re-link while an attendance session exists (D-5)", async () => {
    const f = await h.makeFaculty("Blocked Relink Teacher");
    await h.approve(f.profileId);
    const scId = await h.assign(f.profileId);
    await h.pg.exec(
      `insert into course_offerings(id,course_id,academic_session_id,batch_id,section_id)
       values('o9','c1','as2','b60','s60a')`,
    );
    await h.pg.exec(
      `insert into fac_attendance_sessions(id,section_course_id,session_date,status,created_by,created_at,updated_at)
       values('asess-1','${scId}','2026-12-07','HELD','admin-1',now(),now())`,
    );
    const r = await h.call("POST", `/admin/assignments/${scId}/link`, "admin-1", { courseOfferingId: "o9" });
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.match((r.json as { error: { message: string } }).error.message, /cannot be re-linked/i);
  });

  it("refuses to unlink while a marks sheet exists (D-5)", async () => {
    const f = await h.makeFaculty("Blocked Unlink Teacher");
    await h.approve(f.profileId);
    const scId = await h.assign(f.profileId);
    await h.pg.exec(
      `insert into fac_marks_sheets(id,section_course_id,status,created_at,updated_at)
       values('ms-1','${scId}','DRAFT',now(),now())`,
    );
    const r = await h.call("POST", `/admin/assignments/${scId}/unlink`, "admin-1", {});
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.match((r.json as { error: { message: string } }).error.message, /cannot be unlinked/i);
  });

  it("refuses to link an offering already claimed by another assignment", async () => {
    const f1 = await h.makeFaculty("First Teacher");
    await h.approve(f1.profileId);
    await h.assign(f1.profileId);
    const f2 = await h.makeFaculty("Second Teacher");
    await h.approve(f2.profileId);
    // Same offering, differently spelled code ("CSE-421" vs "CSE 421")
    // — the unique (course, batch, section) key allows the row, and
    // the link must still refuse the already-claimed offering.
    const scId = await seedUnlinked(f2.profileId, "CSE-421");
    const r = await h.call("POST", `/admin/assignments/${scId}/link`, "admin-1", { courseOfferingId: "o1" });
    assert.equal(r.status, 409, JSON.stringify(r.json));
  });

  it("CB-5: linking refuses a SUSPENDED faculty member and does not resurrect them host-side", async () => {
    const f = await h.makeFaculty("Suspended Link Teacher");
    await h.approve(f.profileId, { shortForm: "SLT" });
    const suspended = await h.call("POST", `/admin/faculty/${f.profileId}/suspend`, "admin-1", { reason: "Investigating a complaint" });
    assert.equal(suspended.status, 200, JSON.stringify(suspended.json));
    // The suspension mirrored host-side: host profile SUSPENDED and
    // any assignment deactivated. The link must not undo any of it.
    const hostBefore = await h.pg.query<{ approval_status: string; review_reason: string | null }>(
      `select approval_status, review_reason from faculty_profiles where user_id = $1`,
      [f.userId],
    );
    assert.equal(hostBefore.rows[0].approval_status, "SUSPENDED");
    assert.equal(hostBefore.rows[0].review_reason, "Investigating a complaint");
    const scId = await seedUnlinked(f.profileId);
    const r = await h.call("POST", `/admin/assignments/${scId}/link`, "admin-1", { courseOfferingId: "o1" });
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.match((r.json as { error: { message: string } }).error.message, /only be linked for approved faculty/i);
    // Host state unchanged: still SUSPENDED, reason intact, no
    // assignment created or reactivated, offering unpointed.
    const hostAfter = await h.pg.query<{ approval_status: string; review_reason: string | null }>(
      `select approval_status, review_reason from faculty_profiles where user_id = $1`,
      [f.userId],
    );
    assert.equal(hostAfter.rows[0].approval_status, "SUSPENDED");
    assert.equal(hostAfter.rows[0].review_reason, "Investigating a complaint");
    const fa = await h.pg.query<{ n: number }>(
      `select count(*)::int as n from faculty_assignments where course_offering_id = 'o1'`,
    );
    assert.equal(fa.rows[0].n, 0, "no assignment row may be created by a refused link");
    const offering = await h.pg.query<{ faculty_profile_id: string | null }>(
      `select faculty_profile_id from course_offerings where id = 'o1'`,
    );
    assert.equal(offering.rows[0].faculty_profile_id, null);
    const sc = await h.pg.query<{ course_offering_id: string | null }>(
      `select course_offering_id from fac_section_courses where id = $1`,
      [scId],
    );
    assert.equal(sc.rows[0].course_offering_id, null);
  });

  it("CB-5: linking refuses a PENDING faculty member (never approved)", async () => {
    const f = await h.makeFaculty("Pending Link Teacher");
    const scId = await seedUnlinked(f.profileId);
    const r = await h.call("POST", `/admin/assignments/${scId}/link`, "admin-1", { courseOfferingId: "o1" });
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.match((r.json as { error: { message: string } }).error.message, /only be linked for approved faculty/i);
  });
});

describe("host faculty_profiles on approval (A3)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });

  it("upserts the host row on approve: designation + mapped department + assigned short form", async () => {
    const f = await h.makeFaculty("Host Teacher");
    const approved = await h.approve(f.profileId, { shortForm: "HST" });
    assert.equal((approved.json as { hostProfileId: string | null }).hostProfileId !== null, true);
    assert.equal((approved.json as { departmentUnmapped: boolean }).departmentUnmapped, false);
    const rows = await h.pg.query<{
      user_id: string;
      designation: string;
      department_id: string | null;
      short_form: string | null;
      approval_status: string;
    }>(`select * from faculty_profiles where user_id = $1`, [f.userId]);
    assert.equal(rows.rows.length, 1);
    assert.equal(rows.rows[0].designation, "Lecturer");
    assert.equal(rows.rows[0].department_id, "d1");
    assert.equal(rows.rows[0].short_form, "HST");
    assert.equal(rows.rows[0].approval_status, "APPROVED");
  });

  it("leaves department_id NULL + flags unmapped when no department row matches", async () => {
    const f = await h.makeFaculty("Law Teacher", { department: "Law" });
    const approved = await h.approve(f.profileId);
    assert.equal((approved.json as { departmentUnmapped: boolean }).departmentUnmapped, true);
    const rows = await h.pg.query<{ department_id: string | null }>(
      `select department_id from faculty_profiles where user_id = $1`,
      [f.userId],
    );
    assert.equal(rows.rows.length, 1);
    assert.equal(rows.rows[0].department_id, null);
  });

  it("rejects an invalid short form and leaves the application PENDING", async () => {
    const f = await h.makeFaculty("Bad Shortform Teacher");
    const r = await h.call("POST", `/admin/faculty/${f.profileId}/approve`, "admin-1", { shortForm: "TOOLONG99" });
    assert.equal(r.status, 400, JSON.stringify(r.json));
    const prof = await h.pg.query<{ approval_status: string }>(
      `select approval_status from fac_faculty_profiles where id = $1`,
      [f.profileId],
    );
    assert.equal(prof.rows[0].approval_status, "PENDING");
    const host = await h.pg.query(`select id from faculty_profiles where user_id = $1`, [f.userId]);
    assert.equal(host.rows.length, 0);
  });

  it("duplicate short form does not block approval — it is flagged for the admin (owner directive 2026-12-12)", async () => {
    const f1 = await h.makeFaculty("First Shortform Teacher");
    await h.approve(f1.profileId, { shortForm: "SAS" });
    const f2 = await h.makeFaculty("Second Shortform Teacher");
    const r = await h.call("POST", `/admin/faculty/${f2.profileId}/approve`, "admin-1", { shortForm: "SAS" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(
      (r.json as { shortFormSharedBy?: number }).shortFormSharedBy,
      1,
      "approval response flags the duplicate holder",
    );
    // Both hold SAS; neither claims routine classes (sole-holder
    // guard, covered in routine-read.test.ts) until the admin edits
    // one. The faculty list flags both rows.
    const list = await h.call("GET", "/admin/faculty", "admin-1");
    assert.equal(list.status, 200, JSON.stringify(list.json));
    const rows = list.json as Array<{ id: string; shortForm: string | null; shortFormSharedBy: number }>;
    for (const f of [f1, f2]) {
      const row = rows.find((x) => x.id === f.profileId);
      assert.equal(row?.shortForm, "SAS");
      assert.equal(row?.shortFormSharedBy, 1, "list flags the duplicate");
    }
  });

  it("suspend mirrors the host status and deactivates assignments; reinstate mirrors back", async () => {
    const f = await h.makeFaculty("Suspend Teacher");
    await h.approve(f.profileId, { shortForm: "SUS" });
    const scId = await h.assign(f.profileId);
    const suspended = await h.call("POST", `/admin/faculty/${f.profileId}/suspend`, "admin-1", { reason: "Investigating a complaint" });
    assert.equal(suspended.status, 200, JSON.stringify(suspended.json));
    const host = await h.pg.query<{ approval_status: string }>(
      `select approval_status from faculty_profiles where user_id = $1`,
      [f.userId],
    );
    assert.equal(host.rows[0].approval_status, "SUSPENDED");
    const fa = await h.pg.query<{ active: boolean }>(
      `select active from faculty_assignments where course_offering_id = 'o1'`,
    );
    assert.equal(fa.rows[0].active, false);
    const sc = await h.pg.query<{ active: boolean }>(
      `select active from fac_section_courses where id = $1`,
      [scId],
    );
    assert.equal(sc.rows[0].active, false);
    const reinstated = await h.call("POST", `/admin/faculty/${f.profileId}/approve`, "admin-1", {});
    assert.equal(reinstated.status, 200, JSON.stringify(reinstated.json));
    const hostAfter = await h.pg.query<{ approval_status: string }>(
      `select approval_status from faculty_profiles where user_id = $1`,
      [f.userId],
    );
    assert.equal(hostAfter.rows[0].approval_status, "APPROVED");
    const faAfter = await h.pg.query<{ active: boolean }>(
      `select active from faculty_assignments where course_offering_id = 'o1'`,
    );
    assert.equal(faAfter.rows[0].active, true);
    const scAfter = await h.pg.query<{ active: boolean }>(
      `select active from fac_section_courses where id = $1`,
      [scId],
    );
    assert.equal(scAfter.rows[0].active, true);
  });

  it("reject creates no host row", async () => {
    const f = await h.makeFaculty("Rejected Teacher");
    const r = await h.call("POST", `/admin/faculty/${f.profileId}/reject`, "admin-1", { reason: "Incomplete credentials" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal((r.json as { hostProfileId: string | null }).hostProfileId, null);
    const host = await h.pg.query(`select id from faculty_profiles where user_id = $1`, [f.userId]);
    assert.equal(host.rows.length, 0);
  });
});

describe("faculty short form derived from name initials (owner directive 2026-12-12, supersedes Q-002)", () => {
  let h: Awaited<ReturnType<typeof makeHarness>>;
  beforeEach(async () => {
    h = await makeHarness();
  });

  async function hostShortForm(userId: string): Promise<string | null> {
    const rows = await h.pg.query<{ short_form: string | null }>(
      `select short_form from faculty_profiles where user_id = $1`,
      [userId],
    );
    return rows.rows[0]?.short_form ?? null;
  }

  it("approval without a short form lands the name-initials derivation", async () => {
    // Three-word name → three letters, matching the routine's
    // TAM/SAS style.
    const f = await h.makeFaculty("Sara Ahmed Siddiqui");
    await h.approve(f.profileId);
    assert.equal(await hostShortForm(f.userId), "SAS");
  });

  it("an admin-supplied short form is stored upper-cased; blank keeps the derived value", async () => {
    const f = await h.makeFaculty("Lowercase Teacher");
    await h.approve(f.profileId, { shortForm: "sas" });
    assert.equal(await hostShortForm(f.userId), "SAS");
    const g = await h.makeFaculty("Blank Teacher");
    await h.approve(g.profileId, { shortForm: "   " });
    assert.equal(await hostShortForm(g.userId), "BT");
  });

  it("re-approval without a short form preserves the admin-set Initial (never overwritten by the derived value)", async () => {
    const f = await h.makeFaculty("Preserve Teacher");
    await h.approve(f.profileId, { shortForm: "PRV" });
    assert.equal(await hostShortForm(f.userId), "PRV");
    const suspended = await h.call("POST", `/admin/faculty/${f.profileId}/suspend`, "admin-1", { reason: "Temporary" });
    assert.equal(suspended.status, 200, JSON.stringify(suspended.json));
    const reinstated = await h.call("POST", `/admin/faculty/${f.profileId}/approve`, "admin-1", {});
    assert.equal(reinstated.status, 200, JSON.stringify(reinstated.json));
    assert.equal(await hostShortForm(f.userId), "PRV");
  });
});
