import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  AdminForbiddenError,
  suspendStudentImpl,
  type DbPort,
  type SuspendStudentInput,
} from "./suspend.server.ts";
import { normalizeSuspendInput } from "./review-decisions.ts";

// SEC-33 — the admin suspend operation, built together with the live
// student-side check (`requireActiveStudent`). All fixtures are
// synthetic (`admin-1`, `student-1`, `Metropolitan University`); no
// real student data is ever used.

type Scenario = {
  admin?: { role: string; university: string | null } | null;
  profile?: { user_id: string; status: string; university: string | null } | null;
  /** False simulates a concurrent suspend winning the race (CTE: 0 rows). */
  suspendWins?: boolean;
};

/** Fake DbPort: answers the role + profile lookups, models the CTE. */
function fakeDb(scenario: Scenario = {}) {
  const queries: { text: string; params: unknown[] }[] = [];
  const admin = scenario.admin === undefined
    ? { role: "platform_admin", university: null }
    : scenario.admin;
  const profile = scenario.profile === undefined
    ? { user_id: "student-1", status: "active", university: "Metropolitan University" }
    : scenario.profile;
  const db: DbPort = {
    query: async (text, params = []) => {
      queries.push({ text, params });
      if (text.includes("from admin_roles")) {
        return admin ? [{ role: admin.role, university: admin.university }] : [];
      }
      if (text.includes("from student_profiles")) {
        return profile ? [profile] : [];
      }
      if (text.includes("update student_profiles")) {
        // The single-statement CTE: only lands when the profile is
        // still active at write time.
        return scenario.suspendWins === false
          ? []
          : [{ user_id: "student-1", status: "suspended" }];
      }
      return [];
    },
  };
  return { db, queries };
}

function input(overrides: Partial<SuspendStudentInput> = {}): SuspendStudentInput {
  return { userId: "student-1", reason: "Repeated policy violations", ...overrides };
}

describe("suspendStudentImpl — happy path", () => {
  it("platform_admin suspends an active student: one CTE flips the profile, audits, revokes sessions", async () => {
    const { db, queries } = fakeDb();
    const result = await suspendStudentImpl(input(), "admin-1", { db });
    assert.deepEqual(result, { userId: "student-1", status: "suspended" });

    // Exactly three DB calls: role lookup, profile lookup, ONE CTE.
    assert.equal(queries.length, 3);
    const cte = queries[2];
    assert.match(cte.text, /update student_profiles/);
    assert.match(cte.text, /set status = 'suspended'/);
    assert.match(cte.text, /where user_id = \$1 and status = 'active'/);
    assert.match(cte.text, /insert into audit_logs/);
    assert.match(cte.text, /'student\.suspended'/);
    assert.match(cte.text, /'student_profile'/);
    assert.match(cte.text, /delete from "session"/);
    // Params: [target user, acting admin, audit metadata JSON].
    assert.equal(cte.params[0], "student-1");
    assert.equal(cte.params[1], "admin-1");
    const metadata = JSON.parse(String(cte.params[2])) as {
      reason: string | null;
      previousStatus: string;
    };
    assert.equal(metadata.reason, "Repeated policy violations");
    assert.equal(metadata.previousStatus, "active");
  });

  it("empty reason is allowed and stored as null in the audit metadata", async () => {
    const { db, queries } = fakeDb();
    await suspendStudentImpl(input({ reason: "" }), "admin-1", { db });
    const cte = queries[2];
    const metadata = JSON.parse(String(cte.params[2])) as { reason: string | null };
    assert.equal(metadata.reason, null);
  });

  it("university_moderator suspends a student of their own university", async () => {
    const { db } = fakeDb({
      admin: { role: "university_moderator", university: "Metropolitan University" },
    });
    const result = await suspendStudentImpl(input(), "admin-1", { db });
    assert.equal(result.status, "suspended");
  });
});

