import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  processRegistrationSubmission,
  type SubmitRegistrationDeps,
  type SubmitRegistrationInput,
} from "./submit-registration.server.ts";
import { RegistrationError } from "./register.server.ts";

/**
 * Registration ordering (2026-11-29 registration-flow fix).
 *
 * Proves the invariant the flow depends on: a genuine image-validation
 * failure creates NO account and sends NO OTP, and a storage/upload
 * failure sends NO OTP either. The OTP is issued only after the account
 * AND both images exist. No real student document is used — the images
 * are 7-byte magic-byte buffers, the OTP is a fake, and nothing is sent
 * anywhere. Gemini is not involved: the fake verification attempt
 * reports `not_attempted` (the production gate is closed).
 */

const jpegFront = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const jpegBack = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 4, 5, 6]);
const notAnImage = Buffer.from("not an image");

function validFields(): Record<string, string> {
  return {
    fullName: "Ayesha Rahman",
    studentId: "232-115-310",
    phone: "01712345678",
    personalEmail: "ayesha@example.com",
    password: "CorrectHorse123!",
    confirmPassword: "CorrectHorse123!",
    geminiConsent: "false",
  };
}

function validInput(): SubmitRegistrationInput {
  return {
    fields: validFields(),
    front: { bytes: jpegFront, mimeType: "image/jpeg" },
    back: { bytes: jpegBack, mimeType: "image/jpeg" },
    ip: "127.0.0.1",
  };
}

/** Call recorder for the fake implementations. */
function makeCalls() {
  return {
    registerStudent: 0,
    uploadIdDocuments: 0,
    issueSignupOtp: 0,
    attemptVerification: 0,
    issueVerificationStatusToken: 0,
    /** Ordered names, so tests can assert upload ran before OTP. */
    order: [] as string[],
  };
}

function makeDeps(
  calls: ReturnType<typeof makeCalls>,
  overrides: Partial<SubmitRegistrationDeps> = {},
): SubmitRegistrationDeps {
  return {
    registerStudent: async () => {
      calls.registerStudent += 1;
      calls.order.push("registerStudent");
      return {
        userId: "user-1",
        verificationRequestId: "req-1",
        status: "pending_review" as const,
      };
    },
    uploadIdDocuments: async () => {
      calls.uploadIdDocuments += 1;
      calls.order.push("uploadIdDocuments");
      return {
        front: { storageKey: "id-documents/user-1/req-1/front", sha256: "aaa" },
        back: { storageKey: "id-documents/user-1/req-1/back", sha256: "bbb" },
      };
    },
    issueSignupOtp: async () => {
      calls.issueSignupOtp += 1;
      calls.order.push("issueSignupOtp");
      return { ok: true } as const;
    },
    attemptVerification: async () => {
      calls.attemptVerification += 1;
      calls.order.push("attemptVerification");
      return { attempted: false, outcome: "not_attempted" } as const;
    },
    issueVerificationStatusToken: async () => {
      calls.issueVerificationStatusToken += 1;
      return "test-status-token";
    },
    ...overrides,
  };
}

describe("processRegistrationSubmission ordering", () => {
  it("invalid front image: 400, no account created, no OTP issued", async () => {
    const calls = makeCalls();
    const input = validInput();
    input.front = { bytes: notAnImage, mimeType: "image/jpeg" };
    const result = await processRegistrationSubmission(
      input,
      makeDeps(calls),
    );
    assert.equal(result.ok, false);
    if (result.ok) throw new Error("expected failure");
    assert.equal(result.code, "ID_CARD_INVALID_TYPE");
    assert.equal(result.status, 400);
    assert.equal(calls.registerStudent, 0);
    assert.equal(calls.uploadIdDocuments, 0);
    assert.equal(calls.issueSignupOtp, 0);
    assert.equal("partialRegistration" in result, false);
  });

  it("identical front/back images: 400, no account created, no OTP issued", async () => {
    const calls = makeCalls();
    const input = validInput();
    input.back = { bytes: jpegFront, mimeType: "image/jpeg" };
    const result = await processRegistrationSubmission(
      input,
      makeDeps(calls),
    );
    assert.equal(result.ok, false);
    if (result.ok) throw new Error("expected failure");
    assert.equal(result.code, "ID_CARD_SAME_IMAGE");
    assert.equal(result.status, 400);
    assert.equal(calls.registerStudent, 0);
    assert.equal(calls.issueSignupOtp, 0);
  });

  it("upload failure: partial registration, no OTP issued", async () => {
    const calls = makeCalls();
    const result = await processRegistrationSubmission(
      validInput(),
      makeDeps(calls, {
        uploadIdDocuments: async () => {
          calls.uploadIdDocuments += 1;
          calls.order.push("uploadIdDocuments");
          throw new RegistrationError(
            "STORAGE_UPLOAD_FAILED",
            503,
            "storage failed",
          );
        },
      }),
    );
    assert.equal(result.ok, false);
    if (result.ok) throw new Error("expected failure");
    assert.equal(result.status, 503);
    assert.equal(calls.registerStudent, 1);
    assert.equal(calls.issueSignupOtp, 0);
    assert.ok("partialRegistration" in result && result.partialRegistration);
    assert.equal(result.partialRegistration?.userId, "user-1");
  });

  it("OTP send failure: registration still succeeds (best-effort), OTP was attempted", async () => {
    const calls = makeCalls();
    const result = await processRegistrationSubmission(
      validInput(),
      makeDeps(calls, {
        issueSignupOtp: async () => {
          calls.issueSignupOtp += 1;
          calls.order.push("issueSignupOtp");
          throw new Error("email provider down");
        },
      }),
    );
    assert.equal(result.ok, true);
    if (!result.ok) throw new Error("expected success");
    assert.equal(result.status, "pending_review");
    assert.equal(calls.issueSignupOtp, 1);
    assert.equal(result.statusToken, "test-status-token");
  });

  it("happy path: upload runs before OTP, OTP issued once, status pending_review", async () => {
    const calls = makeCalls();
    const result = await processRegistrationSubmission(
      validInput(),
      makeDeps(calls),
    );
    assert.equal(result.ok, true);
    if (!result.ok) throw new Error("expected success");
    assert.equal(result.status, "pending_review");
    assert.deepEqual(result.verification, {
      attempted: false,
      outcome: "not_attempted",
    });
    assert.equal(calls.registerStudent, 1);
    assert.equal(calls.uploadIdDocuments, 1);
    assert.equal(calls.issueSignupOtp, 1);
    assert.ok(
      calls.order.indexOf("uploadIdDocuments") <
        calls.order.indexOf("issueSignupOtp"),
      `expected upload before OTP, got order: ${calls.order.join(" -> ")}`,
    );
    assert.equal(result.documents.length, 2);
    assert.equal(result.documents[0].side, "front");
    assert.equal(result.documents[1].side, "back");
  });
});
