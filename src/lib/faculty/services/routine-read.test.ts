/**
 * Faculty routine read tests (Phase 2C).
 *
 * `GET /faculty/routine` must return ONLY the caller's own assigned
 * classes from the CURRENT published routine version — resolved
 * server-side from the caller's host faculty profile OR their linked
 * offerings (0022). Proven here, against a throwaway PGlite with the
 * REAL faculty API (same harness shape as `linking.test.ts`):
 * - faculty A sees only A's classes (host-profile path + linked-
 *   offering path); faculty B sees only B's; the two responses are
 *   disjoint — there is no faculty/offering parameter to forge, the
 *   function takes only the authenticated principal;
 * - superseded-version entries never appear, and old versions stay
 *   queryable (the version row + its entries are still in the DB);
 * - entries carry `routineVersionId` (0026 when set, current-version
 *   fallback via the upload when NULL);
 * - an approved faculty member with nothing assigned gets an honest
 *   empty result, never another faculty member's classes;
 * - pending / suspended faculty and admins are refused (403).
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
  assign: (facultyProfileId: string, sectionRef: string, sectionLabel: string) => Promise<string>;
}

async function makeHarness(): Promise<Harness> {
  const { pg, sql } = await createTestPglite();
  const sqlProvider = () => Promise.resolve(sql);
  await pg.exec(
    `insert into departments(id,name,code) values('d1','Computer Science and Engineering','CSE');
     insert into programs(id,department_id,name,code) values('p1','d1','BSc CSE','BSC-CSE');
     insert into batches(id,program_id,batch_no,name) values('b60','p1',60,'60th');
     insert into sections(id,batch_id,name) values('s60a','b60','A'),('s60b','b60','B');
     insert into academic_sessions(id,name,term,year,status) values('as1','Autumn 2026','Autumn',2026,'active');
     insert into courses(id,code,title,short_form) values('c1','CSE-421','Artificial Intelligence','AI'),('c2','CSE-134','Data Structure Lab','DSP');
     insert into course_offerings(id,course_id,academic_session_id,batch_id,section_id)
       values('o-ai-a','c1','as1','b60','s60a'),
              ('o-ai-b','c1','as1','b60','s60b'),
              ('o-dsp-a','c2','as1','b60','s60a');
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
  const assign = async (facultyProfileId: string, sectionRef: string, sectionLabel: string) => {
    const r = await call("POST", "/admin/assignments", "admin-1", {
      facultyProfileId,
      courseCode: "CSE 421",
      courseTitle: "Artificial Intelligence",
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

interface RoutineEntryJson {
  id: string;
  dayOfWeek: number;
  startTime: string;
  room: string | null;
  courseCode: string | null;
  routineVersionId: string | null;
  versionNo: number | null;
  matchedVia: string;
}

async function seedRoutine(h: Harness, hostA: string, hostB: string): Promise<void> {
  await h.pg.exec(
    `insert into routine_uploads(id, uploaded_by, original_filename, storage_key, academic_session_id, status)
       values ('u-old','admin-1','old.pdf','k-old','as1','published'),
              ('u-cur','admin-1','cur.pdf','k-cur','as1','published');
     insert into routine_versions(id, academic_session_id, routine_upload_id, version_no, published_by, is_current)
       values ('v1','as1','u-old',1,'admin-1',false),
              ('v2','as1','u-cur',2,'admin-1',true);
     insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, faculty_profile_id, course_short_form_raw, faculty_short_form_raw, match_status, routine_version_id)
       values
       -- Superseded v1 entry: same class as e1, must NEVER appear.
       ('e-old','u-old','o-ai-a',0,'09:00','10:30','503','b60','s60a','${hostA}','AI','ALR','matched','v1'),
       -- A via host profile (Mon).
       ('e1','u-cur','o-ai-a',1,'09:00','10:30','503','b60','s60a','${hostA}','AI','ALR','matched','v2'),
       -- B via host profile (Mon).
       ('e2','u-cur','o-ai-b',1,'10:30','12:00','504','b60','s60b','${hostB}','AI','BOB','matched','v2'),
       -- A via LINKED OFFERING ONLY: no faculty_profile_id, routine_version_id NULL (fallback must resolve to v2).
       ('e3','u-cur','o-ai-a',2,'09:00','10:30','505','b60','s60a',NULL,'AI',NULL,'matched',NULL),
       -- B via host profile (Wed).
       ('e4','u-cur','o-ai-b',3,'09:00','10:30','506','b60','s60b','${hostB}','AI','BOB','matched','v2'),
       -- A via HOST PROFILE ONLY: no offering (Thu).
       ('e5','u-cur',NULL,4,'09:00','10:30','507','b60','s60a','${hostA}','AI','ALR','matched','v2'),
       -- B via host profile (Sun).
       ('e6','u-cur','o-ai-b',0,'13:30','15:00','508','b60','s60b','${hostB}','AI','BOB','matched','v2')`,
  );
}

async function hostIdFor(h: Harness, userId: string): Promise<string> {
  const rows = await h.pg.query<{ id: string }>(
    `select id from faculty_profiles where user_id = $1`,
    [userId],
  );
  assert.ok(rows.rows[0], `no host faculty_profiles row for ${userId}`);
  return rows.rows[0].id as string;
}

async function routineFor(h: Harness, userId: string) {
  const res = await h.call("GET", "/faculty/routine", userId);
  assert.equal(res.status, 200, `GET /faculty/routine failed: ${JSON.stringify(res.json)}`);
  return res.json as {
    hostFacultyProfileId: string | null;
    linkedOfferingIds: string[];
    versions: { id: string; versionNo: number }[];
    entries: RoutineEntryJson[];
  };
}

describe("GET /faculty/routine (Phase 2C)", () => {
  let h: Harness;
  let a: { profileId: string; userId: string };
  let b: { profileId: string; userId: string };
  let c: { profileId: string; userId: string };

  beforeEach(async () => {
    h = await makeHarness();
    a = await h.makeFaculty("Alice Routine");
    b = await h.makeFaculty("Bob Routine");
    c = await h.makeFaculty("Carol Routine");
    await h.approve(a.profileId, "ALR");
    await h.approve(b.profileId, "BOB");
    await h.approve(c.profileId, "CAR");
    await h.assign(a.profileId, "s60a", "A");
    await h.assign(b.profileId, "s60b", "B");
    // Carol is approved but has no assignment and no routine classes.
    await seedRoutine(h, await hostIdFor(h, a.userId), await hostIdFor(h, b.userId));
  });

  it("returns only the caller's own classes, from the current version, with the match path named", async () => {
    const mine = await routineFor(h, a.userId);
    assert.deepEqual(
      mine.entries.map((e) => e.id),
      ["e1", "e3", "e5"],
      "A must see exactly her three classes, in day/time order",
    );
    assert.equal(mine.versions.length, 1);
    assert.equal(mine.versions[0].versionNo, 2);
    assert.equal(mine.versions[0].id, "v2");
    const byId = new Map(mine.entries.map((e) => [e.id, e]));
    assert.equal(byId.get("e1")?.matchedVia, "host_profile");
    assert.equal(byId.get("e3")?.matchedVia, "linked_offering");
    assert.equal(byId.get("e5")?.matchedVia, "host_profile");
    // Version traceability: every entry carries the current version —
    // e3's NULL routine_version_id falls back via its upload.
    assert.ok(mine.entries.every((e) => e.routineVersionId === "v2"));
    assert.ok(mine.entries.every((e) => e.versionNo === 2));
    assert.equal(byId.get("e1")?.courseCode, "CSE-421");
    assert.equal(byId.get("e1")?.room, "503");
    assert.deepEqual(mine.linkedOfferingIds, ["o-ai-a"]);
  });

  it("a second faculty member sees only their own classes — the two responses are disjoint", async () => {
    const mineA = await routineFor(h, a.userId);
    const mineB = await routineFor(h, b.userId);
    assert.deepEqual(
      mineB.entries.map((e) => e.id),
      ["e6", "e2", "e4"],
      "B must see exactly his three classes, in day/time order",
    );
    assert.deepEqual(mineB.linkedOfferingIds, ["o-ai-b"]);
    const idsA = new Set(mineA.entries.map((e) => e.id));
    const idsB = new Set(mineB.entries.map((e) => e.id));
    assert.equal([...idsA].filter((id) => idsB.has(id)).length, 0, "no class may appear in both responses");
    assert.ok(!idsB.has("e-old"), "the superseded v1 entry must not appear for B either");
    assert.ok(!idsA.has("e-old"), "the superseded v1 entry must not appear for A");
  });

  it("the superseded version stays queryable (history is kept, not overwritten)", async () => {
    const versions = await h.pg.query<{ id: string; version_no: number; is_current: boolean }>(
      `select id, version_no, is_current from routine_versions order by version_no`,
    );
    assert.deepEqual(
      versions.rows.map((v) => [v.id, v.version_no, v.is_current]),
      [
        ["v1", 1, false],
        ["v2", 2, true],
      ],
    );
    const old = await h.pg.query<{ routine_version_id: string }>(
      `select routine_version_id from routine_entries where id = 'e-old'`,
    );
    assert.equal(old.rows[0].routine_version_id, "v1");
  });

  it("an approved faculty member with nothing assigned gets an honest empty result", async () => {
    const mine = await routineFor(h, c.userId);
    assert.deepEqual(mine.entries, []);
    assert.deepEqual(mine.linkedOfferingIds, []);
    assert.ok(mine.hostFacultyProfileId, "Carol still has a host profile — just no classes");
  });

  it("refuses a pending faculty member, a suspended faculty member, and an admin (403)", async () => {
    const pending = await h.makeFaculty("Paul Pending");
    const denied = await h.call("GET", "/faculty/routine", pending.userId);
    assert.equal(denied.status, 403);

    const susp = await h.call("POST", `/admin/faculty/${a.profileId}/suspend`, "admin-1", {
      reason: "Test suspension",
    });
    assert.equal(susp.status, 200, `suspend failed: ${JSON.stringify(susp.json)}`);
    const suspended = await h.call("GET", "/faculty/routine", a.userId);
    assert.equal(suspended.status, 403);

    const admin = await h.call("GET", "/faculty/routine", "admin-1");
    assert.equal(admin.status, 403);

    const anon = await h.call("GET", "/faculty/routine", null);
    assert.equal(anon.status, 401);
  });
});
