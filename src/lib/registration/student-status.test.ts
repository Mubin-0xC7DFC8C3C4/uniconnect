import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  ACCOUNT_NOT_ACTIVE,
  ACCOUNT_SUSPENDED,
  ACCOUNT_SUSPENDED_MESSAGE,
  requireActiveStudent,
  StudentNotActiveError,
  StudentSuspendedError,
  type DbPort,
} from "./student-status.server.ts";

// SEC-33 — the live suspended-status check student server functions use.
// All fixtures are synthetic; no real student data is ever used.

function fakeDb(profileStatus: string | null): {
  db: DbPort;
  queries: { text: string; params: unknown[] }[];
} {
  const queries: { text: string; params: unknown[] }[] = [];
  const db: DbPort = {
    query: async (text, params = []) => {
      queries.push({ text, params });
      if (text.includes("from student_profiles")) {
        return profileStatus === null ? [] : [{ status: profileStatus }];
      }
      return [];
    },
  };
  return { db, queries };
}

describe("requireActiveStudent (SEC-33)", () => {
  it("suspended profile -> 403 ACCOUNT_SUSPENDED with the contact-admin message", async () => {
    const { db, queries } = fakeDb("suspended");
    await assert.rejects(
      () => requireActiveStudent("user-1", db),
      (err: unknown) => {
        assert.ok(err instanceof StudentSuspendedError);
        assert.equal((err as { code: string }).code, ACCOUNT_SUSPENDED);
        assert.equal((err as { status: number }).status, 403);
        assert.equal((err as Error).message, ACCOUNT_SUSPENDED_MESSAGE);
        return true;
      },
    );
    // The check reads the CURRENT status from the database, by user id.
    assert.equal(queries.length, 1);
    assert.match(queries[0].text, /from student_profiles/);
    assert.match(queries[0].text, /where user_id = \$1/);
    assert.deepEqual(queries[0].params, ["user-1"]);
  });

  it("active profiles pass; pending_review / rejected / suspended refuse", async () => {
    const { db } = fakeDb("active");
    await requireActiveStudent("user-1", db);
    for (const status of ["pending_review", "rejected"]) {
      const { db: db2 } = fakeDb(status);
      await assert.rejects(
        () => requireActiveStudent("user-1", db2),
        (err: unknown) => {
          assert.ok(err instanceof StudentNotActiveError);
          assert.equal((err as { code: string }).code, ACCOUNT_NOT_ACTIVE);
          assert.equal((err as { status: number }).status, 403);
          return true;
        },
      );
    }
  });

  it("missing profile row does not block (no status to enforce)", async () => {
    const { db } = fakeDb(null);
    await requireActiveStudent("user-1", db);
  });

  it("a profile row with no status value does not block", async () => {
    const db: DbPort = {
      query: async () => [{ full_name: "Ayesha Rahman" }],
    };
    await requireActiveStudent("user-1", db);
  });
});
