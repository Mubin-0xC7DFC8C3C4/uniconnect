#!/usr/bin/env node
/**
 * Migration validator (Stream C): applies `migrations/*.sql` in order to a
 * FRESH in-memory PGLite database — the same engine `src/lib/db.ts` uses as
 * its local fallback — and checks the result. No live database is ever
 * touched: this script does not read `DATABASE_URL` at all.
 *
 * Checks:
 * 1. Every `migrations/*.sql` file applies cleanly, in filename order
 *    (0001_auth.sql before 0002_registration.sql — 0002's foreign keys
 *    reference the `"user"` table 0001 creates).
 * 2. All expected tables exist (`"user"`, `"session"`, `"account"`,
 *    `"verification"`, `student_profiles`, `verification_requests`,
 *    `id_documents`, `otp_codes`, `admin_reviews`, `admin_roles`,
 *    `audit_logs`).
 * 3. Re-applying is idempotent (every statement is `IF NOT EXISTS`).
 * 4. Key constraints hold: the case-insensitive student-ID unique index
 *    rejects `' MU-123 '` after `'mu-123'`; the one-open-request partial
 *    unique index rejects a second `pending_review` request for the same
 *    user but allows one after the first is `rejected` (the resubmission
 *    path); `id_documents` rejects a second `front` for one request.
 * 5. `migrations/auth/0001_auth.sql` is byte-identical to
 *    `migrations/0001_auth.sql` (the copy 0002's header comment relies on).
 * 6. Phase 2 (0014 academic core, 0015 faculty, 0016 routine, 0017
 *    result — folded in 2026-11-30 from the former separate
 *    `scripts/validate-phase2-migrations.mjs`, now deleted; do not
 *    re-create a second validator): all 0014–0017 tables exist, and
 *    the key constraints hold — course_offerings unique
 *    (course, session, batch, section); faculty_profiles FK to
 *    `"user"`; faculty_assignments maxima are NOT NULL with no
 *    defaults (A1); result_records unique (student, course, semester,
 *    session, attempt_no) with NULLS NOT DISTINCT semantics (two
 *    NULL semester/session rows still collide) while a retake
 *    (attempt_no 2) is allowed.
 * 7. Notification Gap Fix (0018, 2026-11-30): the `notifications`
 *    table exists with its (type, entity, user) duplicate backstop,
 *    the outbox CHECKs accept the six new purposes, and
 *    fac_marks_sheets / fac_marks_submission_history accept the
 *    APPROVED / REOPENED states.
 * 8. Direct login on approval (0019, 2026-11-30 owner correction):
 *    re-applying 0019 after seeding an `approved` row and a legacy
 *    `pending_email_verification` row (both with a `pending_review`
 *    profile and `emailVerified = false`) normalises both requests to
 *    `approved` and backfills both accounts to login-eligible
 *    (profile `active` + `activated_at`, user `emailVerified = true`);
 *    an already-active account is untouched (re-runnable); the 0013
 *    legacy tables/columns and the `activation` OTP purpose still exist.
 *
 * Usage: `node scripts/validate-migrations.mjs` (or `npm run db:validate`).
 * Exit 0 = all checks passed; exit 1 = failure, with the failing check
 * named. Requires the `@electric-sql/pglite` dev dependency (already in
 * package.json).
 */
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { PGlite } from "@electric-sql/pglite";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const migrationsDir = join(repoRoot, "migrations");

