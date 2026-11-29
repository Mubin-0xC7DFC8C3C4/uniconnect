import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  canonicalDepartment,
  decideAndRecordVerification,
  decideVerification,
  normalizeName,
  normalizeStudentId,
  validityIsExpired,
  type VerificationDb,
} from "./verify-id.server.ts";
import type { GeminiAnalysis } from "./gemini.server.ts";

type AnalysisOverrides = {
  front?: Partial<GeminiAnalysis["front"]> & {
    fieldConfidence?: Partial<GeminiAnalysis["front"]["fieldConfidence"]>;
  };
  back?: Partial<GeminiAnalysis["back"]>;
  checks?: Partial<GeminiAnalysis["checks"]>;
  overallConfidence?: number;
  verdict?: GeminiAnalysis["verdict"];
  reasons?: string[];
};

function analysis(overrides: AnalysisOverrides = {}): GeminiAnalysis {
  const base: GeminiAnalysis = {
    front: {
      readable: true,
      studentId: "MU123456",
      fullName: "Ayesha Rahman",
      university: "Metropolitan University",
      department: "Computer Science and Engineering",
      batch: "2023",
      address: "Sylhet",
      validity: "2027-06-30",
      fieldConfidence: {
        studentId: 0.95,
        fullName: 0.93,
        university: 0.97,
        department: 0.9,
        batch: 0.85,
      },
    },
    back: {
      readable: true,
      university: "Metropolitan University",
      address: "Sylhet",
      validity: "2027-06-30",
      expired: false,
    },
    checks: {
      sameImageTwice: false,
      looksLikeIdCard: true,
      blankOrUnrelated: false,
      possibleManipulationSignals: [],
      manipulationConfidence: 0.05,
    },
    overallConfidence: 0.92,
    verdict: "AUTO_VERIFY",
    reasons: [],
  };
  return {
    ...base,
    ...overrides,
    front: {
      ...base.front,
      ...(overrides.front ?? {}),
      fieldConfidence: {
        ...base.front.fieldConfidence,
        ...(overrides.front?.fieldConfidence ?? {}),
      },
    },
    back: { ...base.back, ...(overrides.back ?? {}) },
    checks: { ...base.checks, ...(overrides.checks ?? {}) },
  };
}

const registration = {
  fullName: "Ayesha Rahman",
  studentId: "MU-123 456",
  department: "Computer Science and Engineering",
  batch: "2023",
};

describe("normalisation", () => {
  it("studentId: trim/uppercase/strip spaces-hyphens", () => {
    assert.equal(normalizeStudentId("mu-123 456"), "MU123456");
    assert.equal(normalizeStudentId("  MU123456 "), "MU123456");
  });

  it("name: case/whitespace/punctuation-insensitive", () => {
    assert.equal(normalizeName("  ayesha   rahman."), "AYESHA RAHMAN");
  });

  it("department aliases: CSE equals the full form", () => {
    assert.equal(canonicalDepartment("CSE"), canonicalDepartment("Computer Science & Engineering"));
    assert.equal(canonicalDepartment("EEE"), "ELECTRICAL AND ELECTRONIC ENGINEERING");
  });

  it("validity: past dates are expired, future/unparseable are not", () => {
    assert.equal(validityIsExpired("2020-01-01"), true);
    assert.equal(validityIsExpired("2999-01-01"), false);
    assert.equal(validityIsExpired("not a date"), false);
    assert.equal(validityIsExpired(null), false);
  });
});

