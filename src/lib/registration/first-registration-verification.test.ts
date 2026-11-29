import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  attemptVerification,
  runVerificationWithImages,
  type VerificationRunnerArgs,
} from "./verification-runner.server.ts";
import { GeminiUnavailableError, type GeminiAnalysis } from "../verification/gemini.server.ts";
import { resubmitVerification, type ResubmitInput } from "./resubmit.server.ts";
import type { DbPort } from "./register.server.ts";

/**
 * Synthetic Gemini analysis (same shape as the builder in
 * `src/lib/verification/gemini.test.ts`, local so this file stands
 * alone). No real student document is ever sent anywhere here — the
 * images are 7-byte magic-byte buffers, the analysis is fabricated.
 */
function syntheticAnalysis(overrides: Partial<GeminiAnalysis> = {}): GeminiAnalysis {
  return {
    front: {
      readable: true,
      studentId: "MU-123456",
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
    ...overrides,
  };
}

const jpegFront = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const jpegBack = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 4, 5, 6]);

function runnerArgs(): VerificationRunnerArgs {
  return {
    verificationRequestId: "req-1",
    userId: "user-1",
    registration: {
      fullName: "Ayesha Rahman",
      studentId: "MU-123 456",
      department: "CSE",
      batch: "2023",
    },
    front: { bytes: jpegFront, mimeType: "image/jpeg" },
    back: { bytes: jpegBack, mimeType: "image/jpeg" },
    frontSha256: "front-sha",
    backSha256: "back-sha",
  };
}

/** Fake transaction client: duplicate check finds nobody; records writes. */
function recordingTx(requestStatus = "pending_review") {
  const queries: { text: string; params: unknown[] }[] = [];
  const db: DbPort = {
    query: async (text, params = []) => {
      queries.push({ text, params });
      if (text.includes("from verification_requests")) {
        // decideAndRecordVerification's guard SELECT ... FOR UPDATE:
        // the request is still undecided.
        return [{ status: requestStatus }];
      }
      if (text.includes("from student_profiles") && text.includes("status = 'active'")) {
        return [];
      }
      return [];
    },
  };
  const transact = async <T>(fn: (db: DbPort) => Promise<T>): Promise<T> => fn(db);
  return { db, queries, transact };
}

describe("runVerificationWithImages (shared runner)", () => {
  it("records AUTO_VERIFY: request auto_verified + profile active", async () => {
    const { queries, transact } = recordingTx();
    const decision = await runVerificationWithImages(runnerArgs(), {
      analyzeIdCardImpl: async () => ({
        analysis: syntheticAnalysis(),
        durationMs: 1,
        frontShaPrefix: "aaa",
        backShaPrefix: "bbb",
      }),
      transact,
    });
    assert.equal(decision.decision, "AUTO_VERIFY");
    const requestUpdate = queries.find((q) =>
      q.text.includes("update verification_requests"),
    );
    assert.ok(requestUpdate);
    assert.equal(requestUpdate?.params[0], "auto_verified");
    const profileUpdate = queries.find((q) =>
      q.text.includes("update student_profiles"),
    );
    assert.ok(profileUpdate);
    assert.equal(profileUpdate?.params[0], "active");
  });

  it("records uncertainty as manual_review: request manual_review, profile stays pending_review", async () => {
    const { queries, transact } = recordingTx();
    const decision = await runVerificationWithImages(runnerArgs(), {
      analyzeIdCardImpl: async () => ({
        analysis: syntheticAnalysis({
          overallConfidence: 0.5,
          verdict: "MANUAL_REVIEW",
          reasons: ["low_confidence"],
        }),
        durationMs: 1,
        frontShaPrefix: "aaa",
        backShaPrefix: "bbb",
      }),
      transact,
    });
    assert.equal(decision.decision, "PENDING_REVIEW");
    assert.ok(decision.reasons.includes("overall_confidence_low"));
    const requestUpdate = queries.find((q) =>
      q.text.includes("update verification_requests"),
    );
    assert.equal(requestUpdate?.params[0], "manual_review");
    // A manual-review routing is not a decision yet: decided_at stays NULL.
    assert.equal(requestUpdate?.params[4], null);
    const profileUpdate = queries.find((q) =>
      q.text.includes("update student_profiles"),
    );
    assert.equal(profileUpdate?.params[0], "pending_review");
  });

  it("throws GeminiUnavailableError when GEMINI_API_KEY is absent (fail closed, no key)", async () => {
    const saved = process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API_KEY;
    try {
      await assert.rejects(
        () => runVerificationWithImages(runnerArgs()),
        (err: unknown) => err instanceof GeminiUnavailableError,
      );
    } finally {
      if (saved !== undefined) process.env.GEMINI_API_KEY = saved;
    }
  });

  it("an already-decided request is never overwritten: ALREADY_DECIDED surfaces as unavailable (VERDICT_WRITE_FAILED)", async () => {
    const { queries, transact } = recordingTx("approved");
    const outcome = await attemptVerification(runnerArgs(), async (args) =>
      runVerificationWithImages(args, {
        analyzeIdCardImpl: async () => ({
          analysis: syntheticAnalysis(),
          durationMs: 1,
          frontShaPrefix: "aaa",
          backShaPrefix: "bbb",
        }),
        transact,
      }),
    );
    assert.deepEqual(outcome, {
      attempted: true,
      outcome: "unavailable",
      reason: "VERDICT_WRITE_FAILED",
    });
    assert.ok(
      !queries.some((q) => q.text.includes("update verification_requests")),
      "no verdict write may happen for an already-decided request",
    );
  });
});

