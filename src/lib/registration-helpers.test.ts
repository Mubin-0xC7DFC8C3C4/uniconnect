import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatElapsed } from "./use-elapsed.ts";
import { formatFileSize, validateImageFile } from "./file-validation.ts";
import { isBangladeshiMobileNumber } from "./format.ts";
import { toVerificationState } from "./registration/registration-inputs.ts";

describe("isBangladeshiMobileNumber", () => {
  it("accepts 01XXXXXXXXX and +8801XXXXXXXXX", () => {
    assert.equal(isBangladeshiMobileNumber("01712345678"), true);
    assert.equal(isBangladeshiMobileNumber("+8801712345678"), true);
  });

  it("rejects other formats", () => {
    assert.equal(isBangladeshiMobileNumber("01212345678"), false);
    assert.equal(isBangladeshiMobileNumber("0171234567"), false);
    assert.equal(isBangladeshiMobileNumber("1712345678"), false);
  });
});

describe("formatElapsed", () => {
  it("shows bare seconds under a minute", () => {
    assert.equal(formatElapsed(0), "0s");
    assert.equal(formatElapsed(12), "12s");
    assert.equal(formatElapsed(59), "59s");
  });

  it("shows minutes and zero-padded seconds", () => {
    assert.equal(formatElapsed(60), "1m 00s");
    assert.equal(formatElapsed(75), "1m 15s");
    assert.equal(formatElapsed(3599), "59m 59s");
  });

  it("shows hours past an hour and clamps negatives", () => {
    assert.equal(formatElapsed(3600), "1h 00m");
    assert.equal(formatElapsed(3661), "1h 01m");
    assert.equal(formatElapsed(-5), "0s");
  });
});

describe("validateImageFile", () => {
  it("accepts a small image", () => {
    assert.equal(validateImageFile({ type: "image/jpeg", size: 1024 }), null);
  });

  it("rejects non-images and oversized or empty files", () => {
    assert.match(validateImageFile({ type: "application/pdf", size: 1024 }) ?? "", /image/);
    assert.match(
      validateImageFile({ type: "image/png", size: 6 * 1024 * 1024 }) ?? "",
      /5 MB/,
    );
    assert.match(validateImageFile({ type: "image/png", size: 0 }) ?? "", /empty/);
  });
});

describe("formatFileSize", () => {
  it("formats bytes, KB, and MB", () => {
    assert.equal(formatFileSize(512), "512 B");
    assert.equal(formatFileSize(2048), "2 KB");
    assert.equal(formatFileSize(3 * 1024 * 1024), "3.0 MB");
  });
});

describe("toVerificationState", () => {
  const base = {
    decisionReason: null,
    submittedAt: null,
    decidedAt: null,
  };
  it("maps pending, approved, and rejected backend statuses", () => {
    assert.equal(
      toVerificationState({ ...base, status: "pending_review", studentStatus: "pending" }),
      "pending",
    );
    assert.equal(
      toVerificationState({ ...base, status: "approved", studentStatus: "verified" }),
      "approved",
    );
    assert.equal(
      toVerificationState({ ...base, status: "rejected", studentStatus: "rejected" }),
      "rejected",
    );
  });

  it("defaults unknown statuses to pending, never to approved", () => {
    assert.equal(
      toVerificationState({ ...base, status: "something-new", studentStatus: "" }),
      "pending",
    );
  });
});
