import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getResubmissionPrefill,
  RESUBMIT_NOT_ALLOWED,
  resubmitVerification,
  VERIFICATION_NOT_FOUND,
  type ResubmitInput,
} from "./resubmit.server.ts";
import { STUDENT_ID_TAKEN } from "./register.server.ts";
import type { DbPort } from "./register.server.ts";

const jpegFront = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const jpegBack = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 4, 5, 6]);

function baseInput(overrides: Partial<ResubmitInput> = {}): ResubmitInput {
  return {
    userId: "user-1",
    previousRequestId: "req-old",
    fullName: "Ayesha Rahman",
    studentId: "MU-123 456",
    department: "CSE",
    batch: "2023",
    front: { bytes: jpegFront, mimeType: "image/jpeg" },
    back: { bytes: jpegBack, mimeType: "image/jpeg" },
    ...overrides,
  };
}

type Scenario = {
  previous?: { id: string; user_id: string; status: string } | null;
  open?: { id: string }[];
  duplicate?: { user_id: string }[];
  profile?: Record<string, unknown> | null;
};

/** Fake transactional runner: answers lookups from the scenario, records writes. */
function fakeRunner(scenario: Scenario = {}) {
  const queries: { text: string; params: unknown[] }[] = [];
  const savedKeys: string[] = [];
  const db: DbPort = {
    query: async (text, params = []) => {
      queries.push({ text, params });
      if (text.includes("from verification_requests where id")) {
        return scenario.previous === undefined
          ? [{ id: "req-old", user_id: "user-1", status: "rejected" }]
          : scenario.previous
            ? [scenario.previous]
            : [];
      }
      if (text.includes("status in ('pending_review', 'manual_review')")) {
        return scenario.open ?? [];
      }
      if (text.includes("from student_profiles") && text.includes("status = 'active'")) {
        return scenario.duplicate ?? [];
      }
      if (text.includes("from student_profiles where user_id")) {
        return scenario.profile === undefined
          ? [
              {
                full_name: "Ayesha Rahman",
                student_id: "MU123456",
                department: "CSE",
                batch: "2023",
              },
            ]
          : scenario.profile
            ? [scenario.profile]
            : [];
      }
      return [];
    },
  };
  const run = async <T>(fn: (db: DbPort) => Promise<T>): Promise<T> => fn(db);
  const storage = {
    save: async (input: { key: string }) => {
      savedKeys.push(input.key);
      return { key: input.key };
    },
  };
  return { run, queries, savedKeys, storage };
}