describe("attemptVerification (fail-closed wrapper)", () => {
  it("maps decisions to request statuses", async () => {
    for (const [decision, requestStatus] of [
      ["AUTO_VERIFY", "auto_verified"],
      ["PENDING_REVIEW", "manual_review"],
      ["HARD_MISMATCH", "rejected"],
    ] as const) {
      const outcome = await attemptVerification(runnerArgs(), async (args) => ({
        decision,
        reasons: [],
        fieldEvidence: [],
        verificationRequestId: args.verificationRequestId,
      }));
      assert.equal(outcome.outcome, "decided");
      assert.equal(
        (outcome as { requestStatus: string }).requestStatus,
        requestStatus,
      );
    }
  });

  it("Gemini 503 -> outcome unavailable (reason VERIFICATION_UNAVAILABLE), never throws, never a false success", async () => {
    const outcome = await attemptVerification(runnerArgs(), async () => {
      throw new GeminiUnavailableError("Gemini API returned 503");
    });
    assert.deepEqual(outcome, {
      attempted: true,
      outcome: "unavailable",
      reason: "VERIFICATION_UNAVAILABLE",
    });
  });

  it("any other runner failure (e.g. DB error recording the verdict) -> outcome unavailable (reason VERDICT_WRITE_FAILED)", async () => {
    const outcome = await attemptVerification(runnerArgs(), async () => {
      throw new Error("connection terminated");
    });
    assert.deepEqual(outcome, {
      attempted: true,
      outcome: "unavailable",
      reason: "VERDICT_WRITE_FAILED",
    });
  });

  it("null runner -> not_attempted", async () => {
    assert.deepEqual(await attemptVerification(runnerArgs(), null), {
      attempted: false,
      outcome: "not_attempted",
    });
  });
});

describe("resubmission follows the same fail-closed policy", () => {
  it("a Gemini outage does NOT fail the resubmission: request stays pending_review, outcome unavailable", async () => {
    // The throwing hook runs only when the Gemini gate is open (flag
    // on AND consent recorded) — open it explicitly for this test.
    const savedFlag = process.env.GEMINI_ID_VERIFICATION_ENABLED;
    process.env.GEMINI_ID_VERIFICATION_ENABLED = "true";
    try {
      const queries: { text: string; params: unknown[] }[] = [];
      const db: DbPort = {
        query: async (text, params = []) => {
          queries.push({ text, params });
          if (text.includes("from verification_requests where id")) {
            return [{ id: "req-old", user_id: "user-1", status: "rejected" }];
          }
          if (text.includes("status in ('pending_review', 'manual_review')")) return [];
          if (text.includes("from student_profiles") && text.includes("status = 'active'")) {
            return [];
          }
          return [];
        },
      };
      const run = async <T>(fn: (db: DbPort) => Promise<T>): Promise<T> => fn(db);
      const storage = {
        save: async (input: { key: string }) => ({ key: input.key }),
      };
      const input: ResubmitInput = {
        userId: "user-1",
        previousRequestId: "req-old",
        fullName: "Ayesha Rahman",
        studentId: "MU-123 456",
        department: "CSE",
        batch: "2023",
        geminiConsent: true,
        front: { bytes: jpegFront, mimeType: "image/jpeg" },
        back: { bytes: jpegBack, mimeType: "image/jpeg" },
      };
      const result = await resubmitVerification(input, {
        db: run,
        storage,
        runVerification: async () => {
          throw new GeminiUnavailableError("Gemini API returned 503");
        },
      });
      assert.equal(result.status, "pending_review");
      assert.deepEqual(result.verification, {
        attempted: true,
        outcome: "unavailable",
        reason: "VERIFICATION_UNAVAILABLE",
      });
      assert.equal(result.verificationDecision, undefined);
      // The new request row was still created — the resubmission succeeded.
      assert.equal(
        queries.filter((q) => q.text.includes("insert into verification_requests")).length,
        1,
      );
    } finally {
      if (savedFlag === undefined) delete process.env.GEMINI_ID_VERIFICATION_ENABLED;
      else process.env.GEMINI_ID_VERIFICATION_ENABLED = savedFlag;
    }
  });
});