describe("decideVerification", () => {
  it("AUTO_VERIFY when every gate passes", () => {
    const result = decideVerification({ registration, gemini: analysis() });
    assert.equal(result.decision, "AUTO_VERIFY");
    assert.deepEqual(result.reasons, []);
  });

  it("AUTO_VERIFY despite a different address (address never gates identity)", () => {
    const result = decideVerification({
      registration,
      gemini: analysis({
        front: { address: "Dhanmondi, Dhaka" },
        back: { address: "Chattogram" },
      }),
    });
    assert.equal(result.decision, "AUTO_VERIFY");
  });

  it("AUTO_VERIFY when the card says CSE and registration has the full form", () => {
    const result = decideVerification({
      registration,
      gemini: analysis({ front: { department: "CSE" } }),
    });
    assert.equal(result.decision, "AUTO_VERIFY");
  });

  it("HARD_MISMATCH on a confidently different student ID", () => {
    const result = decideVerification({
      registration,
      gemini: analysis({ front: { studentId: "MU999999" } }),
    });
    assert.equal(result.decision, "HARD_MISMATCH");
    assert.ok(result.reasons.includes("student_id_mismatch"));
  });

  it("HARD_MISMATCH on a confidently different name", () => {
    const result = decideVerification({
      registration,
      gemini: analysis({ front: { fullName: "Karim Uddin" } }),
    });
    assert.equal(result.decision, "HARD_MISMATCH");
    assert.ok(result.reasons.includes("name_mismatch"));
  });

  it("HARD_MISMATCH when the card is confidently expired", () => {
    const result = decideVerification({
      registration,
      gemini: analysis({ back: { expired: true, validity: "2020-06-30" } }),
    });
    assert.equal(result.decision, "HARD_MISMATCH");
    assert.ok(result.reasons.includes("card_expired"));
  });

  it("HARD_MISMATCH on a duplicate verified student ID", () => {
    const result = decideVerification({
      registration,
      gemini: analysis(),
      duplicateVerifiedStudentId: true,
    });
    assert.equal(result.decision, "HARD_MISMATCH");
    assert.ok(result.reasons.includes("duplicate_student_id"));
  });

  it("PENDING_REVIEW (not hard) on a low-confidence student ID", () => {
    const result = decideVerification({
      registration,
      gemini: analysis({
        front: {
          studentId: null,
          fieldConfidence: {
            studentId: 0.2,
            fullName: 0.93,
            university: 0.97,
            department: 0.9,
            batch: 0.85,
          },
        },
      }),
    });
    assert.equal(result.decision, "PENDING_REVIEW");
    assert.ok(result.reasons.includes("student_id_unconfirmed"));
  });

  it("PENDING_REVIEW on overallConfidence below 0.70", () => {
    const result = decideVerification({
      registration,
      gemini: analysis({ overallConfidence: 0.6 }),
    });
    assert.equal(result.decision, "PENDING_REVIEW");
    assert.ok(result.reasons.includes("overall_confidence_low"));
  });

  it("PENDING_REVIEW when the back is unreadable", () => {
    const result = decideVerification({
      registration,
      gemini: analysis({ back: { readable: false, university: null } }),
    });
    assert.equal(result.decision, "PENDING_REVIEW");
    assert.ok(result.reasons.includes("back_unreadable"));
  });

  it("PENDING_REVIEW (not hard) on a batch conflict", () => {
    const result = decideVerification({
      registration,
      gemini: analysis({ front: { batch: "2021" } }),
    });
    assert.equal(result.decision, "PENDING_REVIEW");
    assert.ok(result.reasons.includes("batch_conflict"));
  });

  it("PENDING_REVIEW (not hard) on a department conflict", () => {
    const result = decideVerification({
      registration,
      gemini: analysis({ front: { department: "Electrical and Electronic Engineering" } }),
    });
    assert.equal(result.decision, "PENDING_REVIEW");
    assert.ok(result.reasons.includes("department_conflict"));
  });

  it("PENDING_REVIEW on sameImageTwice and on blank/unrelated cards", () => {
    assert.equal(
      decideVerification({
        registration,
        gemini: analysis({ checks: { sameImageTwice: true } }),
      }).decision,
      "PENDING_REVIEW",
    );
    assert.equal(
      decideVerification({
        registration,
        gemini: analysis({
          front: { readable: false },
          checks: { blankOrUnrelated: true, looksLikeIdCard: false },
        }),
      }).decision,
      "PENDING_REVIEW",
    );
  });

  it("PENDING_REVIEW (not hard) on manipulation signals at any confidence", () => {
    for (const manipulationConfidence of [0.3, 0.95]) {
      const result = decideVerification({
        registration,
        gemini: analysis({
          checks: {
            possibleManipulationSignals: ["pasted-over text"],
            manipulationConfidence,
          },
        }),
      });
      assert.equal(result.decision, "PENDING_REVIEW");
    }
  });

  it("a model AUTO_VERIFY never overrides a failed gate", () => {
    const result = decideVerification({
      registration,
      gemini: analysis({
        verdict: "AUTO_VERIFY",
        front: { readable: false },
        overallConfidence: 0.1,
      }),
    });
    assert.equal(result.decision, "PENDING_REVIEW");
  });
});