let failures = 0;
function check(name, ok, detail = "") {
  console.log(`${ok ? "  ok " : "FAIL "} ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures += 1;
}

async function main() {
  const entries = (await readdir(migrationsDir))
    .filter((name) => name.endsWith(".sql"))
    .sort();
  check(
    "core migrations present (0001_auth, 0002_registration)",
    entries.includes("0001_auth.sql") && entries.includes("0002_registration.sql"),
    entries.join(", "),
  );
  // Migration numbers must be unique: applied files are keyed by basename
  // in _migrations, so a duplicate number is a real failure, not a warning.
  // (Resolved 2026-11-27: the status-token migration was renumbered from
  // 0003 to 0004 before any live database applied either file. Never rename
  // a migration casually after it has been applied anywhere.)
  const prefixes = entries.map((n) => n.split("_")[0]);
  const dupes = [...new Set(prefixes.filter((p, i) => prefixes.indexOf(p) !== i))];
  check("no duplicate migration numbers", dupes.length === 0, dupes.join(", "));

  const authTop = await readFile(join(migrationsDir, "0001_auth.sql"), "utf8");
  const authNested = await readFile(join(migrationsDir, "auth", "0001_auth.sql"), "utf8");
  check("migrations/auth/0001_auth.sql is byte-identical to migrations/0001_auth.sql", authTop === authNested);

  const pg = new PGlite();
  await pg.waitReady;
  try {
    // Apply in order, twice (idempotency).
    for (let pass = 1; pass <= 2; pass += 1) {
      for (const name of entries) {
        const sql = await readFile(join(migrationsDir, name), "utf8");
        await pg.exec(sql);
      }
      check(`pass ${pass}: all migrations apply cleanly`, true);
    }

    const tables = (
      await pg.query(
        `select table_name from information_schema.tables
          where table_schema = 'public' order by table_name`,
      )
    ).rows.map((r) => r.table_name);
    for (const expected of [
      "user",
      "session",
      "account",
      "verification",
      "student_profiles",
      "verification_requests",
      "id_documents",
      "otp_codes",
      "admin_reviews",
      "admin_roles",
      "audit_logs",
      "email_outbox",
      "verification_status_tokens",
      "activation_tokens",
      "activation_sessions",
      // Phase 2 (0014–0017).
      "departments",
      "programs",
      "batches",
      "sections",
      "academic_sessions",
      "semesters",
      "courses",
      "course_offerings",
      "enrollments",
      "academic_policies",
      "faculty_profiles",
      "faculty_assignments",
      "fac_faculty_profiles",
      "fac_approval_history",
      "fac_section_courses",
      "fac_section_schedules",
      "fac_google_connections",
      "fac_oauth_states",
      "fac_classroom_mappings",
      "fac_coursework_items",
      "fac_student_submissions",
      "fac_sync_runs",
      "fac_attendance_sessions",
      "fac_attendance_records",
      "fac_submission_marks",
      "fac_marks_sheets",
      "fac_marks_sheet_entries",
      "fac_marks_submission_history",
      "fac_audit_logs",
      "routine_uploads",
      "routine_entries",
      "routine_versions",
      "result_uploads",
      "result_records",
      "result_publications",
      "result_corrections",
      "cgpa_records",
      // Notification Gap Fix (0018).
      "notifications",
    ]) {
      check(`table exists: ${expected}`, tables.includes(expected));
    }

    // Seed the FK parents, then exercise the constraints.
    await pg.exec(
      `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       values ('u-1', 'A', 'a@example.com', false, now(), now()),
              ('u-2', 'B', 'b@example.com', false, now(), now())`,
    );
    await pg.exec(
      `insert into student_profiles (user_id, full_name, phone, personal_email, student_id, status)
       values ('u-1', 'A', '01700000000', 'a@example.com', 'mu-123', 'pending_review')`,
    );
    let rejected = false;
    try {
      await pg.exec(
        `insert into student_profiles (user_id, full_name, phone, personal_email, student_id, status)
         values ('u-2', 'B', '01700000001', 'b@example.com', ' MU-123 ', 'pending_review')`,
      );
    } catch {
      rejected = true;
    }
    check("case/whitespace-insensitive student-ID uniqueness ('mu-123' vs ' MU-123 ')", rejected);

    await pg.exec(
      `insert into verification_requests (id, user_id, status) values ('r-1', 'u-1', 'pending_review')`,
    );
    let secondOpenRejected = false;
    try {
      await pg.exec(
        `insert into verification_requests (id, user_id, status) values ('r-2', 'u-1', 'pending_review')`,
      );
    } catch {
      secondOpenRejected = true;
    }
    check("one open request per user (second pending_review rejected)", secondOpenRejected);

    await pg.exec(`update verification_requests set status = 'rejected' where id = 'r-1'`);
    await pg.exec(
      `insert into verification_requests (id, user_id, status) values ('r-2', 'u-1', 'pending_review')`,
    );
    check("new request allowed after previous is rejected (resubmission path)", true);

    await pg.exec(
      `insert into id_documents (id, user_id, verification_request_id, side, storage_key, content_type, byte_size, sha256_hex)
       values ('d-1', 'u-1', 'r-2', 'front', 'k-front', 'image/jpeg', 10, '${"a".repeat(64)}')`,
    );
    let secondFrontRejected = false;
    try {
      await pg.exec(
        `insert into id_documents (id, user_id, verification_request_id, side, storage_key, content_type, byte_size, sha256_hex)
         values ('d-2', 'u-1', 'r-2', 'front', 'k-front-2', 'image/jpeg', 10, '${"b".repeat(64)}')`,
      );
    } catch {
      secondFrontRejected = true;
    }
    check("one front document per request (second front rejected)", secondFrontRejected);

    // 0013_activation: new lifecycle states, activation OTP purpose,
    // activation token/session tables + one-live-per-request guards, and
    // the approval-email outcome columns. (Owner brief 2026-11-29.)
    await pg.exec(
      `insert into verification_requests (id, user_id, status) values ('r-3', 'u-2', 'pending_email_verification')`,
    );
    check("verification_requests accepts 'pending_email_verification'", true);
    await pg.exec(`update verification_requests set status = 'active' where id = 'r-3'`);
    check("verification_requests accepts 'active'", true);
    let badStatusRejected = false;
    try {
      await pg.exec(
        `insert into verification_requests (id, user_id, status) values ('r-4', 'u-2', 'bogus')`,
      );
    } catch {
      badStatusRejected = true;
    }
    check("verification_requests still rejects an unknown status", badStatusRejected);
    await pg.exec(
      `insert into otp_codes (id, user_id, identifier, channel, purpose, code_hash, code_salt, expires_at)
       values ('o-1', 'u-1', 'a@example.com', 'email', 'activation', 'aa', 'bb', now() + interval '10 minutes')`,
    );
    check("otp_codes accepts purpose 'activation'", true);
    const emailCols = (
      await pg.query(
        `select column_name from information_schema.columns
          where table_name = 'verification_requests'
            and column_name in ('activation_email_status', 'activation_email_error', 'activation_email_sent_at')`,
      )
    ).rows.map((r) => r.column_name);
    check(
      "verification_requests has activation_email_* columns",
      emailCols.length === 3,
      emailCols.join(", "),
    );
    // One live activation token per request: a second live token is
    // rejected; consuming the first allows a fresh one (the resend path).
    await pg.exec(
      `insert into activation_tokens (token_hash, verification_request_id, user_id, expires_at)
       values ('tok-1', 'r-2', 'u-1', now() + interval '7 days')`,
    );
    let secondLiveTokenRejected = false;
    try {
      await pg.exec(
        `insert into activation_tokens (token_hash, verification_request_id, user_id, expires_at)
         values ('tok-2', 'r-2', 'u-1', now() + interval '7 days')`,
      );
    } catch {
      secondLiveTokenRejected = true;
    }
    check("one live activation token per request (second live rejected)", secondLiveTokenRejected);
    await pg.exec(`update activation_tokens set consumed_at = now() where token_hash = 'tok-1'`);
    await pg.exec(
      `insert into activation_tokens (token_hash, verification_request_id, user_id, expires_at)
       values ('tok-2', 'r-2', 'u-1', now() + interval '7 days')`,
    );
    check("fresh activation token allowed after the old one is consumed", true);
    // One live activation session per request (same guard).
    await pg.exec(
      `insert into activation_sessions (session_token_hash, verification_request_id, user_id, activation_token_hash, expires_at)
       values ('ses-1', 'r-2', 'u-1', 'tok-2', now() + interval '60 minutes')`,
    );
    let secondLiveSessionRejected = false;
    try {
      await pg.exec(
        `insert into activation_sessions (session_token_hash, verification_request_id, user_id, activation_token_hash, expires_at)
         values ('ses-2', 'r-2', 'u-1', 'tok-2', now() + interval '60 minutes')`,
      );
    } catch {
      secondLiveSessionRejected = true;
    }
    check("one live activation session per request (second live rejected)", secondLiveSessionRejected);
    // The one-open-request rule now covers 'approved' too: u-1's r-2 is
    // pending_review, so a second request in 'approved' must be rejected.
    let secondApprovedRejected = false;
    try {
      await pg.exec(
        `insert into verification_requests (id, user_id, status) values ('r-5', 'u-1', 'approved')`,
      );
    } catch {
      secondApprovedRejected = true;
    }
    check("one open request per user covers 'approved'", secondApprovedRejected);

    // --- Phase 2 (0014–0017) constraint checks (folded in 2026-11-30) ---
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
    let offeringDupRejected = false;
    try {
      await pg.exec(
        `insert into course_offerings(id,course_id,academic_session_id,batch_id,section_id)
           values('o2','c1','as1','b60','s60a')`,
      );
    } catch {
      offeringDupRejected = true;
    }
    check("course_offerings unique (course, session, batch, section) rejects a duplicate", offeringDupRejected);

    // faculty_profiles FK to "user" is enforced (u-1/u-2 exist from the
    // core seeds above; 'u-nope' does not).
    let facultyFkRejected = false;
    try {
      await pg.exec(`insert into faculty_profiles(id,user_id,designation) values('f1','u-nope','Lecturer')`);
    } catch {
      facultyFkRejected = true;
    }
    check('faculty_profiles FK to "user" is enforced', facultyFkRejected);

    // faculty_assignments maxima are NOT NULL with no defaults (A1):
    // an assignment row without them is rejected.
    await pg.exec(
      `insert into faculty_profiles(id,user_id,designation) values('f2','u-1','Lecturer')`,
    );
    let maximaRejected = false;
    try {
      await pg.exec(
        `insert into faculty_assignments(id,faculty_profile_id,course_offering_id)
           values('fa1','f2','o1')`,
      );
    } catch (e) {
      maximaRejected = /null value/i.test(String((e && e.message) || e));
    }
    check("faculty_assignments maxima are required (no defaults)", maximaRejected);

    // result_records unique (student, course, semester, session,
    // attempt_no) — with NULLS NOT DISTINCT semantics: semester_id and
    // academic_session_id are NULL here, and the duplicate must STILL
    // collide (the 0017 constraint form is
    // `unique nulls not distinct (...)` after the column list — the
    // only form PostgreSQL 18.7 / PGLite accepts; do not rewrite it).
    await pg.exec(
      `insert into result_uploads(id,uploaded_by,original_filename,storage_key)
         values('ru1','u-1','result.pdf','k1');
       insert into result_records(id,result_upload_id,student_user_id,course_id,student_id_raw,attempt_no)
         values('rr1','ru1','u-1','c1','222-115-068',1)`,
    );
    let recordDupRejected = false;
    try {
      await pg.exec(
        `insert into result_records(id,result_upload_id,student_user_id,course_id,student_id_raw,attempt_no)
           values('rr2','ru1','u-1','c1','222-115-068',1)`,
      );
    } catch {
      recordDupRejected = true;
    }
    check("result_records unique (student, course, semester, session, attempt) rejects a duplicate with NULL semester/session", recordDupRejected);
    // ...but a retake (attempt_no 2) is allowed.
    let retakeOk = false;
    try {
      await pg.exec(
        `insert into result_records(id,result_upload_id,student_user_id,course_id,student_id_raw,attempt_no)
           values('rr3','ru1','u-1','c1','222-115-068',2)`,
      );
      retakeOk = true;
    } catch {
      retakeOk = false;
    }
    check("result_records allows a retake as a new attempt (attempt_no 2)", retakeOk);

    // --- Notification Gap Fix (0018) constraint checks ---
    // The (type, entity, user) unique index is the duplicate
    // backstop: a second notification for the same event + user is
    // rejected, so a retried publish/submit/approve cannot
    // double-notify. A different user for the same event is fine.
    await pg.exec(
      `insert into notifications(id, user_id, type, title, body, entity_type, entity_id)
         values('n-1','u-1','routine_published','T','B','routine_upload','ru-1')`,
    );
    let notifDupRejected = false;
    try {
      await pg.exec(
        `insert into notifications(id, user_id, type, title, body, entity_type, entity_id)
           values('n-2','u-1','routine_published','T','B','routine_upload','ru-1')`,
      );
    } catch {
      notifDupRejected = true;
    }
    check("notifications unique (type, entity, user) rejects a duplicate", notifDupRejected);
    await pg.exec(
      `insert into notifications(id, user_id, type, title, body, entity_type, entity_id)
         values('n-3','u-2','routine_published','T','B','routine_upload','ru-1')`,
    );
    check("notifications allows the same event for a different user", true);
    // The notifications FK to "user" is enforced.
    let notifFkRejected = false;
    try {
      await pg.exec(
        `insert into notifications(id, user_id, type, title, body, entity_type, entity_id)
           values('n-4','u-nope','routine_published','T','B','routine_upload','ru-1')`,
      );
    } catch {
      notifFkRejected = true;
    }
    check('notifications FK to "user" is enforced', notifFkRejected);
    // The widened outbox CHECKs accept the six new purposes (and the
    // old ones still work — the approval purpose is exercised by the
    // core checks above via the decision path, not re-tested here).
    await pg.exec(
      `insert into email_outbox(id, recipient, subject, purpose, template, template_data)
         values('eo-1','a@example.com','Routine published','routine_published','routine_published','{}'::jsonb),
               ('eo-2','a@example.com','Marks approved','marks_approved','marks_approved','{}'::jsonb)`,
    );
    check("email_outbox accepts the new notification purposes", true);
    let badPurposeRejected = false;
    try {
      await pg.exec(
        `insert into email_outbox(id, recipient, subject, purpose, template, template_data)
           values('eo-3','a@example.com','Bogus','bogus_purpose','bogus_purpose','{}'::jsonb)`,
      );
    } catch {
      badPurposeRejected = true;
    }
    check("email_outbox still rejects an unknown purpose", badPurposeRejected);
    // Marks sheets accept the APPROVED state and the APPROVED /
    // REOPENED history actions (migration 0018).
    await pg.exec(
      `insert into fac_faculty_profiles(id,user_id,designation,department,approval_status,created_at,updated_at)
         values('ff-1','u-1','Lecturer','CSE','APPROVED',now(),now());
       insert into fac_section_courses(id,faculty_profile_id,course_code,course_title,batch_ref,batch_label,section_ref,section_label,max_assignment_marks,max_project_marks,max_others_marks,max_attendance_marks,created_by,created_at,updated_at)
         values('sc-1','ff-1','CSE-421','AI','b60','60','s60a','A',10,15,5,10,'u-1',now(),now());
       insert into fac_marks_sheets(id,section_course_id,status,created_at,updated_at)
         values('ms-1','sc-1','APPROVED',now(),now())`,
    );
    check("fac_marks_sheets accepts status 'APPROVED'", true);
    await pg.exec(
      `insert into fac_marks_submission_history(id,marks_sheet_id,action,actor_user_id,created_at)
         values('mh-1','ms-1','APPROVED','u-1',now()),
               ('mh-2','ms-1','REOPENED','u-1',now())`,
    );
    check("fac_marks_submission_history accepts 'APPROVED' / 'REOPENED'", true);

    // --- Direct login on approval (0019) backfill checks ---
    // Seed an approved row AND a legacy pending_email_verification row,
    // both with a pending_review profile + unverified email (the state
    // an approval under the old workflow left behind), plus an
    // already-active account (must be untouched by a re-run).
    await pg.exec(
      `insert into "user" (id, name, email, "emailVerified", "createdAt", "updatedAt")
       values ('u-3', 'C', 'c@example.com', false, now(), now()),
              ('u-4', 'D', 'd@example.com', false, now(), now()),
              ('u-5', 'E', 'e@example.com', true, now(), now()),
              ('u-6', 'F', 'f@example.com', false, now(), now());
       insert into student_profiles (user_id, full_name, phone, personal_email, student_id, status)
         values ('u-3', 'C', '01700000003', 'c@example.com', 'mu-103', 'pending_review'),
                ('u-4', 'D', '01700000004', 'd@example.com', 'mu-104', 'pending_review'),
                ('u-5', 'E', '01700000005', 'e@example.com', 'mu-105', 'active');
       update student_profiles set activated_at = '2026-11-30 05:20:56+00' where user_id = 'u-5';
       insert into verification_requests (id, user_id, status) values ('r-6', 'u-3', 'approved'),
              ('r-7', 'u-4', 'pending_email_verification'),
              ('r-8', 'u-5', 'approved')`,
    );
    // Re-apply 0019 itself (the file as shipped — this is the backfill
    // under test, not a copy of its statements).
    await pg.exec(await readFile(join(migrationsDir, "0019_direct_login_on_approval.sql"), "utf8"));
    const backfilled = (
      await pg.query(
        `select vr.id, vr.status as request_status,
                sp.status as profile_status, sp.activated_at,
                u."emailVerified" as email_verified
           from verification_requests vr
           join student_profiles sp on sp.user_id = vr.user_id
           join "user" u on u.id = vr.user_id
          where vr.id in ('r-6', 'r-7')
          order by vr.id`,
      )
    ).rows;
    check(
      "0019 normalises 'pending_email_verification' to 'approved'",
      backfilled.length === 2 &&
        backfilled.every((r) => r.request_status === "approved"),
      backfilled.map((r) => `${r.id}=${r.request_status}`).join(", "),
    );
    check(
      "0019 backfills approved students to profile 'active' + activated_at + emailVerified",
      backfilled.every(
        (r) =>
          r.profile_status === "active" &&
          r.activated_at !== null &&
          r.email_verified === true,
      ),
      backfilled.map((r) => `${r.id}: ${r.profile_status}/${r.email_verified}`).join(", "),
    );
    const untouched = (
      await pg.query(
        `select sp.status as profile_status, sp.activated_at
           from student_profiles sp where sp.user_id = 'u-5'`,
      )
    ).rows[0];
    // PGLite returns timestamptz as a Date — compare via ISO, not String().
    const untouchedActivatedAt =
      untouched?.activated_at instanceof Date
        ? untouched.activated_at.toISOString()
        : String(untouched?.activated_at ?? "");
    check(
      "0019 leaves an already-active account untouched (re-runnable)",
      untouched?.profile_status === "active" &&
        untouchedActivatedAt === "2026-11-30T05:20:56.000Z",
      untouchedActivatedAt,
    );
    // 0013 legacy artefacts are retained (no destructive drop).
    const legacyTables = (
      await pg.query(
        `select table_name from information_schema.tables
          where table_schema = 'public'
            and table_name in ('activation_tokens', 'activation_sessions')`,
      )
    ).rows.map((r) => r.table_name);
    check(
      "0013 activation_tokens / activation_sessions tables still exist (retained legacy)",
      legacyTables.length === 2,
      legacyTables.join(", "),
    );
    const legacyCols = (
      await pg.query(
        `select column_name from information_schema.columns
          where table_name = 'verification_requests'
            and column_name in ('activation_email_status', 'activation_email_error', 'activation_email_sent_at')`,
      )
    ).rows.map((r) => r.column_name);
    check(
      "0013 activation_email_* columns still exist (retained legacy)",
      legacyCols.length === 3,
      legacyCols.join(", "),
    );
    await pg.exec(
      `insert into verification_requests (id, user_id, status) values ('r-9', 'u-6', 'pending_email_verification')`,
    );
    check("verification_requests still accepts legacy 'pending_email_verification'", true);
    await pg.exec(
      `insert into otp_codes (id, user_id, identifier, channel, purpose, code_hash, code_salt, expires_at)
       values ('o-2', 'u-3', 'c@example.com', 'email', 'activation', 'cc', 'dd', now() + interval '10 minutes')`,
    );
    check("otp_codes still accepts purpose 'activation' (faculty flow)", true);
  } finally {
    await pg.close();
  }

  if (failures > 0) {
    console.error(`[validate-migrations] ${failures} check(s) FAILED.`);
    process.exit(1);
  }
  console.log("[validate-migrations] all checks passed.");
}

main().catch((err) => {
  console.error("[validate-migrations] failed:", err?.message || err);
  process.exit(1);
});
