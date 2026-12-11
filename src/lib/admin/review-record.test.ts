/**
 * Admin Review record tests (Q-011, owner decision 2026-12-10).
 *
 * The record is one `admin_reviews` row — no new migration — with its
 * subject application, reviewer, decision, and audit trail. Tests pin:
 * stable identity + relationships, filters, platform-admin-only
 * access, immutability (`updatedAt` is always null), the audit trail
 * linkage, and that historical rows are preserved exactly.
 *
 * All data is synthetic (*.e2e-test.example). No production data.
 *
 * NOTE (2026-12-11, migration 0037): the Admin Platform Spec §1
 * single-admin rule is DB-enforced — at most one `platform_admin`
 * row can exist. The seed therefore has ONE admin (`ADMIN`); `ADMIN2`
 * is a plain user recorded as the reviewer of a historical review
 * row (a former reviewer), not a second admin. The "second admin"
 * scenario the original test pinned no longer exists by design.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createTestPglite, type TestPglite } from "../test-pglite.ts";
import type { DbPort } from "../registration/register.server.ts";
import {
  getAdminReviewImpl,
  listAdminReviewsImpl,
} from "./review-record.server.ts";

const ADMIN = "admin-1";
const ADMIN2 = "admin-2";

let t: TestPglite;
let db: DbPort;

async function seed() {
  t = await createTestPglite();
  db = { query: async (text, params = []) => t.sql.query(text, params) };
  await t.pg.exec(`
    insert into "user"(id, name, email, "emailVerified") values
      ('${ADMIN}','Admin One','admin@e2e-test.example', true),
      ('${ADMIN2}','Admin Two','admin2@e2e-test.example', true),
      ('stu-a','Student A','a@e2e-test.example', true),
      ('stu-b','Student B','b@e2e-test.example', true);
    insert into admin_roles(user_id, role, university) values
      ('${ADMIN}','platform_admin', null);
    insert into student_profiles(user_id, full_name, phone, personal_email, university, department, batch, student_id, status)
      values ('stu-a','Student A','01000000001','a@e2e-test.example','Metropolitan University','CSE','60','232-115-001','active'),
             ('stu-b','Student B','01000000002','b@e2e-test.example','Metropolitan University','CSE','60','232-115-002','rejected');
    insert into verification_requests(id, user_id, status, submitted_at) values
      ('vr-a','stu-a','approved', now() - interval '3 days'),
      ('vr-b','stu-b','rejected', now() - interval '2 days');
    insert into admin_reviews(id, verification_request_id, reviewer_id, decision, note, created_at) values
      ('ar-1','vr-a','${ADMIN}','approved','ID verified against university record', now() - interval '2 days'),
      ('ar-2','vr-b','${ADMIN2}','rejected','ID does not match the application', now() - interval '1 day'),
      ('ar-3','vr-b','${ADMIN}','requested_resubmission','Please re-upload the back of the ID', now() - interval '12 hours');
    insert into audit_logs(id, actor_user_id, action, target_user_id, target_type, target_id, metadata, created_at) values
      ('al-1','${ADMIN}','application.approved','stu-a','verification_request','vr-a','{"decision":"approved"}'::jsonb, now() - interval '2 days'),
      ('al-2','${ADMIN2}','application.rejected','stu-b','verification_request','vr-b','{"decision":"rejected"}'::jsonb, now() - interval '1 day');
  `);
}

describe("Admin Review record (Q-011)", () => {
  beforeEach(seed);

  it("get returns the record with subject, reviewer, decision and audit trail", async () => {
    const rec = await getAdminReviewImpl(ADMIN, "ar-1", { db });
    assert.equal(rec.id, "ar-1");
    assert.equal(rec.verificationRequestId, "vr-a");
    assert.equal(rec.subjectUserId, "stu-a");
    assert.equal(rec.subjectName, "Student A");
    assert.equal(rec.subjectStudentId, "232-115-001");
    assert.equal(rec.subjectEmail, "a@e2e-test.example");
    assert.equal(rec.applicationStatus, "approved");
    assert.equal(rec.reviewerId, ADMIN);
    assert.equal(rec.reviewerName, "Admin One");
    assert.equal(rec.decision, "approved");
    assert.equal(rec.note, "ID verified against university record");
    assert.equal(rec.updatedAt, null, "review rows are immutable — there is no updated_at");
    assert.equal(rec.auditTrail.length, 1);
    assert.equal(rec.auditTrail[0].action, "application.approved");
    assert.equal(rec.auditTrail[0].actorId, ADMIN);
    await t.pg.close();
  });

  it("list returns newest first with filters for application, reviewer and decision", async () => {
    const all = await listAdminReviewsImpl(ADMIN, {}, { db });
    assert.deepEqual(
      all.items.map((i) => i.id),
      ["ar-3", "ar-2", "ar-1"],
    );
    const byApp = await listAdminReviewsImpl(ADMIN, { verificationRequestId: "vr-b" }, { db });
    assert.deepEqual(
      byApp.items.map((i) => i.id),
      ["ar-3", "ar-2"],
    );
    const byReviewer = await listAdminReviewsImpl(ADMIN, { reviewerId: ADMIN2 }, { db });
    assert.deepEqual(
      byReviewer.items.map((i) => i.id),
      ["ar-2"],
    );
    const byDecision = await listAdminReviewsImpl(ADMIN, { decision: "rejected" }, { db });
    assert.deepEqual(
      byDecision.items.map((i) => i.id),
      ["ar-2"],
    );
    await assert.rejects(
      listAdminReviewsImpl(ADMIN, { decision: "bogus" }, { db }),
      /INVALID_INPUT/,
    );
    await t.pg.close();
  });

  it("records are not reviewer-scoped — the admin reads a record reviewed by someone else; a non-admin is refused everywhere", async () => {
    const rec = await getAdminReviewImpl(ADMIN, "ar-2", { db });
    assert.equal(rec.reviewerId, ADMIN2);
    await assert.rejects(getAdminReviewImpl("stu-a", "ar-1", { db }), /Forbidden/);
    await assert.rejects(listAdminReviewsImpl("stu-a", {}, { db }), /Forbidden/);
    // A historical reviewer who is not (or is no longer) an admin
    // cannot read review records at all.
    await assert.rejects(getAdminReviewImpl(ADMIN2, "ar-2", { db }), /Forbidden/);
    await t.pg.close();
  });

  it("unknown review id is a 404; historical rows are preserved exactly", async () => {
    await assert.rejects(getAdminReviewImpl(ADMIN, "ar-missing", { db }), /NOT_FOUND/);
    const rec = await getAdminReviewImpl(ADMIN, "ar-2", { db });
    assert.equal(rec.note, "ID does not match the application");
    assert.equal(rec.subjectName, "Student B");
    // The requested_resubmission row on the same application does not
    // rewrite the earlier rejection — both rows survive, ordered by time.
    const byApp = await listAdminReviewsImpl(ADMIN, { verificationRequestId: "vr-b" }, { db });
    assert.equal(byApp.items.length, 2);
    assert.equal(byApp.items[1].decision, "rejected");
    await t.pg.close();
  });
});