describe("decideAndRecordVerification (fake transactional db)", () => {
  function fakeDb(
    duplicate: boolean,
    requestStatus = "pending_review",
  ): {
    db: VerificationDb;
    queries: string[];
    params: unknown[][];
  } {
    const queries: string[] = [];
    const params: unknown[][] = [];
    const db: VerificationDb = {
      query: async (text, p) => {
        queries.push(text);
        params.push(p ?? []);
        if (text.includes("from verification_requests")) {
          // Guard SELECT ... FOR UPDATE: the request is still decidable.
          return [{ status: requestStatus }];
        }
        if (text.includes("from student_profiles")) {
          return duplicate ? [{ user_id: "other-user" }] : [];
        }
        return [];
      },
    };
    return { db, queries, params };
  }

  it("writes auto_verified + active on AUTO_VERIFY", async () => {
    const { db, queries } = fakeDb(false);
    const result = await decideAndRecordVerification(db, {
      verificationRequestId: "req-1",
      userId: "user-1",
      registration,
      gemini: analysis(),
      frontSha256: "a".repeat(64),
      backSha256: "b".repeat(64),
    });
    assert.equal(result.decision, "AUTO_VERIFY");
    assert.ok(queries.some((q) => q.includes("update verification_requests")));
    assert.ok(queries.some((q) => q.includes("update student_profiles")));
  });

  it("routes a duplicate verified student ID to rejected via the guard query", async () => {
    const { db } = fakeDb(true);
    const result = await decideAndRecordVerification(db, {
      verificationRequestId: "req-1",
      userId: "user-1",
      registration,
      gemini: analysis(),
      frontSha256: "a".repeat(64),
      backSha256: "b".repeat(64),
    });
    assert.equal(result.decision, "HARD_MISMATCH");
    assert.ok(result.reasons.includes("duplicate_student_id"));
  });

  it("records referenceAvailable:false when no reference calibrated the prompt", async () => {
    const { db, params } = fakeDb(false);
    await decideAndRecordVerification(db, {
      verificationRequestId: "req-1",
      userId: "user-1",
      registration,
      gemini: analysis(),
      frontSha256: "a".repeat(64),
      backSha256: "b".repeat(64),
    });
    const ocrParam = params
      .flat()
      .find((p) => typeof p === "string" && p.includes("referenceAvailable"));
    assert.ok(typeof ocrParam === "string", "ocr_json param not found");
    const ocr = JSON.parse(ocrParam) as Record<string, unknown>;
    assert.equal(ocr.referenceAvailable, false);
    assert.equal(ocr.referenceSha256, undefined);
  });

  it("records referenceAvailable:true + the hash when a reference was used", async () => {
    const { db, params } = fakeDb(false);
    await decideAndRecordVerification(db, {
      verificationRequestId: "req-1",
      userId: "user-1",
      registration,
      gemini: analysis(),
      frontSha256: "a".repeat(64),
      backSha256: "b".repeat(64),
      referenceSha256: "c".repeat(64),
    });
    const ocrParam = params
      .flat()
      .find((p) => typeof p === "string" && p.includes("referenceAvailable"));
    assert.ok(typeof ocrParam === "string", "ocr_json param not found");
    const ocr = JSON.parse(ocrParam) as Record<string, unknown>;
    assert.equal(ocr.referenceAvailable, true);
    assert.equal(ocr.referenceSha256, "c".repeat(64));
  });

  it("locks the request row FOR UPDATE before deciding", async () => {
    const { db, queries } = fakeDb(false);
    await decideAndRecordVerification(db, {
      verificationRequestId: "req-1",
      userId: "user-1",
      registration,
      gemini: analysis(),
      frontSha256: "a".repeat(64),
      backSha256: "b".repeat(64),
    });
    const guardIndex = queries.findIndex((q) =>
      q.includes("from verification_requests") && q.includes("for update"),
    );
    assert.ok(guardIndex >= 0, "guard SELECT ... FOR UPDATE not issued");
    const firstWrite = queries.findIndex((q) => q.includes("update verification_requests"));
    assert.ok(firstWrite > guardIndex, "guard must run before the verdict write");
  });

  it("proceeds for manual_review and verification_failed (still undecided)", async () => {
    for (const status of ["manual_review", "verification_failed"]) {
      const { db } = fakeDb(false, status);
      const result = await decideAndRecordVerification(db, {
        verificationRequestId: "req-1",
        userId: "user-1",
        registration,
        gemini: analysis(),
        frontSha256: "a".repeat(64),
        backSha256: "b".repeat(64),
      });
      assert.equal(result.decision, "AUTO_VERIFY", `status ${status} should stay decidable`);
    }
  });

  it("refuses to overwrite an already-decided request (ALREADY_DECIDED, 409)", async () => {
    for (const status of ["auto_verified", "approved", "rejected"]) {
      const { db, queries } = fakeDb(false, status);
      await assert.rejects(
        () =>
          decideAndRecordVerification(db, {
            verificationRequestId: "req-1",
            userId: "user-1",
            registration,
            gemini: analysis(),
            frontSha256: "a".repeat(64),
            backSha256: "b".repeat(64),
          }),
        (err: unknown) => {
          assert.equal((err as { code: string }).code, "ALREADY_DECIDED");
          assert.equal((err as { status: number }).status, 409);
          return true;
        },
      );
      assert.ok(
        !queries.some((q) => q.includes("update verification_requests")),
        `status ${status}: no verdict write may happen after ALREADY_DECIDED`,
      );
    }
  });
});
