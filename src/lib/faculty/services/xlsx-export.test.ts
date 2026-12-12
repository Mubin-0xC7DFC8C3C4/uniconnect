/**
 * Faculty `.xlsx` export tests (Phase 2E).
 *
 * `GET /faculty/sections/:id/attendance.xlsx` and
 * `GET /faculty/sections/:id/results.xlsx` must return real workbooks
 * generated from the LATEST persisted records, proven here against a
 * throwaway PGlite with the REAL faculty API (same harness shape as
 * `result-summary.test.ts`), with workbooks read back with
 * `read-excel-file` (dev-only):
 * - workbook structure: sheets, headers, row counts match the DB
 *   fixtures; attendance detail rows match the saved records, the
 *   summary sheet matches the history view's totals;
 * - authorization: forged id 404, another faculty's course 403,
 *   pending/suspended 403, student 403, anonymous 401 — on BOTH
 *   endpoints;
 * - formula injection: student names / course titles starting with
 *   `=`, `+`, `@`, TAB are neutralized (leading `'`) in the stored
 *   cells — verified by reading the workbook back;
 * - safe filenames: no path traversal, ASCII-only;
 * - no cross-Section / cross-faculty leakage: two faculties, disjoint
 *   data, each workbook contains only its own rows;
 * - download reflects the LATEST records: save -> update -> download
 *   shows the updated values;
 * - correct MIME type + Content-Disposition: proven at the real
 *   mount (`createFacultyMount`), not just the router response.
 *
 * All data is synthetic (*.e2e-test.example). No production data.
 * Student names starting with `=` / `+` / `@` / TAB are deliberate
 * formula-injection fixtures, not real names.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createTestPglite } from "../../test-pglite.ts";
import type { PGlite } from "@electric-sql/pglite";
import readXlsxFile from "read-excel-file/node";
import { createFacultyApi } from "../api/router.ts";
import type { ApiResponse } from "../api/router.ts";
import { createFacultyMount } from "../mount.server.ts";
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
import { neutralizeFormulaValue, csvCell } from "./csv.ts";
import {
  XLSX_MIME_TYPE,
  attendanceFilename,
  buildAttendanceWorkbook,
  buildResultsWorkbook,
  resultsFilename,
  safeFilenamePart,
  sanitizeSheetName,
  uniqueSheetName,
} from "./xlsx.ts";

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
       ('c238','CSE-238','=SUM(A1:A2)','MPL','1.5');
     insert into course_offerings(id,course_id,academic_session_id,batch_id,section_id,semester_id)
       values('o-134-a','c134','as1','b60','s60a','sem1'),
              ('o-238-a','c238','as1','b60','s60a','sem1'),
              ('o-134-b','c134','as1','b60','s60b','sem1');
     insert into "user"(id,name,email,"emailVerified") values
       ('admin-1','Test Admin','admin@e2e-test.example',true),
       ('stu-a','Formula Eq','a@e2e-test.example',true),
       ('stu-b','Formula Plus','b@e2e-test.example',true),
       ('stu-c','Formula At','c@e2e-test.example',true),
       ('stu-d','Formula Tab','d@e2e-test.example',true),
       ('stu-e','Normal Name','e@e2e-test.example',true),
       ('stu-f','Plain Person','f@e2e-test.example',true),
       ('stu-g','Another Person','g@e2e-test.example',true);
     insert into admin_roles(user_id,role) values('admin-1','platform_admin');
     insert into student_profiles(user_id,full_name,phone,personal_email,student_id)
       values ('stu-a','=2+2','01000000001','a@e2e-test.example','232-115-001'),
              ('stu-b','+44123','01000000002','b@e2e-test.example','232-115-002'),
              ('stu-c','@admin','01000000003','c@e2e-test.example','232-115-003'),
              ('stu-d',E'\t=cmd(1)','01000000004','d@e2e-test.example','232-115-004'),
              ('stu-e','Normal Name','01000000005','e@e2e-test.example','232-115-005'),
              ('stu-f','Plain Person','01000000006','f@e2e-test.example','232-115-006'),
              ('stu-g','Another Person','01000000007','g@e2e-test.example','232-115-007');
     insert into enrollments(id,student_user_id,course_offering_id,batch_id,section_id,status)
       values ('e-a134','stu-a','o-134-a','b60','s60a','enrolled'),
              ('e-b134','stu-b','o-134-a','b60','s60a','enrolled'),
              ('e-d134','stu-d','o-134-a','b60','s60a','enrolled'),
              ('e-f238','stu-f','o-238-a','b60','s60a','enrolled'),
              ('e-g238','stu-g','o-238-a','b60','s60a','enrolled'),
              ('e-c134','stu-c','o-134-b','b60','s60b','enrolled'),
              ('e-e134','stu-e','o-134-b','b60','s60b','enrolled')`,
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

async function seedResults(h: Harness): Promise<void> {
  await h.pg.exec(
    `insert into result_uploads(id, uploaded_by, original_filename, storage_key, academic_session_id, semester_id, status)
       values ('u1','admin-1','results.pdf','k-u1','as1','sem1','published');
     insert into result_publications(id, academic_session_id, semester_id, result_upload_id, published_by, is_current)
       values ('pub1','as1','sem1','u1','admin-1',true);
     insert into result_records(id, result_upload_id, student_user_id, student_id_raw, course_id, course_code_raw, letter_grade, grade_point, status, semester_id, academic_session_id, attempt_no, match_status, is_published, published_at)
       values
       ('rr-a134','u1','stu-a','232-115-001','c134','CSE-134','A-','3.5','regular','sem1','as1',1,'matched',true,now()),
       -- Student B, CSE-134: attempt 1 F*(R), attempt 2 F*(S). Latest wins: counts ONCE, as F*(S).
       ('rr-b134-1','u1','stu-b','232-115-002','c134','CSE-134','F','0','retake','sem1','as1',1,'matched',true,now()),
       ('rr-b134-2','u1','stu-b','232-115-002','c134','CSE-134','F','0','supplementary','sem1','as1',2,'matched',true,now()),
       ('rr-d134','u1','stu-d','232-115-004','c134','CSE-134','B+','3.25','regular','sem1','as1',1,'matched',true,now()),
       ('rr-f238','u1','stu-f','232-115-006','c238','CSE-238','B+','3.25','regular','sem1','as1',1,'matched',true,now()),
       ('rr-g238','u1','stu-g','232-115-007','c238','CSE-238','A','3.75','regular','sem1','as1',1,'matched',true,now()),
       -- Section B: C's A+ and E's C count for B only.
       ('rr-c134','u1','stu-c','232-115-003','c134','CSE-134','A+','4','regular','sem1','as1',1,'matched',true,now()),
       ('rr-e134','u1','stu-e','232-115-005','c134','CSE-134','C','2.25','regular','sem1','as1',1,'matched',true,now()),
       -- Published but NOT enrolled in the offering: must count for nobody.
       ('rr-a238','u1','stu-a','232-115-001','c238','CSE-238','A','3.75','regular','sem1','as1',1,'matched',true,now()),
       -- Unpublished: must never count.
       ('rr-f238-unpub','u1','stu-f','232-115-006','c238','CSE-238','C','2.25','regular','sem1','as1',2,'matched',false,null)`,
  );
}

/** The section-A roster is batch+section-wide (2B/D-2): every student enrolled in ANY offering of 60/A. */
const SECTION_A_ROSTER = ["stu-a", "stu-b", "stu-d", "stu-f", "stu-g"];

