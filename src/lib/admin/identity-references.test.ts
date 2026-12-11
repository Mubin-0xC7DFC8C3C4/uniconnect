/**
 * Restricted identity reference tests (Q-007, migration 0036).
 *
 * Against the host PGLite DB (all migrations). Covered: reference
 * form (`rir_` + 26 lowercase base32 chars, 128-bit entropy);
 * uniqueness (two subjects get different references, DB UNIQUE on
 * both columns); one reference per person ever (re-mint returns the
 * existing one); platform-admin-only resolve (non-admin 403);
 * per-reveal audit row; revoked reference refuses with an explicit
 * error and no person; unknown/malformed reference is a 404;
 * purpose is required; revocation keeps the row; mint-on-
 * anonymization integration (approve a deletion request → a
 * reference exists for that user, returned on the decision, and
 * recorded in the approval audit metadata).
 *
 * No live DB, no production data, no push, no deploy.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createTestPglite } from "../test-pglite.ts";
import type { PGlite } from "@electric-sql/pglite";
import type { DbPort } from "./deletion-requests.server.ts";
import {
  generateIdentityReference,
  isValidIdentityReference,
  mintIdentityReference,
  resolveIdentityReference,
  revokeIdentityReference,
  IdentityReferenceError,
} from "./identity-references.server.ts";
import {
  decideDeletionRequestImpl,
} from "./deletion-requests.server.ts";

function assertRefError(err: unknown, code: string, status: number): void {
  assert.ok(err instanceof IdentityReferenceError, `expected IdentityReferenceError, got ${err}`);
  assert.equal((err as IdentityReferenceError).code, code);
  assert.equal((err as IdentityReferenceError).status, status);
}

describe("identity references (Q-007)", () => {
  let pg: PGlite;
  let db: DbPort;
  let adminId: string;
  let subjectId: string;

  beforeEach(async () => {
    ({ pg } = await createTestPglite());
    db = {
      query: async (text, params = []) => (await pg.query(text, params)).rows as Record<string, unknown>[],
    };
    adminId = randomUUID();
    subjectId = randomUUID();
    await db.query(`insert into "user" (id, name, email, "emailVerified") values ($1, 'Admin', $2, true)`, [
      adminId,
      `admin-${adminId.slice(0, 8)}@example.com`,
    ]);
    await db.query(`insert into "user" (id, name, email, "emailVerified") values ($1, 'Subject', $2, true)`, [
      subjectId,
      `subject-${subjectId.slice(0, 8)}@example.com`,
    ]);
    await db.query(`insert into admin_roles (user_id, role, granted_at) values ($1, 'platform_admin', now())`, [adminId]);
  });

  it("generates rir_ references: 128-bit, lowercase base32, no personal data", async () => {
    const seen = new Set<string>();
    for (let i = 0; i < 100; i += 1) {
      const ref = generateIdentityReference();
      assert.ok(isValidIdentityReference(ref), ref);
      assert.ok(!seen.has(ref), "duplicate reference generated");
      seen.add(ref);
      assert.ok(!ref.includes("subject") && !ref.includes("admin"));
    }
    assert.equal(isValidIdentityReference("rir_"), false);
    assert.equal(isValidIdentityReference("rir_AAAAAAAAAAAAAAAAAAAAAAAAAA"), false); // uppercase
    assert.equal(isValidIdentityReference("rir_abcdefghij234567abcdefghij"), true);
    assert.equal(isValidIdentityReference("not-a-reference"), false);
  });

  it("one reference per person: re-mint returns the existing one", async () => {
    const first = await mintIdentityReference(db, { subjectUserId: subjectId, subjectKind: "faculty", createdBy: adminId });
    assert.equal(first.created, true);
    const second = await mintIdentityReference(db, { subjectUserId: subjectId, subjectKind: "faculty", createdBy: adminId });
    assert.equal(second.created, false);
    assert.equal(second.reference, first.reference);
    const rows = await db.query(`select count(*) as n from identity_references where subject_user_id = $1`, [subjectId]);
    assert.equal(Number((rows[0] as Record<string, unknown>).n), 1);
  });

  it("two subjects get different references (unique on reference)", async () => {
    const otherId = randomUUID();
    await db.query(`insert into "user" (id, name, email, "emailVerified") values ($1, 'Other', $2, true)`, [
      otherId,
      `other-${otherId.slice(0, 8)}@example.com`,
    ]);
    const a = await mintIdentityReference(db, { subjectUserId: subjectId, subjectKind: "faculty", createdBy: adminId });
    const b = await mintIdentityReference(db, { subjectUserId: otherId, subjectKind: "student", createdBy: adminId });
    assert.notEqual(a.reference, b.reference);
  });

  it("resolve: admin-only, per-reveal audit, purpose required", async () => {
    const { reference } = await mintIdentityReference(db, { subjectUserId: subjectId, subjectKind: "faculty", createdBy: adminId });
    const nonAdmin = randomUUID();
    await db.query(`insert into "user" (id, name, email, "emailVerified") values ($1, 'Nope', $2, true)`, [
      nonAdmin,
      `nope-${nonAdmin.slice(0, 8)}@example.com`,
    ]);
    let caught: unknown = null;
    try {
      await resolveIdentityReference(nonAdmin, reference, "test", { db });
    } catch (err) {
      caught = err;
    }
    assertRefError(caught, "FORBIDDEN", 403);
    caught = null;
    try {
      await resolveIdentityReference(adminId, reference, "   ", { db });
    } catch (err) {
      caught = err;
    }
    assertRefError(caught, "PURPOSE_REQUIRED", 400);
    const resolved = await resolveIdentityReference(adminId, reference, "responding to a student appeal", { db });
    assert.deepEqual(resolved, { subjectUserId: subjectId, subjectKind: "faculty" });
    const audits = await db.query(
      `select metadata from audit_logs where action = 'identity.reference_revealed' and target_id = $1`,
      [reference],
    );
    assert.equal(audits.length, 1);
    assert.equal((audits[0] as Record<string, unknown>).metadata !== null, true);
  });

  it("resolve: unknown reference is a 404; revoked is an explicit 410, never a person", async () => {
    const { reference } = await mintIdentityReference(db, { subjectUserId: subjectId, subjectKind: "faculty", createdBy: adminId });
    let caught: unknown = null;
    try {
      await resolveIdentityReference(adminId, "rir_abcdefghij234567abcdefghij2", "test", { db });
    } catch (err) {
      caught = err;
    }
    assertRefError(caught, "NOT_FOUND", 404);
    const { revoked } = await revokeIdentityReference(adminId, reference, "subject asked for the reference to be retired", { db });
    assert.equal(revoked, true);
    caught = null;
    try {
      await resolveIdentityReference(adminId, reference, "test", { db });
    } catch (err) {
      caught = err;
    }
    assertRefError(caught, "REFERENCE_REVOKED", 410);
    // The row is KEPT with revoked_at set — old audit rows stay interpretable.
    const rows = await db.query(`select revoked_at, revoked_reason from identity_references where reference = $1`, [reference]);
    assert.equal(rows.length, 1);
    assert.ok((rows[0] as Record<string, unknown>).revoked_at !== null);
    // Revoking again is a no-op success; resolving a revoked one still refuses.
    assert.deepEqual(await revokeIdentityReference(adminId, reference, "again", { db }), { revoked: false });
  });

  it("mint-on-anonymization: approving a deletion request mints the reference in-transaction", async () => {
    // Seed the precondition the faculty service leaves behind:
    // a SUSPENDED faculty profile + a PENDING deletion request
    // (column shapes copied from deletion-requests.test.ts).
    const profileId = randomUUID();
    const now = new Date().toISOString();
    await db.query(
      `insert into fac_faculty_profiles (id, user_id, designation, department, phone, approval_status, reviewed_by, reviewed_at, review_reason, created_at, updated_at)
       values ($1, $2, 'Lecturer', 'CSE', '+8801712000001', 'SUSPENDED', $2, $3, 'Account deletion requested by faculty member', $3, $3)`,
      [profileId, subjectId, now],
    );
    const requestId = randomUUID();
    await db.query(
      `insert into faculty_deletion_requests (id, user_id, faculty_profile_id, status, reason, requested_at, created_at, updated_at)
       values ($1, $2, $3, 'pending', 'Leaving the university', $4, $4, $4)`,
      [requestId, subjectId, profileId, now],
    );
    const transact = async <T>(fn: (txDb: DbPort) => Promise<T>): Promise<T> =>
      pg.transaction(async (tx) => {
        const txDb: DbPort = {
          query: async (text, params = []) => (await tx.query(text, params)).rows as Record<string, unknown>[],
        };
        return fn(txDb);
      });
    const result = await decideDeletionRequestImpl(adminId, requestId, "approve", "owner reviewed", {
      db,
      transact,
      storage: { delete: async () => {} },
    });
    assert.equal(result.status, "approved");
    assert.ok(result.identityReference, "approval must return the minted reference");
    assert.ok(isValidIdentityReference(result.identityReference!));
    const rows = await db.query(`select subject_user_id from identity_references where reference = $1`, [
      result.identityReference,
    ]);
    assert.equal(rows.length, 1);
    assert.equal(String((rows[0] as Record<string, unknown>).subject_user_id), subjectId);
    const approval = await db.query(
      `select metadata from audit_logs where action = 'faculty.deletion_request.approved' and target_id = $1`,
      [requestId],
    );
    assert.equal(approval.length, 1);
    const metadata = (approval[0] as Record<string, unknown>).metadata as { identityReference?: string };
    assert.equal(metadata.identityReference, result.identityReference);
  });
});
