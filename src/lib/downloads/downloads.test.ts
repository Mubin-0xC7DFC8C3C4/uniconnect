/**
 * Download authorisation (D10/D12): a download contains ONLY the
 * requester's own data, derived from the session userId — there is
 * no studentId parameter to forge. Proven against a throwaway
 * PGlite with the real migrations, seeding two students in
 * different sections with different published results:
 * - A's routine PDF has A's room, never B's; B's has B's;
 * - A's result PDF has A's grades/CGPA, never B's student id/grade;
 * - an unknown / empty caller is refused;
 * - after a new routine version is published, the next download
 *   reads the new version (no stale cache).
 *
 * All data is synthetic (*.e2e-test.example). No production data.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import type { DbPort } from "../registration/register.server.ts";
import {
  downloadMyFacultyRoutinePdfImpl,
  downloadMyResultPdfImpl,
  downloadMyRoutinePdfImpl,
  type PdfDownload,
} from "./downloads.server.ts";

let t: TestPglite;
let db: DbPort;

function pdfText(file: PdfDownload): string {
  return Buffer.from(file.base64, "base64").toString("latin1");
}

async function seed() {
  t = await createTestPglite();
  db = { query: async (text, params = []) => t.sql.query(text, params) };
  await t.pg.exec(`
    insert into "user"(id, name, email, "emailVerified") values
      ('stu-a','Student A','a@e2e-test.example', true),
      ('stu-b','Student B','b@e2e-test.example', true),
      ('admin-1','Admin','admin@e2e-test.example', true);
    insert into student_profiles(user_id, full_name, phone, personal_email, university, department, batch, student_id, status)
      values ('stu-a','Student A','01000000001','a@e2e-test.example','Metropolitan University','CSE','60','232-115-001','active'),
             ('stu-b','Student B','01000000002','b@e2e-test.example','Metropolitan University','CSE','60','232-115-002','active');
    insert into departments(id, name, code) values ('d1','CSE','CSE');
    insert into programs(id, department_id, name, code) values ('p1','d1','BSc CSE','BSC-CSE');
    insert into batches(id, program_id, batch_no, name) values ('b60','p1',60,'60th');
    insert into sections(id, batch_id, name) values ('s60a','b60','A'), ('s60b','b60','B');
    insert into academic_sessions(id, name, term, year, status) values ('as1','Autumn 2026','Autumn',2026,'active');
    insert into semesters(id, academic_session_id, name, year_no, term_no) values ('sem1','as1','3rd year 1st term',3,1);
    insert into courses(id, code, title, short_form, credit) values
      ('c-ai','CSE-401','Artificial Intelligence','AI',3),
      ('c-134','CSE-134','Data Structure Lab','DSP','1.5');
    insert into course_offerings(id, course_id, academic_session_id, batch_id, section_id)
      values ('o-ai-a','c-ai','as1','b60','s60a'),
             ('o-ai-b','c-ai','as1','b60','s60b');
    insert into enrollments(id, student_user_id, course_offering_id, batch_id, section_id, status)
      values ('e-a','stu-a','o-ai-a','b60','s60a','enrolled'),
             ('e-b','stu-b','o-ai-b','b60','s60b','enrolled');
    insert into routine_uploads(id, uploaded_by, original_filename, storage_key, academic_session_id, status)
      values ('ru1','admin-1','routine.pdf','k-ru1','as1','published');
    insert into routine_versions(id, academic_session_id, routine_upload_id, version_no, published_by, is_current)
      values ('rv1','as1','ru1',1,'admin-1',true);
    insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, course_short_form_raw, faculty_short_form_raw, match_status)
      values ('re-a','ru1','o-ai-a',0,'09:00','10:30','503','b60','s60a','AI','GMN','matched'),
             ('re-b','ru1','o-ai-b',0,'09:00','10:30','504','b60','s60b','AI','GMN','matched');
    insert into result_uploads(id, uploaded_by, original_filename, storage_key, academic_session_id, semester_id, status)
      values ('u1','admin-1','results.pdf','k-u1','as1','sem1','published');
    insert into result_records(id, result_upload_id, student_user_id, student_id_raw, course_id, course_code_raw, course_title_raw, letter_grade, grade_point, status, semester_id, academic_session_id, attempt_no, match_status, is_published, published_at)
      values
      ('rr-a','u1','stu-a','232-115-001','c-134','CSE-134','Data Structure Lab','A-','3.5','regular','sem1','as1',1,'matched',true,now()),
      ('rr-b','u1','stu-b','232-115-002','c-134','CSE-134','Data Structure Lab','C','2.25','regular','sem1','as1',1,'matched',true,now())`);
}

describe("PDF downloads are own-data-only (D10)", () => {
  beforeEach(seed);

  it("each student's routine PDF contains only their own section's classes", async () => {
    const a = await downloadMyRoutinePdfImpl("stu-a", { db });
    assert.equal(a.filename, "routine-232-115-001.pdf");
    assert.equal(a.contentType, "application/pdf");
    const textA = pdfText(a);
    assert.ok(textA.startsWith("%PDF-1.4"));
    assert.ok(textA.includes("Room 503"), "A's room present");
    assert.ok(!textA.includes("Room 504"), "B's room must not leak into A's file");
    assert.ok(!textA.includes("232-115-002"), "B's student id must not leak");

    const b = await downloadMyRoutinePdfImpl("stu-b", { db });
    const textB = pdfText(b);
    assert.ok(textB.includes("Room 504"));
    assert.ok(!textB.includes("Room 503"));
    await t.pg.close();
  });

  it("each student's result PDF contains only their own grades and CGPA", async () => {
    const a = await downloadMyResultPdfImpl("stu-a", { db });
    assert.equal(a.filename, "result-232-115-001.pdf");
    const textA = pdfText(a);
    assert.ok(textA.includes("(Grade)"));
    assert.ok(textA.includes("(A-)"));
    assert.ok(textA.includes("Overall CGPA: 3.50"));
    assert.ok(!textA.includes("(C)"), "B's grade must not leak into A's file");
    assert.ok(!textA.includes("232-115-002"));

    const b = await downloadMyResultPdfImpl("stu-b", { db });
    const textB = pdfText(b);
    assert.ok(textB.includes("(C)"));
    assert.ok(!textB.includes("(A-)"));
    await t.pg.close();
  });

  it("an unknown or empty caller is refused, never given a file", async () => {
    await assert.rejects(() => downloadMyRoutinePdfImpl("", { db }), /UNAUTHORIZED/);
    await assert.rejects(() => downloadMyResultPdfImpl("no-such-user", { db }), /UNAUTHORIZED/);
    await assert.rejects(() => downloadMyRoutinePdfImpl("admin-1", { db }), /UNAUTHORIZED/);
    await assert.rejects(() => downloadMyFacultyRoutinePdfImpl(""), /UNAUTHORIZED/);
    await t.pg.close();
  });

  it("the impls take no studentId parameter a client could forge", () => {
    assert.equal(downloadMyRoutinePdfImpl.length, 1);
    assert.equal(downloadMyResultPdfImpl.length, 1);
    assert.equal(downloadMyFacultyRoutinePdfImpl.length, 1);
  });

  it("a newly published routine version is what the next download reads (D12)", async () => {
    const before = pdfText(await downloadMyRoutinePdfImpl("stu-a", { db }));
    assert.ok(before.includes("Room 503"));
    assert.ok(before.includes("Routine version 1"));

    await t.pg.exec(`
      insert into routine_uploads(id, uploaded_by, original_filename, storage_key, academic_session_id, status)
        values ('ru2','admin-1','routine2.pdf','k-ru2','as1','published');
      insert into routine_entries(id, routine_upload_id, course_offering_id, day_of_week, start_time, end_time, room, batch_id, section_id, course_short_form_raw, faculty_short_form_raw, match_status)
        values ('re-a2','ru2','o-ai-a',0,'11:00','12:30','601','b60','s60a','AI','GMN','matched');
      update routine_versions set is_current = false where id = 'rv1';
      insert into routine_versions(id, academic_session_id, routine_upload_id, version_no, published_by, is_current)
        values ('rv2','as1','ru2',2,'admin-1',true)`);
    const after = pdfText(await downloadMyRoutinePdfImpl("stu-a", { db }));
    assert.ok(after.includes("Room 601"), "new version's room");
    assert.ok(after.includes("Routine version 2"));
    assert.ok(!after.includes("Room 503"), "superseded version must not be served");
    await t.pg.close();
  });

  it("faculty download is built only from the loader's own-classes result", async () => {
    const file = await downloadMyFacultyRoutinePdfImpl("fac-1", {
      loadFacultyRoutine: async (userId) => {
        assert.equal(userId, "fac-1", "identity comes from the session userId only");
        return {
          hostFacultyProfileId: "fp1",
          linkedOfferingIds: [],
          shortForm: "GMN",
          shortFormClaimed: true,
          versions: [{ id: "rv1", versionNo: 1, sessionName: "Autumn 2026", publishedAt: null }],
          entries: [
            {
              id: "re-a",
              dayOfWeek: 0,
              dayName: "Sunday",
              startTime: "09:00",
              endTime: "10:30",
              room: "503",
              batchNo: 60,
              batchLabel: "60 A",
              section: "A",
              courseCode: "CSE-401",
              courseTitle: "Artificial Intelligence",
              courseShortForm: "AI",
              facultyShortForm: "GMN",
              courseOfferingId: "o-ai-a",
              routineUploadId: "ru1",
              routineVersionId: "rv1",
              versionNo: 1,
              sessionName: "Autumn 2026",
              publishedAt: null,
              matchedVia: "short_form" as const,
            },
          ],
        };
      },
    });
    assert.equal(file.filename, "faculty-routine-GMN.pdf");
    assert.ok(pdfText(file).includes("Room 503"));
    // A refused faculty caller (guard throws in the real loader)
    // propagates as a rejection, never a file.
    await assert.rejects(
      () =>
        downloadMyFacultyRoutinePdfImpl("stu-a", {
          loadFacultyRoutine: async () => {
            throw new Error("FORBIDDEN: Faculty access required");
          },
        }),
      /FORBIDDEN/,
    );
    await t.pg.close();
  });
});