async function saveAttendance(
  h: Harness,
  userId: string,
  courseId: string,
  statuses: Record<string, "PRESENT" | "ABSENT">,
): Promise<void> {
  const res = await h.call("PUT", `/faculty/sections/${courseId}/attendance`, userId, {
    date: "2026-12-07",
    records: SECTION_A_ROSTER.map((ref) => ({ studentRef: ref, status: statuses[ref] ?? "ABSENT" })),
  });
  assert.equal(res.status, 200, `save attendance failed: ${JSON.stringify(res.json)}`);
}

async function downloadXlsx(h: Harness, path: string, userId: string | null) {
  const res = await h.call("GET", path, userId);
  assert.equal(res.status, 200, `GET ${path} failed: ${JSON.stringify(res.json)}`);
  assert.ok(res.xlsx, `GET ${path} returned no xlsx payload`);
  assert.ok(res.xlsx.buffer.length > 0, "xlsx buffer is empty");
  assert.equal(res.xlsx.buffer.subarray(0, 2).toString("latin1"), "PK", "xlsx buffer is not a ZIP (PK magic missing)");
  return res.xlsx;
}

type SheetMap = Map<string, unknown[][]>;

async function readWorkbook(buffer: Buffer): Promise<SheetMap> {
  const sheets = await readXlsxFile(buffer);
  return new Map(sheets.map((s) => [s.sheet, s.data as unknown[][]]));
}