describe("resubmitVerification", () => {
  it("creates a NEW request, preserves the old decision, resets the profile to pending_review", async () => {
    const { run, queries, savedKeys, storage } = fakeRunner();
    const result = await resubmitVerification(baseInput(), { db: run, storage });

    assert.equal(result.status, "pending_review");
    assert.equal(result.previousRequestId, "req-old");
    assert.ok(result.verificationRequestId);
    assert.notEqual(result.verificationRequestId, "req-old");

    // New request row inserted (new id); the old row is NEVER updated.
    const inserts = queries.filter((q) => q.text.includes("insert into verification_requests"));
    assert.equal(inserts.length, 1);
    assert.equal(inserts[0].params[0], result.verificationRequestId);
    assert.ok(!queries.some((q) => q.text.includes("update verification_requests")));

    // Profile corrected + reopened, rejection reason cleared.
    const profileUpdate = queries.find((q) => q.text.includes("update student_profiles"));
    assert.ok(profileUpdate);
    assert.equal(profileUpdate?.params[0], "Ayesha Rahman");
    assert.equal(profileUpdate?.params[1], "MU123456"); // normalised ID
    assert.ok(String(profileUpdate?.text).includes("status = 'pending_review'"));
    assert.ok(String(profileUpdate?.text).includes("rejection_reason = null"));

    // Audit row links old -> new.
    const audit = queries.find((q) => q.text.includes("insert into audit_logs"));
    assert.ok(audit);
    assert.ok(String(audit?.params[2]).includes("req-old"));
    assert.ok(String(audit?.params[2]).includes(result.verificationRequestId));

    // Both new images stored against the NEW request id.
    assert.equal(savedKeys.length, 2);
    assert.ok(savedKeys.every((k) => k.includes(result.verificationRequestId)));
    assert.ok(savedKeys.some((k) => k.endsWith("/front")));
    assert.ok(savedKeys.some((k) => k.endsWith("/back")));
  });

  it("records Gemini consent on the new request when ticked, false/null otherwise", async () => {
    const { run, queries, storage } = fakeRunner();
    const consented = await resubmitVerification(
      { ...baseInput(), geminiConsent: true },
      { db: run, storage },
    );
    const insert = queries.find((q) => q.text.includes("insert into verification_requests"));
    assert.equal(insert?.params[0], consented.verificationRequestId);
    assert.equal(insert?.params[3], true, "gemini_consent must be true");
    assert.ok(typeof insert?.params[4] === "string", "gemini_consent_at must be set");

    const { run: run2, queries: queries2, storage: storage2 } = fakeRunner();
    await resubmitVerification(baseInput(), { db: run2, storage: storage2 });
    const insert2 = queries2.find((q) =>
      q.text.includes("insert into verification_requests"),
    );
    assert.equal(insert2?.params[3], false, "gemini_consent must be false by default");
    assert.equal(insert2?.params[4], null, "gemini_consent_at must be null without consent");
  });

  it("unknown previous request -> 404 VERIFICATION_NOT_FOUND, nothing written", async () => {
    const { run, queries, storage } = fakeRunner({ previous: null });
    await assert.rejects(
      () => resubmitVerification(baseInput(), { db: run, storage }),
      (err: unknown) => {
        assert.equal((err as { code: string }).code, VERIFICATION_NOT_FOUND);
        assert.equal((err as { status: number }).status, 404);
        return true;
      },
    );
    assert.ok(!queries.some((q) => q.text.includes("insert into verification_requests")));
  });

  it("previous request belonging to another user -> 404", async () => {
    const { run, storage } = fakeRunner({
      previous: { id: "req-old", user_id: "user-2", status: "rejected" },
    });
    await assert.rejects(
      () => resubmitVerification(baseInput(), { db: run, storage }),
      (err: unknown) => {
        assert.equal((err as { code: string }).code, VERIFICATION_NOT_FOUND);
        return true;
      },
    );
  });

  it("previous request not rejected (still pending) -> 409 RESUBMIT_NOT_ALLOWED", async () => {
    const { run, storage } = fakeRunner({
      previous: { id: "req-old", user_id: "user-1", status: "pending_review" },
    });
    await assert.rejects(
      () => resubmitVerification(baseInput(), { db: run, storage }),
      (err: unknown) => {
        assert.equal((err as { code: string }).code, RESUBMIT_NOT_ALLOWED);
        assert.equal((err as { status: number }).status, 409);
        return true;
      },
    );
  });

  it("another VERIFIED student holds the corrected ID -> 409 STUDENT_ID_TAKEN", async () => {
    const { run, storage } = fakeRunner({ duplicate: [{ user_id: "user-9" }] });
    await assert.rejects(
      () => resubmitVerification(baseInput(), { db: run, storage }),
      (err: unknown) => {
        assert.equal((err as { code: string }).code, STUDENT_ID_TAKEN);
        assert.equal((err as { status: number }).status, 409);
        return true;
      },
    );
  });

  it("SEC-33: suspended caller -> 403 ACCOUNT_SUSPENDED, no new request, no profile flip, no upload", async () => {
    const { run, queries, savedKeys, storage } = fakeRunner({
      profile: {
        full_name: "Ayesha Rahman",
        student_id: "MU123456",
        department: "CSE",
        batch: "2023",
        status: "suspended",
      },
    });
    await assert.rejects(
      () => resubmitVerification(baseInput(), { db: run, storage }),
      (err: unknown) => {
        assert.equal((err as { code: string }).code, "ACCOUNT_SUSPENDED");
        assert.equal((err as { status: number }).status, 403);
        return true;
      },
    );
    // Nothing was created or flipped: the suspended check runs before
    // the open-request check and the inserts.
    assert.ok(!queries.some((q) => q.text.includes("insert into verification_requests")));
    assert.ok(!queries.some((q) => q.text.includes("update student_profiles")));
    assert.ok(!queries.some((q) => q.text.includes("insert into audit_logs")));
    assert.equal(savedKeys.length, 0);
  });

  it("a different, unverified ID does not block the resubmission", async () => {
    const { run, storage } = fakeRunner({ duplicate: [] });
    const result = await resubmitVerification(
      baseInput({ studentId: "MU-999 888" }),
      { db: run, storage },
    );
    assert.equal(result.status, "pending_review");
  });

  it("identical front/back images -> 400, no database call at all", async () => {
    const { run, queries, storage } = fakeRunner();
    await assert.rejects(
      () =>
        resubmitVerification(baseInput({ back: { bytes: jpegFront, mimeType: "image/jpeg" } }), {
          db: run,
          storage,
        }),
      (err: unknown) => {
        assert.equal((err as { code: string }).code, "ID_CARD_SAME_IMAGE");
        assert.equal((err as { status: number }).status, 400);
        return true;
      },
    );
    assert.equal(queries.length, 0);
  });

  it("runVerification hook receives the new request + normalised identity and its decision is returned", async () => {
    // The hook runs only when the Gemini gate is open (flag on AND
    // consent recorded) — open it explicitly for this test.
    const savedFlag = process.env.GEMINI_ID_VERIFICATION_ENABLED;
    process.env.GEMINI_ID_VERIFICATION_ENABLED = "true";
    try {
      const { run, storage } = fakeRunner();
      let seen: unknown = null;
      const result = await resubmitVerification(
        { ...baseInput(), geminiConsent: true },
        {
          db: run,
          storage,
          runVerification: async (args) => {
            seen = args;
            return {
              decision: "PENDING_REVIEW",
              reasons: ["manual-check"],
              fieldEvidence: [],
              verificationRequestId: args.verificationRequestId,
            };
          },
        },
      );
      const hookArgs = seen as { verificationRequestId: string; registration: { studentId: string } };
      assert.equal(hookArgs.verificationRequestId, result.verificationRequestId);
      assert.equal(hookArgs.registration.studentId, "MU123456");
      assert.equal(result.verificationDecision?.decision, "PENDING_REVIEW");
    } finally {
      if (savedFlag === undefined) delete process.env.GEMINI_ID_VERIFICATION_ENABLED;
      else process.env.GEMINI_ID_VERIFICATION_ENABLED = savedFlag;
    }
  });

  it("upload failure after the create committed reports the partial resubmission, not a bare failure", async () => {
    const { run, queries } = fakeRunner();
    const failingStorage = {
      save: async () => {
        throw new Error("R2 upload failed (HTTP 503)");
      },
    };
    await assert.rejects(
      () => resubmitVerification(baseInput(), { db: run, storage: failingStorage }),
      (err: unknown) => {
        const partial = (err as { partialResubmission?: unknown }).partialResubmission as
          | { userId: string; verificationRequestId: string; previousRequestId: string }
          | undefined;
        assert.equal((err as { code: string }).code, "STORAGE_UPLOAD_FAILED");
        assert.equal((err as { status: number }).status, 503);
        assert.ok(partial, "partialResubmission must be present");
        assert.equal(partial?.userId, "user-1");
        assert.equal(partial?.previousRequestId, "req-old");
        assert.ok(partial?.verificationRequestId);
        assert.notEqual(partial?.verificationRequestId, "req-old");
        // The new request row WAS created (the partial state is real).
        const created = queries.find((q) =>
          q.text.includes("insert into verification_requests"),
        );
        assert.ok(created);
        assert.equal(created?.params[0], partial?.verificationRequestId);
        return true;
      },
    );
  });

  it("storage-not-configured upload failure also carries the partial resubmission", async () => {
    const { run } = fakeRunner();
    // No storage at all: uploadIdDocuments throws STORAGE_NOT_CONFIGURED.
    await assert.rejects(
      () => resubmitVerification(baseInput(), { db: run, storage: null }),
      (err: unknown) => {
        assert.equal((err as { code: string }).code, "STORAGE_NOT_CONFIGURED");
        const partial = (err as { partialResubmission?: unknown }).partialResubmission as
          | { verificationRequestId: string }
          | undefined;
        assert.ok(partial?.verificationRequestId);
        return true;
      },
    );
  });
});