describe("suspendStudentImpl — refusals", () => {
  it("signed-in non-admin -> 403 AdminForbiddenError, no profile write", async () => {
    const { db, queries } = fakeDb({ admin: null });
    await assert.rejects(
      () => suspendStudentImpl(input(), "admin-1", { db }),
      (err: unknown) => {
        assert.ok(err instanceof AdminForbiddenError);
        assert.equal((err as { status: number }).status, 403);
        return true;
      },
    );
    assert.ok(!queries.some((q) => q.text.includes("update student_profiles")));
  });

  it("unknown role string in admin_roles -> 403 (a row with a bad role is not an admin)", async () => {
    const { db } = fakeDb({ admin: { role: "super_user", university: null } });
    await assert.rejects(
      () => suspendStudentImpl(input(), "admin-1", { db }),
      (err: unknown) => {
        assert.ok(err instanceof AdminForbiddenError);
        return true;
      },
    );
  });

  it("moderator with NULL university -> 403 (never treated as unscoped)", async () => {
    const { db } = fakeDb({
      admin: { role: "university_moderator", university: null },
    });
    await assert.rejects(
      () => suspendStudentImpl(input(), "admin-1", { db }),
      (err: unknown) => {
        assert.ok(err instanceof AdminForbiddenError);
        return true;
      },
    );
  });

  it("moderator suspending another university's student -> 403, no write", async () => {
    const { db, queries } = fakeDb({
      admin: { role: "university_moderator", university: "Other University" },
    });
    await assert.rejects(
      () => suspendStudentImpl(input(), "admin-1", { db }),
      (err: unknown) => {
        assert.ok(err instanceof AdminForbiddenError);
        return true;
      },
    );
    assert.ok(!queries.some((q) => q.text.includes("update student_profiles")));
  });

  it("target has no student profile -> STUDENT_NOT_FOUND, no write", async () => {
    const { db, queries } = fakeDb({ profile: null });
    await assert.rejects(
      () => suspendStudentImpl(input(), "admin-1", { db }),
      /STUDENT_NOT_FOUND/,
    );
    assert.ok(!queries.some((q) => q.text.includes("update student_profiles")));
  });

  it("already suspended -> ALREADY_SUSPENDED, no write", async () => {
    const { db, queries } = fakeDb({
      profile: { user_id: "student-1", status: "suspended", university: "Metropolitan University" },
    });
    await assert.rejects(
      () => suspendStudentImpl(input(), "admin-1", { db }),
      /ALREADY_SUSPENDED/,
    );
    assert.ok(!queries.some((q) => q.text.includes("update student_profiles")));
  });

  it("pending / rejected target -> STUDENT_NOT_ACTIVE, no write", async () => {
    for (const status of ["pending_review", "rejected"]) {
      const { db, queries } = fakeDb({
        profile: { user_id: "student-1", status, university: "Metropolitan University" },
      });
      await assert.rejects(
        () => suspendStudentImpl(input(), "admin-1", { db }),
        /STUDENT_NOT_ACTIVE/,
      );
      assert.ok(!queries.some((q) => q.text.includes("update student_profiles")));
    }
  });

  it("reason over 1000 chars -> REASON_TOO_LONG, no write", async () => {
    const { db, queries } = fakeDb();
    await assert.rejects(
      () => suspendStudentImpl(input({ reason: "x".repeat(1001) }), "admin-1", { db }),
      /REASON_TOO_LONG/,
    );
    assert.ok(!queries.some((q) => q.text.includes("update student_profiles")));
  });

  it("concurrent suspend wins the race (CTE returns 0 rows) -> ALREADY_SUSPENDED", async () => {
    const { db, queries } = fakeDb({ suspendWins: false });
    await assert.rejects(
      () => suspendStudentImpl(input(), "admin-1", { db }),
      /ALREADY_SUSPENDED/,
    );
    // The CTE DID run (the guard decided it) — exactly once.
    assert.equal(queries.filter((q) => q.text.includes("update student_profiles")).length, 1);
  });
});

describe("normalizeSuspendInput (pure)", () => {
  it("trims the user id, keeps the reason, defaults a missing reason to ''", () => {
    assert.deepEqual(normalizeSuspendInput({ userId: "  student-1 ", reason: "  late  " }), {
      userId: "student-1",
      reason: "  late  ",
    });
    assert.deepEqual(normalizeSuspendInput({ userId: "student-1" }), {
      userId: "student-1",
      reason: "",
    });
  });

  it("empty user id throws INVALID_INPUT", () => {
    assert.throws(() => normalizeSuspendInput({ userId: "   " }), /INVALID_INPUT/);
    assert.throws(() => normalizeSuspendInput({}), /INVALID_INPUT/);
  });
});

describe("review.functions.ts — suspendStudent wrapper (source pin; wrapper not importable under plain node)", () => {
  it("is behind authMiddleware, runs the sensitive rate limit, dynamically imports ./suspend.server", () => {
    const functionsSrc = readFileSync(
      new URL("./review.functions.ts", import.meta.url),
      "utf8",
    );
    const start = functionsSrc.indexOf("export const suspendStudent");
    assert.ok(start >= 0, "suspendStudent wrapper not found");
    const block = functionsSrc.slice(start);
    assert.match(block, /\.middleware\(\[authMiddleware\]\)/);
    assert.match(block, /normalizeSuspendInput/);
    assert.match(block, /checkAdminSensitiveRateLimit\(context\.userId\)/);
    assert.match(block, /await import\("\.\/suspend\.server"\)/);
    assert.match(block, /suspendStudentImpl\(data, context\.userId\)/);
  });
});