describe("GET /faculty/sections/:id/attendance.xlsx (Phase 2E)", () => {
  let h: Harness;
  let a: { profileId: string; userId: string };
  let b: { profileId: string; userId: string };
  let courseA134: string;
  let courseB134: string;

  beforeEach(async () => {
    h = await makeHarness();
    a = await h.makeFaculty("Alice Export");
    b = await h.makeFaculty("Bob Export");
    await h.approve(a.profileId, "ALE");
    await h.approve(b.profileId, "BOB");
    courseA134 = await h.assign(a.profileId, "CSE-134", "Data Structure Lab", "s60a", "A");
    await h.assign(a.profileId, "CSE-238", "=SUM(A1:A2)", "s60a", "A");
    courseB134 = await h.assign(b.profileId, "CSE-134", "Data Structure Lab", "s60b", "B");
    await seedResults(h);
    await saveAttendance(h, a.userId, courseA134, {
      "stu-a": "PRESENT",
      "stu-b": "ABSENT",
      "stu-d": "PRESENT",
      "stu-f": "PRESENT",
      "stu-g": "ABSENT",
    });
    // B's class: section B roster is stu-c + stu-e only.
    const resB = await h.call("PUT", `/faculty/sections/${courseB134}/attendance`, b.userId, {
      date: "2026-12-07",
      records: [
        { studentRef: "stu-c", status: "PRESENT" },
        { studentRef: "stu-e", status: "ABSENT" },
      ],
    });
    assert.equal(resB.status, 200, `B save attendance failed: ${JSON.stringify(resB.json)}`);
  });

  it("returns a workbook whose sheets, headers and rows match the saved records", async () => {
    const file = await downloadXlsx(h, `/faculty/sections/${courseA134}/attendance.xlsx`, a.userId);
    assert.match(file.filename, /^attendance-CSE-134-60-A-\d{4}-\d{2}-\d{2}\.xlsx$/);
    const wb = await readWorkbook(file.buffer);
    assert.deepEqual([...wb.keys()], ["Attendance", "Summary"]);
    const detail = wb.get("Attendance")!;
    assert.deepEqual(detail[0], ["Date", "Student Name", "Student ID", "Present/Absent"]);
    assert.equal(detail.length, 1 + 5, "one row per roster student");
    const byId = new Map(detail.slice(1).map((r) => [String(r[2]), r]));
    assert.deepEqual(byId.get("232-115-001"), ["2026-12-07", "'=2+2", "232-115-001", "Present"]);
    assert.deepEqual(byId.get("232-115-002"), ["2026-12-07", "+44123", "232-115-002", "Absent"]);
    assert.deepEqual(byId.get("232-115-004"), ["2026-12-07", "'\t=cmd(1)", "232-115-004", "Present"]);
    assert.deepEqual(byId.get("232-115-006"), ["2026-12-07", "Plain Person", "232-115-006", "Present"]);
    assert.deepEqual(byId.get("232-115-007"), ["2026-12-07", "Another Person", "232-115-007", "Absent"]);
    const summary = wb.get("Summary")!;
    assert.deepEqual(summary[0], ["Date", "Status", "Total", "Attended", "Not attended", "%"]);
    assert.deepEqual(summary[1], ["2026-12-07", "Held", 5, 3, 2, "60.00%"]);
    assert.deepEqual(summary[2], ["All sessions", null, 5, 3, 2, "60.00%"]);
    // The summary totals agree with the history endpoint.
    const hist = await h.call("GET", `/faculty/sections/${courseA134}/attendance/history`, a.userId);
    assert.equal(hist.status, 200);
    const sessions = (hist.json as { sessions: { total: number; attended: number; notAttended: number; percentage: string }[] }).sessions;
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].total, 5);
    assert.equal(sessions[0].attended, 3);
    assert.equal(sessions[0].percentage, "60.00");
  });

  it("reflects the LATEST records after a correction (save -> update -> download)", async () => {
    await saveAttendance(h, a.userId, courseA134, {
      "stu-a": "ABSENT",
      "stu-b": "PRESENT",
      "stu-d": "ABSENT",
      "stu-f": "ABSENT",
      "stu-g": "PRESENT",
    });
    const file = await downloadXlsx(h, `/faculty/sections/${courseA134}/attendance.xlsx`, a.userId);
    const wb = await readWorkbook(file.buffer);
    const detail = wb.get("Attendance")!;
    const byId = new Map(detail.slice(1).map((r) => [String(r[2]), r]));
    assert.equal(byId.get("232-115-001")?.[3], "Absent");
    assert.equal(byId.get("232-115-002")?.[3], "Present");
    const summary = wb.get("Summary")!;
    assert.deepEqual(summary[1], ["2026-12-07", "Held", 5, 2, 3, "40.00%"]);
  });

  it("contains only the caller's own section — no cross-faculty leakage", async () => {
    const file = await downloadXlsx(h, `/faculty/sections/${courseB134}/attendance.xlsx`, b.userId);
    const wb = await readWorkbook(file.buffer);
    const detail = wb.get("Attendance")!;
    assert.equal(detail.length, 1 + 2, "B's class has exactly 2 students");
    const flat = JSON.stringify([...wb.values()]);
    assert.ok(!flat.includes("232-115-001"), "section-A student ID leaked into B's workbook");
    assert.ok(!flat.includes("=2+2"), "section-A student name leaked into B's workbook");
    const byId = new Map(detail.slice(1).map((r) => [String(r[2]), r]));
    assert.deepEqual(byId.get("232-115-003"), ["2026-12-07", "'@admin", "232-115-003", "Present"]);
    assert.deepEqual(byId.get("232-115-005"), ["2026-12-07", "Normal Name", "232-115-005", "Absent"]);
  });

  it("refuses forged ids, other faculty, pending/suspended faculty, students and anonymous callers", async () => {
    const forged = await h.call("GET", "/faculty/sections/does-not-exist/attendance.xlsx", a.userId);
    assert.equal(forged.status, 404);
    const other = await h.call("GET", `/faculty/sections/${courseB134}/attendance.xlsx`, a.userId);
    assert.equal(other.status, 403);
    const pending = await h.makeFaculty("Paul Pending");
    const deniedPending = await h.call("GET", `/faculty/sections/${courseA134}/attendance.xlsx`, pending.userId);
    assert.equal(deniedPending.status, 403);
    const susp = await h.call("POST", `/admin/faculty/${a.profileId}/suspend`, "admin-1", { reason: "Test suspension" });
    assert.equal(susp.status, 200);
    const deniedSuspended = await h.call("GET", `/faculty/sections/${courseA134}/attendance.xlsx`, a.userId);
    assert.equal(deniedSuspended.status, 403);
    h.auth.set("stu-a", "STUDENT", "a@e2e-test.example");
    const student = await h.call("GET", `/faculty/sections/${courseA134}/attendance.xlsx`, "stu-a");
    assert.equal(student.status, 403);
    const anon = await h.call("GET", `/faculty/sections/${courseA134}/attendance.xlsx`, null);
    assert.equal(anon.status, 401);
  });
});