describe("getResubmissionPrefill", () => {
  it("returns only non-sensitive fields the user originally entered", async () => {
    const db: DbPort = {
      query: async (text, _params = []) => {
        if (text.includes("from verification_requests where id")) {
          return [{ id: "req-old", user_id: "user-1", status: "rejected" }];
        }
        if (text.includes("from student_profiles where user_id")) {
          return [
            { full_name: "Ayesha Rahman", student_id: "MU123456", department: "CSE", batch: "2023" },
          ];
        }
        return [];
      },
    };
    const prefill = await getResubmissionPrefill("user-1", "req-old", { db });
    assert.deepEqual(prefill, {
      fullName: "Ayesha Rahman",
      studentId: "MU123456",
      department: "CSE",
      batch: "2023",
    });
    // No phone / email / password ever comes back.
    assert.ok(!("phone" in prefill || "email" in prefill || "password" in prefill));
  });

  it("foreign request -> 404", async () => {
    const db: DbPort = {
      query: async () => [{ id: "req-old", user_id: "user-2", status: "rejected" }],
    };
    await assert.rejects(
      () => getResubmissionPrefill("user-1", "req-old", { db }),
      (err: unknown) => {
        assert.equal((err as { code: string }).code, VERIFICATION_NOT_FOUND);
        return true;
      },
    );
  });
});

describe("server functions never import demo data", () => {
  it("no *.server.ts under src/lib imports src/data/demo", () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
    const libDir = join(root, "src", "lib");
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && entry.name.endsWith(".server.ts")) {
          const text = readFileSync(full, "utf8");
          if (/(from\s+["']@\/data\/demo["']|from\s+["'].*data\/demo["'])/.test(text)) {
            offenders.push(full);
          }
        }
      }
    };
    walk(libDir);
    assert.deepEqual(offenders, []);
  });
});
