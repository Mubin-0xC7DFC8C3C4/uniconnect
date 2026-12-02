import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  processRegistrationSubmission,
  type SubmitRegistrationDeps,
  type SubmitRegistrationInput,
} from "./submit-registration.server.ts";
import { RegistrationError } from "./register.server.ts";

/**
 * Registration ordering (2026-11-29 registration-workflow redesign).
 *
 * Proves the invariant the flow depends on: a genuine image-validation
 * failure creates NO account, and a storage/upload failure after the
 * account was created is COMPENSATED by deleting the just-created user
 * row — there is no partial registration, no status token, and no OTP
 * at registration at all. On admin approval the student follows the
 * restored activation flow (owner brief 2026-11-30 §3: activation link
 * + OTP — migration 0020; the 2026-11-30 ~12:11 direct-login correction
 * is superseded). The happy-path result is exactly
 * `{ ok: true, userId, verificationRequestId, status: "pending_review" }`
 * — no `verification`, no `statusToken`, no `documents` keys.
 *
 * No real student document is used — the images are 7-byte magic-byte
 * buffers and nothing is sent anywhere. Gemini is not involved:
 * verification is manual university review.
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
    deleteUser: 0,
    /** userIds passed to deleteUser, in call order. */
    deletedUserIds: [] as string[],
    /** Last args passed to uploadIdDocuments, if any. */
    lastUploadArgs: null as {
      userId: string;
      verificationRequestId: string;
      front: { bytes: Buffer; mimeType: string };
      back: { bytes: Buffer; mimeType: string };
    } | null,
  };
}

function makeDeps(
  calls: ReturnType<typeof makeCalls>,
  overrides: Partial<SubmitRegistrationDeps> = {},
): SubmitRegistrationDeps {
  return {
    registerStudent: async () => {
      calls.registerStudent += 1;
      return {
        userId: "user-1",
        verificationRequestId: "req-1",
        status: "pending_review" as const,
      };
    },
    uploadIdDocuments: async (args) => {
      calls.uploadIdDocuments += 1;
      calls.lastUploadArgs = args;
      return {
        front: { storageKey: "id-documents/user-1/req-1/front", sha256: "aaa" },
        back: { storageKey: "id-documents/user-1/req-1/back", sha256: "bbb" },
      };
    },
    deleteUser: async (userId) => {
      calls.deleteUser += 1;
      calls.deletedUserIds.push(userId);
      return true;
    },
    ...overrides,
  };
}

describe("processRegistrationSubmission ordering", () => {
  it("invalid front image: 400, no account created, no OTP-shaped result", async () => {
    const calls = makeCalls();
    const deps = makeDeps(calls);
    const input = validInput();
    input.front = { bytes: notAnImage, mimeType: "image/jpeg" };
    const result = await processRegistrationSubmission(input, deps);
    assert.equal(result.ok, false);
    if (result.ok) throw new Error("expected failure");
    assert.equal(result.code, "ID_CARD_INVALID_TYPE");
    assert.equal(result.status, 400);
    assert.equal(calls.registerStudent, 0);
    assert.equal(calls.uploadIdDocuments, 0);
    assert.equal(calls.deleteUser, 0);
    // There is no OTP at registration any more: no OTP dep exists and
    // the failure carries no verification/status-token shape.
    assert.equal("issueSignupOtp" in deps, false);
    assert.equal("attemptVerification" in deps, false);
    assert.equal("verification" in result, false);
    assert.equal("statusToken" in result, false);
    assert.equal("partialRegistration" in result, false);
  });

  it("identical front/back images: 400 ID_CARD_SAME_IMAGE, no account created", async () => {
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
    assert.equal(calls.uploadIdDocuments, 0);
    assert.equal(calls.deleteUser, 0);
  });

  it("upload failure: the storage error is returned AND the created user is deleted (compensation)", async () => {
    const calls = makeCalls();
    const result = await processRegistrationSubmission(
      validInput(),
      makeDeps(calls, {
        uploadIdDocuments: async () => {
          calls.uploadIdDocuments += 1;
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
    assert.equal(result.code, "STORAGE_UPLOAD_FAILED");
    assert.equal(result.status, 503);
    assert.equal(calls.registerStudent, 1);
    assert.equal(calls.uploadIdDocuments, 1);
    // Compensation: the just-created account is deleted so the
    // applicant can simply re-submit — no partial registration.
    assert.equal(calls.deleteUser, 1);
    assert.deepEqual(calls.deletedUserIds, ["user-1"]);
    assert.equal("partialRegistration" in result, false);
  });

  it("upload failure after a RE-registration: NO compensation delete — history is preserved", async () => {
    const calls = makeCalls();
    const result = await processRegistrationSubmission(
      validInput(),
      makeDeps(calls, {
        registerStudent: async () => {
          calls.registerStudent += 1;
          return {
            userId: "user-1",
            verificationRequestId: "req-2",
            status: "pending_review" as const,
            reRegistered: true,
          };
        },
        uploadIdDocuments: async () => {
          calls.uploadIdDocuments += 1;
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
    assert.equal(result.code, "STORAGE_UPLOAD_FAILED");
    assert.equal(result.status, 503);
    assert.equal(calls.registerStudent, 1);
    assert.equal(calls.uploadIdDocuments, 1);
    // 0020: deleting the user would destroy the preserved rejection
    // history, so the compensation must NOT run for a re-registration.
    // The user/profile/new-request rows stay intact for an upload retry.
    assert.equal(calls.deleteUser, 0);
    assert.deepEqual(calls.deletedUserIds, []);
  });

  it("happy path: exactly { ok, userId, verificationRequestId, status: 'pending_review' }, both images uploaded", async () => {
    const calls = makeCalls();
    const result = await processRegistrationSubmission(
      validInput(),
      makeDeps(calls),
    );
    assert.equal(result.ok, true);
    if (!result.ok) throw new Error("expected success");
    assert.deepEqual(result, {
      ok: true,
      userId: "user-1",
      verificationRequestId: "req-1",
      status: "pending_review",
    });
    // No verification attempt, no status token, no documents list —
    // those shapes no longer exist at registration.
    assert.equal("verification" in result, false);
    assert.equal("statusToken" in result, false);
    assert.equal("documents" in result, false);
    assert.equal(calls.registerStudent, 1);
    assert.equal(calls.uploadIdDocuments, 1);
    assert.equal(calls.deleteUser, 0);
    // Both images were handed to storage, front and back distinct.
    assert.ok(calls.lastUploadArgs);
    assert.equal(calls.lastUploadArgs.userId, "user-1");
    assert.equal(calls.lastUploadArgs.verificationRequestId, "req-1");
    assert.deepEqual(calls.lastUploadArgs.front.bytes, jpegFront);
    assert.deepEqual(calls.lastUploadArgs.back.bytes, jpegBack);
    assert.notDeepEqual(
      calls.lastUploadArgs.front.bytes,
      calls.lastUploadArgs.back.bytes,
    );
  });
});