describe("GET /faculty/sections/:id/results.xlsx (Phase 2E)", () => {
  let h: Harness;
  let a: { profileId: string; userId: string };
  let b: { profileId: string; userId: string };
  let courseA134: string;
  let courseB134: string;

  beforeEach(async () => {
    h = await makeHarness();
    a = await h.makeFaculty("Alice Export");
    b = await h.makeFaculty("Bob Export");
    await h.approve(a.profileId, "ALE");
    await h.approve(b.profileId, "BOB");
    courseA134 = await h.assign(a.profileId, "CSE-134", "Data Structure Lab", "s60a", "A");
    await h.assign(a.profileId, "CSE-238", "=SUM(A1:A2)", "s60a", "A");
    courseB134 = await h.assign(b.profileId, "CSE-134", "Data Structure Lab", "s60b", "B");
    await seedResults(h);
  });

  it("returns one sheet per course, aggregate-only, matching the summary endpoint", async () => {
    const file = await downloadXlsx(h, `/faculty/sections/${courseA134}/results.xlsx`, a.userId);
    assert.match(file.filename, /^results-60-A-\d{4}-\d{2}-\d{2}\.xlsx$/);
    const wb = await readWorkbook(file.buffer);
    assert.deepEqual([...wb.keys()], ["CSE-134", "CSE-238"]);
    const flat = JSON.stringify([...wb.values()]);
    assert.ok(!flat.includes("232-115-"), "a student ID leaked into the aggregate workbook");
    for (const name of ["Plain Person", "Another Person", "Normal Name"]) {
      assert.ok(!flat.includes(name), `a student name (${name}) leaked into the aggregate workbook`);
    }
    const s134 = wb.get("CSE-134")!;
    assert.equal(s134[0][0], "Course Code");
    assert.deepEqual(s134[1].slice(0, 9), ["CSE-134", "Data Structure Lab", "60", "A", "3rd year 1st term", "Spring 2026", 3, 2, 1]);
    // Distribution columns: A+ A A- B+ B B- C+ C D F*(R) F*(S) F
    assert.deepEqual(s134[1].slice(9), [0, 0, 1, 1, 0, 0, 0, 0, 0, 0, 1, 0]);
    const s238 = wb.get("CSE-238")!;
    assert.deepEqual(s238[1].slice(0, 9), ["CSE-238", "'=SUM(A1:A2)", "60", "A", "3rd year 1st term", "Spring 2026", 2, 2, 0]);
    assert.deepEqual(s238[1].slice(9), [0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
    // The workbook agrees with GET /faculty/results.
    const res = await h.call("GET", "/faculty/results", a.userId);
    assert.equal(res.status, 200);
    const summaries = (res.json as { summaries: { courseCode: string; totalStudents: number }[] }).summaries;
    assert.deepEqual(
      summaries.map((s) => [s.courseCode, s.totalStudents]),
      [["CSE-134", 3], ["CSE-238", 2]],
    );
  });

  it("shows passed/failed numbers once the grading policy is configured", async () => {
    await h.pg.exec(
      `insert into academic_policies(key, value) values
         ('grading_scale', '{"scale": [{"grade": "A+", "point": 4}, {"grade": "A", "point": 3.75}, {"grade": "A-", "point": 3.5}, {"grade": "B+", "point": 3.25}, {"grade": "B", "point": 3}, {"grade": "F", "point": 0}], "passing_grades": ["A+", "A", "A-", "B+", "B"], "retake": "latest", "max_point": 4}'::jsonb),
         ('pass_mark', '{"minimum_grade": "D"}'::jsonb),
         ('retake_policy', '{"mode": "latest"}'::jsonb)
       on conflict (key) do update set value = excluded.value`,
    );
    const file = await downloadXlsx(h, `/faculty/sections/${courseA134}/results.xlsx`, a.userId);
    const wb = await readWorkbook(file.buffer);
    assert.deepEqual(wb.get("CSE-134")![1].slice(6, 9), [3, 2, 1]);
    assert.deepEqual(wb.get("CSE-238")![1].slice(6, 9), [2, 2, 0]);
  });

  it("contains only the caller's own section — B sees one sheet, section B only", async () => {
    const file = await downloadXlsx(h, `/faculty/sections/${courseB134}/results.xlsx`, b.userId);
    const wb = await readWorkbook(file.buffer);
    assert.deepEqual([...wb.keys()], ["CSE-134"]);
    assert.deepEqual(wb.get("CSE-134")![1].slice(0, 9), ["CSE-134", "Data Structure Lab", "60", "B", "3rd year 1st term", "Spring 2026", 2, 2, 0]);
    assert.deepEqual(wb.get("CSE-134")![1].slice(9), [1, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0]);
  });

  it("refuses forged ids, other faculty, pending/suspended faculty, students and anonymous callers", async () => {
    const forged = await h.call("GET", "/faculty/sections/does-not-exist/results.xlsx", a.userId);
    assert.equal(forged.status, 404);
    const other = await h.call("GET", `/faculty/sections/${courseB134}/results.xlsx`, a.userId);
    assert.equal(other.status, 403);
    const pending = await h.makeFaculty("Paul Pending");
    const deniedPending = await h.call("GET", `/faculty/sections/${courseA134}/results.xlsx`, pending.userId);
    assert.equal(deniedPending.status, 403);
    const susp = await h.call("POST", `/admin/faculty/${a.profileId}/suspend`, "admin-1", { reason: "Test suspension" });
    assert.equal(susp.status, 200);
    const deniedSuspended = await h.call("GET", `/faculty/sections/${courseA134}/results.xlsx`, a.userId);
    assert.equal(deniedSuspended.status, 403);
    h.auth.set("stu-a", "STUDENT", "a@e2e-test.example");
    const student = await h.call("GET", `/faculty/sections/${courseA134}/results.xlsx`, "stu-a");
    assert.equal(student.status, 403);
    const anon = await h.call("GET", `/faculty/sections/${courseA134}/results.xlsx`, null);
    assert.equal(anon.status, 401);
  });
});

describe("xlsx helpers (Phase 2E)", () => {
  it("neutralizes formula-like values and leaves plain numbers alone (CSV rule reused)", () => {
    // Every brief-required value, plus the audit's proven bypasses.
    // Plain numbers stay unquoted — symmetrically for `+` and `-`
    // (P-9: `-5` was exempt but `+3.2` was quoted; both are numbers).
    for (const v of [
      "=1+1",
      "+1+1",
      "-1+1",
      "@SUM(A1:A2)",
      "=2+2",
      "@admin",
      "\t=cmd(1)",
      "\r\n=cmd",
      "-cmd",
      "=SUM(A1:A2)",
      "=2+5+cmd|' /C calc'!A0",
      // P-9 whitespace/control-character bypasses: the trigger
      // character is NOT at position zero.
      " =2+2",
      "  @SUM(A1:A2)",
      " \t=cmd(1)",
      "\t=cmd",
      "\r=cmd",
      "\n=cmd",
      "\x0b=cmd",
      "\x0c=cmd",
      "\u00A0=cmd",
      "|2+2",
      "%2+2",
    ]) {
      assert.equal(neutralizeFormulaValue(v), `'${v}`, JSON.stringify(v));
    }
    for (const v of ["-5", "+3.2", "+44123", "42", "3.14", "Normal Name", "232-115-001", ""]) {
      assert.equal(neutralizeFormulaValue(v), v, JSON.stringify(v));
    }
    // Ordinary names beginning with spaces are preserved verbatim —
    // only the trigger check looks past the leading whitespace.
    assert.equal(neutralizeFormulaValue(" John Doe"), " John Doe");
    assert.equal(neutralizeFormulaValue("  Jane"), "  Jane");
    assert.equal(neutralizeFormulaValue(" -5"), " -5");
    assert.equal(neutralizeFormulaValue(" +3.2"), " +3.2");
    // Unicode and Bangla text is untouched.
    assert.equal(neutralizeFormulaValue("তাহমিদ আনোয়ার মুবিন"), "তাহমিদ আনোয়ার মুবিন");
    assert.equal(neutralizeFormulaValue("Béatrice"), "Béatrice");
    // The CSV exporter still applies the same rule, and quoting alone
    // is never the protection: the quote is added BEFORE quoting.
    assert.equal(csvCell("=2+2"), "'=2+2");
    assert.equal(csvCell(" =2+2"), "' =2+2");
    assert.equal(csvCell("\n=cmd"), "\"'\n=cmd\"");
    assert.equal(csvCell("-5"), "-5");
    assert.equal(csvCell("+3.2"), "+3.2");
    assert.equal(csvCell("plain"), "plain");
    assert.equal(csvCell(null), "");
    assert.equal(csvCell(undefined), "");
    assert.equal(csvCell(""), "");
    assert.equal(csvCell("a,b"), '"a,b"');
    assert.equal(csvCell('say "hi"'), '"say ""hi"""');
    assert.equal(csvCell("=2+2,3"), "\"'=2+2,3\"");
  });

  it("safe filenames: no traversal, ASCII-only, no empty components", () => {
    assert.equal(safeFilenamePart("../../etc/passwd"), "etc-passwd");
    assert.equal(safeFilenamePart("CSE-134"), "CSE-134");
    assert.equal(safeFilenamePart("Béatrice (A)"), "B-atrice-A");
    assert.equal(safeFilenamePart(""), "course");
    assert.equal(safeFilenamePart("a/b\\c:d"), "a-b-c-d");
    assert.match(attendanceFilename("CSE-134", "60", "A", "2026-12-08"), /^attendance-CSE-134-60-A-2026-12-08\.xlsx$/);
    assert.match(resultsFilename("60", "A", "2026-12-08"), /^results-60-A-2026-12-08\.xlsx$/);
    assert.ok(!/[^\x00-\x7F]/.test(attendanceFilename("CSE-134", "60", "A", "2026-12-08")));
    assert.ok(!attendanceFilename("../../x", "60", "A", "2026-12-08").includes("/"));
  });

  it("sheet names: illegal characters stripped, capped at 31 chars", () => {
    assert.equal(sanitizeSheetName("CSE-134"), "CSE-134");
    assert.equal(sanitizeSheetName("A/B:C*D?E[F]G"), "A-B-C-D-E-F-G");
    assert.equal(sanitizeSheetName("x".repeat(40)), "x".repeat(31));
    assert.equal(sanitizeSheetName(""), "Course");
  });

  it("sheet names: leading/trailing apostrophes stripped, never empty, never over 31 chars (P-9)", () => {
    assert.equal(sanitizeSheetName("'CSE-134'"), "CSE-134");
    assert.equal(sanitizeSheetName("'''CSE-134'''"), "CSE-134");
    assert.equal(sanitizeSheetName("'"), "Course");
    assert.equal(sanitizeSheetName("'''"), "Course");
    assert.equal(sanitizeSheetName("  'CSE-134'  "), "CSE-134");
    // Truncation must not leave a trailing apostrophe or space behind.
    assert.equal(sanitizeSheetName("a".repeat(30) + "'b".repeat(10)), "a".repeat(30));
    assert.equal(sanitizeSheetName("a".repeat(30) + " b".repeat(10)), "a".repeat(30));
    // A name that is only apostrophes/spaces/illegal chars falls back.
    assert.equal(sanitizeSheetName("   "), "Course");
    assert.equal(sanitizeSheetName("[]:*?/\\"), "-------");
    for (const name of [
      sanitizeSheetName("'CSE-134'"),
      sanitizeSheetName("x".repeat(40)),
      sanitizeSheetName(""),
      sanitizeSheetName("A/B:C*D?E[F]G"),
    ]) {
      assert.ok(name.length >= 1 && name.length <= 31, name);
      assert.ok(!name.startsWith("'") && !name.endsWith("'"), name);
      for (const ch of ["[", "]", ":", "*", "?", "/", "\\"]) assert.ok(!name.includes(ch), name);
    }
  });

  it("sheet-name dedup: deterministic, case-insensitive, always within 31 chars (P-9)", () => {
    const used = new Set<string>();
    assert.equal(uniqueSheetName("CSE-134", used), "CSE-134");
    assert.equal(uniqueSheetName("CSE-134", used), "CSE-134 (2)");
    assert.equal(uniqueSheetName("cse-134", used), "cse-134 (3)");
    assert.equal(uniqueSheetName("CSE-134 (2)", used), "CSE-134 (2) (2)");
    // Long base: the suffixed name must stay within 31 chars.
    const longBase = "A".repeat(31);
    const usedLong = new Set<string>();
    assert.equal(uniqueSheetName(longBase, usedLong), "A".repeat(31));
    assert.equal(uniqueSheetName(longBase, usedLong), `${"A".repeat(27)} (2)`);
    assert.equal(uniqueSheetName(longBase, usedLong), `${"A".repeat(27)} (3)`);
    // Suffix grows past 9: still 31 chars, never 32/33 (the old bug).
    const usedMany = new Set<string>();
    const first = uniqueSheetName(longBase, usedMany);
    assert.equal(first.length, 31);
    for (let i = 2; i <= 12; i += 1) {
      const name = uniqueSheetName(longBase, usedMany);
      assert.equal(name.length, 31, name);
      const expectedAs = i < 10 ? 27 : 26;
      assert.equal(name, `${"A".repeat(expectedAs)} (${i})`, name);
    }
    // Deterministic: the same sequence of calls reproduces the same names.
    const replay = new Set<string>();
    assert.equal(uniqueSheetName("CSE-134", replay), "CSE-134");
    assert.equal(uniqueSheetName("CSE-134", replay), "CSE-134 (2)");
    assert.equal(uniqueSheetName("cse-134", replay), "cse-134 (3)");
    // A truncated name that would end with an apostrophe is re-sanitized.
    const apostropheBase = `${"B".repeat(27)}'${"C".repeat(10)}`;
    const usedApos = new Set<string>();
    assert.equal(uniqueSheetName(sanitizeSheetName(apostropheBase), usedApos), `${"B".repeat(27)}'${"C".repeat(3)}`);
    const second = uniqueSheetName(sanitizeSheetName(apostropheBase), usedApos);
    assert.ok(second.length <= 31, second);
    assert.ok(!second.endsWith("'"), second);
  });

  it("results workbook: colliding course codes/titles never fail the export (P-9)", async () => {
    const summaries = [
      { courseCode: "CSE-134", courseTitle: "Data Structure Lab" },
      { courseCode: "cse-134", courseTitle: "Data Structure Lab" },
      { courseCode: "'CSE-134'", courseTitle: "Quoted Code" },
      { courseCode: "A".repeat(40), courseTitle: "Very Long Course Code" },
      { courseCode: "A".repeat(40), courseTitle: "Very Long Course Code" },
      { courseCode: "", courseTitle: "" },
      { courseCode: null, courseTitle: null },
      { courseCode: "CSE-238", courseTitle: "Microprocessor and Interfacing, Lab" },
    ].map((c, i) => ({
      courseCode: c.courseCode,
      courseTitle: c.courseTitle,
      batchNo: 60,
      section: "A",
      semesterName: "3rd year 1st term",
      sessionName: "Spring 2026",
      totalStudents: 1 + i,
      passed: null,
      failed: null,
      distribution: { "A+": 0, A: 0, "A-": 0, "B+": 0, B: 0, "B-": 0, "C+": 0, C: 0, D: 0, "F*(R)": 0, "F*(S)": 0, F: 0 },
    }));
    const buffer = await buildResultsWorkbook(summaries as never);
    const wb = await readWorkbook(buffer);
    const names = [...wb.keys()];
    assert.equal(names.length, summaries.length, "one sheet per course summary");
    const lower = names.map((n) => n.toLowerCase());
    assert.equal(new Set(lower).size, lower.length, "sheet names unique case-insensitively");
    for (const name of names) {
      assert.ok(name.length >= 1 && name.length <= 31, name);
      assert.ok(!name.startsWith("'") && !name.endsWith("'"), name);
      for (const ch of ["[", "]", ":", "*", "?", "/", "\\"]) assert.ok(!name.includes(ch), name);
    }
    assert.ok(names.includes("CSE-134"));
    assert.ok(names.includes("cse-134 (2)"));
    assert.ok(names.includes("CSE-134 (3)"));
  });

  it("results workbook: 150 similarly named sheets build and read back (P-9)", async () => {
    // All 150 codes share the same first 31 characters, so truncation
    // collapses them to one base name and the dedup must produce 150
    // distinct suffixed names — the old code threw a 500 here.
    const summaries = Array.from({ length: 150 }, (_, i) => ({
      courseCode: `VERY-LONG-SHARED-COURSE-CODE-PREFIX-${String(i).padStart(3, "0")}`,
      courseTitle: `Course ${i} with a very long title that exceeds thirty-one characters`,
      batchNo: 60,
      section: "A",
      semesterName: "3rd year 1st term",
      sessionName: "Spring 2026",
      totalStudents: 1,
      passed: null,
      failed: null,
      distribution: { "A+": 0, A: 0, "A-": 0, "B+": 0, B: 0, "B-": 0, "C+": 0, C: 0, D: 0, "F*(R)": 0, "F*(S)": 0, F: 0 },
    }));
    const buffer = await buildResultsWorkbook(summaries as never);
    const wb = await readWorkbook(buffer);
    const names = [...wb.keys()];
    assert.equal(names.length, 150);
    const lower = names.map((n) => n.toLowerCase());
    assert.equal(new Set(lower).size, 150, "all 150 sheet names unique case-insensitively");
    for (const name of names) {
      assert.ok(name.length >= 1 && name.length <= 31, name);
      assert.ok(!name.startsWith("'") && !name.endsWith("'"), name);
      for (const ch of ["[", "]", ":", "*", "?", "/", "\\"]) assert.ok(!name.includes(ch), name);
    }
  });

  it("an empty results workbook is still a valid workbook with an explanatory sheet", async () => {
    const buffer = await buildResultsWorkbook([]);
    const wb = await readWorkbook(buffer);
    assert.deepEqual([...wb.keys()], ["Results"]);
    assert.equal(wb.get("Results")![1][0], "No published results for this batch and section yet.");
  });

  it("an empty attendance workbook keeps both sheets with zero totals", async () => {
    const buffer = await buildAttendanceWorkbook({
      course: { courseCode: "CSE-134", courseTitle: "Data Structure Lab", batch: "60", section: "A" },
      detail: [],
      sessions: [],
      totals: { total: 0, attended: 0, notAttended: 0, percentage: "0.00" },
    });
    const wb = await readWorkbook(buffer);
    assert.deepEqual([...wb.keys()], ["Attendance", "Summary"]);
    assert.equal(wb.get("Attendance")!.length, 1, "header only");
    assert.deepEqual(wb.get("Summary")![1], ["All sessions", null, 0, 0, 0, "0.00%"]);
  });

  it("the mount maps an xlsx response to the right MIME type, disposition and no-store", async () => {
    const h = await makeHarness();
    const a = await h.makeFaculty("Alice Export");
    await h.approve(a.profileId, "ALE");
    const courseId = await h.assign(a.profileId, "CSE-134", "Data Structure Lab", "s60a", "A");
    const mount = createFacultyMount({ ...h.deps, auth: h.auth });
    const userRows = await h.pg.query<{ id: string }>(`select id from "user" where email = $1`, ["alice.export@e2e-test.example"]);
    const userId = userRows.rows[0].id as string;
    assert.equal(userId, a.userId);
    const res = await mount.handle(
      new Request(`${APP_BASE_URL}/api/faculty/faculty/sections/${courseId}/attendance.xlsx`, {
        headers: { "x-test-user": userId },
      }),
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), XLSX_MIME_TYPE);
    const cd = res.headers.get("content-disposition") ?? "";
    assert.match(cd, /^attachment; filename="attendance-CSE-134-60-A-\d{4}-\d{2}-\d{2}\.xlsx"$/);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const bytes = new Uint8Array(await res.arrayBuffer());
    assert.equal(bytes.length > 0, true);
    assert.equal(String.fromCharCode(bytes[0], bytes[1]), "PK");
    const wb = await readWorkbook(Buffer.from(bytes));
    assert.deepEqual([...wb.keys()], ["Attendance", "Summary"]);
  });
});
