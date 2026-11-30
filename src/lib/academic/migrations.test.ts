/**
 * Academic core + Phase 2 migration tests (Stage A).
 *
 * Applies migrations 0001–0017 to a FRESH PGLite DB (via
 * src/lib/test-pglite.ts) and asserts the tables and the constraints
 * that carry business rules exist and hold. Mirrors the Phase 2
 * checks in scripts/validate-migrations.mjs as a test so
 * `npm run test:src` covers the schema.
 *
 * No production data is touched. The real application c25b3803 is never
 * referenced here.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite } from "../test-pglite.ts";

const PHASE2_TABLES = [
  "departments", "programs", "batches", "sections", "academic_sessions",
  "semesters", "courses", "course_offerings", "enrollments",
  "academic_policies", "faculty_profiles", "faculty_assignments",
  "fac_faculty_profiles", "fac_approval_history", "fac_section_courses",
  "fac_section_schedules", "fac_google_connections", "fac_oauth_states",
  "fac_classroom_mappings", "fac_coursework_items", "fac_student_submissions",
  "fac_sync_runs", "fac_attendance_sessions", "fac_attendance_records",
  "fac_submission_marks", "fac_marks_sheets", "fac_marks_sheet_entries",
  "fac_marks_submission_history", "fac_audit_logs",
  "routine_uploads", "routine_entries", "routine_versions",
  "result_uploads", "result_records", "result_publications",
  "result_corrections", "cgpa_records",
];

describe("Phase 2 migrations (0014–0017)", () => {
  it("applies cleanly and creates every Phase 2 table", async () => {
    const { pg } = await createTestPglite();
    try {
      const res = await pg.query<{ table_name: string }>(
        `select table_name from information_schema.tables where table_schema = 'public'`,
      );
      const have = new Set(res.rows.map((r) => r.table_name));
      for (const t of PHASE2_TABLES) assert.ok(have.has(t), `missing table ${t}`);
    } finally {
      await pg.close();
    }
  });

  it("enforces the course_offerings unique (course, session, batch, section)", async () => {
    const { pg } = await createTestPglite();
    try {
      await pg.exec(
        `insert into departments(id,name,code) values('d1','CSE','CSE');
         insert into programs(id,department_id,name,code) values('p1','d1','BSc CSE','BSC-CSE');
         insert into batches(id,program_id,batch_no,name) values('b60','p1',60,'60th');
         insert into sections(id,batch_id,name) values('s60a','b60','A');
         insert into academic_sessions(id,name,term,year) values('as1','Autumn 2026','Autumn',2026);
         insert into courses(id,code,title,short_form) values('c1','CSE-134','DS Lab','DSP');
         insert into course_offerings(id,course_id,academic_session_id,batch_id,section_id)
           values('o1','c1','as1','b60','s60a')`,
      );
      await assert.rejects(
        pg.exec(
          `insert into course_offerings(id,course_id,academic_session_id,batch_id,section_id)
             values('o2','c1','as1','b60','s60a')`,
        ),
        /duplicate key/,
      );
    } finally {
      await pg.close();
    }
  });

  it("enforces sections unique (batch, name) and enrollments unique (student, offering)", async () => {
    const { pg } = await createTestPglite();
    try {
      await pg.exec(
        `insert into departments(id,name,code) values('d1','CSE','CSE');
         insert into programs(id,department_id,name,code) values('p1','d1','BSc CSE','BSC-CSE');
         insert into batches(id,program_id,batch_no,name) values('b60','p1',60,'60th');
         insert into sections(id,batch_id,name) values('s60a','b60','A');
         insert into academic_sessions(id,name,term,year) values('as1','Autumn 2026','Autumn',2026);
         insert into courses(id,code,title,short_form) values('c1','CSE-134','DS Lab','DSP');
         insert into course_offerings(id,course_id,academic_session_id,batch_id,section_id)
           values('o1','c1','as1','b60','s60a');
         insert into "user"(id,name,email,"emailVerified") values('u1','Student One','s1@e2e-test.example',true);
         insert into student_profiles(user_id,full_name,phone,personal_email,student_id)
           values('u1','Student One','01000000001','s1@e2e-test.example','222-115-068');
         insert into enrollments(id,student_user_id,course_offering_id,batch_id,section_id)
           values('e1','u1','o1','b60','s60a')`,
      );
      await assert.rejects(
        pg.exec(`insert into sections(id,batch_id,name) values('s60b','b60','A')`),
        /duplicate key/,
      );
      await assert.rejects(
        pg.exec(
          `insert into enrollments(id,student_user_id,course_offering_id,batch_id,section_id)
             values('e2','u1','o1','b60','s60a')`,
        ),
        /duplicate key/,
      );
    } finally {
      await pg.close();
    }
  });

  it("requires the four faculty_assignments maxima (no defaults) and enforces result_records uniqueness per attempt", async () => {
    const { pg } = await createTestPglite();
    try {
      await pg.exec(
        `insert into departments(id,name,code) values('d1','CSE','CSE');
         insert into programs(id,department_id,name,code) values('p1','d1','BSc CSE','BSC-CSE');
         insert into batches(id,program_id,batch_no,name) values('b60','p1',60,'60th');
         insert into sections(id,batch_id,name) values('s60a','b60','A');
         insert into academic_sessions(id,name,term,year) values('as1','Autumn 2026','Autumn',2026);
         insert into courses(id,code,title,short_form) values('c1','CSE-134','DS Lab','DSP');
         insert into course_offerings(id,course_id,academic_session_id,batch_id,section_id)
           values('o1','c1','as1','b60','s60a');
         insert into "user"(id,name,email,"emailVerified") values('u1','Faculty One','f1@e2e-test.example',true);
         insert into faculty_profiles(id,user_id,designation,approval_status) values('f1','u1','Lecturer','APPROVED');
         insert into result_uploads(id,uploaded_by,original_filename,storage_key)
           values('ru1','u1','result.pdf','k1')`,
      );
      // Maxima missing -> NOT NULL violation.
      await assert.rejects(
        pg.exec(
          `insert into faculty_assignments(id,faculty_profile_id,course_offering_id)
             values('fa1','f1','o1')`,
        ),
        /null value/,
      );
      // Same student/course/semester/session/attempt twice -> unique violation (NULLS NOT DISTINCT).
      await pg.exec(
        `insert into result_records(id,result_upload_id,student_user_id,course_id,student_id_raw,attempt_no)
           values('rr1','ru1','u1','c1','222-115-068',1)`,
      );
      await assert.rejects(
        pg.exec(
          `insert into result_records(id,result_upload_id,student_user_id,course_id,student_id_raw,attempt_no)
             values('rr2','ru1','u1','c1','222-115-068',1)`,
        ),
        /duplicate key/,
      );
      // ...but attempt 2 (retake) is allowed.
      await pg.exec(
        `insert into result_records(id,result_upload_id,student_user_id,course_id,student_id_raw,attempt_no)
           values('rr3','ru1','u1','c1','222-115-068',2)`,
      );
    } finally {
      await pg.close();
    }
  });
});
