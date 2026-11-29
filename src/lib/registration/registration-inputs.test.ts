import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assertPasswordLength,
  MAX_PASSWORD_LENGTH,
  normalizeRequestResetInput,
  normalizeStatusTokenInput,
  normalizeVerifyResetInput,
  parseRegistrationFormData,
} from "./registration-inputs.ts";

const VALID_TOKEN = "A".repeat(43);

function validForm(): FormData {
  const form = new FormData();
  form.append("fullName", "Ayesha Rahman");
  form.append("studentId", "MU-123456");
  form.append("phone", "+8801712345678");
  form.append("personalEmail", "student@example.com");
  form.append("password", "password123");
  form.append("confirmPassword", "password123");
  form.append("department", "CSE");
  form.append("batch", "2023");
  form.append("idFront", new File(["front-bytes"], "front.jpg", { type: "image/jpeg" }));
  form.append("idBack", new File(["back-bytes"], "back.jpg", { type: "image/jpeg" }));
  return form;
}

describe("parseRegistrationFormData", () => {
  it("parses a complete multipart form (fields + both ID files)", () => {
    const parsed = parseRegistrationFormData(validForm());
    assert.equal(parsed.fields.fullName, "Ayesha Rahman");
    assert.equal(parsed.fields.personalEmail, "student@example.com");
    assert.equal(parsed.fields.department, "CSE");
    assert.equal(parsed.front.name, "front.jpg");
    assert.equal(parsed.back.name, "back.jpg");
  });

  it("rejects non-FormData, missing fields, and missing ID files", () => {
    assert.throws(() => parseRegistrationFormData({}), /INVALID_INPUT/);
    assert.throws(() => parseRegistrationFormData(null), /INVALID_INPUT/);
    const missingField = validForm();
    missingField.delete("phone");
    assert.throws(() => parseRegistrationFormData(missingField), /phone is required/);
    const missingFile = validForm();
    missingFile.delete("idBack");
    assert.throws(() => parseRegistrationFormData(missingFile), /idBack must be an uploaded file/);
    const stringFile = validForm();
    stringFile.set("idFront", "not-a-file");
    assert.throws(() => parseRegistrationFormData(stringFile), /idFront must be an uploaded file/);
  });

  it("optional department/batch pass through only when present", () => {
    const form = validForm();
    form.delete("department");
    form.delete("batch");
    const parsed = parseRegistrationFormData(form);
    assert.equal(parsed.fields.department, undefined);
    assert.equal(parsed.fields.batch, undefined);
  });

  it("drops a manipulated role field — registration can never assign ADMIN", () => {
    // Escalation attempt (Req 3, scenario 8): a crafted multipart submit
    // that adds role=admin (and variants) must not reach the server
    // handler. The parser reads ONLY the whitelisted fields, so the
    // role key is silently absent from the parsed output — it is never
    // passed to the Zod schema or the DB insert.
    const form = validForm();
    form.append("role", "admin");
    form.append("isAdmin", "true");
    form.append("admin", "true");
    const parsed = parseRegistrationFormData(form);
    assert.equal("role" in parsed.fields, false);
    assert.equal("isAdmin" in parsed.fields, false);
    assert.equal("admin" in parsed.fields, false);
    assert.equal(parsed.fields.fullName, "Ayesha Rahman");
  });

  it("geminiConsent passes through as 'true' when ticked, defaults to 'false'", () => {
    const ticked = validForm();
    ticked.append("geminiConsent", "true");
    assert.equal(parseRegistrationFormData(ticked).fields.geminiConsent, "true");
    // Absent (checkbox unchecked) means "false" — registration still
    // proceeds; verification is then manual.
    assert.equal(parseRegistrationFormData(validForm()).fields.geminiConsent, "false");
    const unchecked = validForm();
    unchecked.append("geminiConsent", "false");
    assert.equal(parseRegistrationFormData(unchecked).fields.geminiConsent, "false");
  });
});

describe("normalizeStatusTokenInput", () => {
  it("accepts a 43-char base64url token", () => {
    assert.deepEqual(normalizeStatusTokenInput({ token: VALID_TOKEN }), { token: VALID_TOKEN });
  });

  it("rejects short, empty, and non-token input (an applicationId is not a token)", () => {
    assert.throws(() => normalizeStatusTokenInput({ token: "req-a" }), /INVALID_INPUT/);
    assert.throws(() => normalizeStatusTokenInput({ token: "" }), /INVALID_INPUT/);
    assert.throws(() => normalizeStatusTokenInput({}), /INVALID_INPUT/);
    assert.throws(
      () => normalizeStatusTokenInput({ token: "A".repeat(42) }),
      /INVALID_INPUT/,
    );
  });
});

describe("password-reset input normalizers", () => {
  it("request: lowercases/trims the email, rejects a bad email", () => {
    assert.deepEqual(normalizeRequestResetInput({ email: "  Student@Example.com " }), {
      email: "student@example.com",
    });
    assert.throws(() => normalizeRequestResetInput({ email: "not-an-email" }), /INVALID_INPUT/);
    assert.throws(() => normalizeRequestResetInput({}), /INVALID_INPUT/);
  });

  it("verify: requires a 6-digit code and a password of at least 8 chars", () => {
    assert.deepEqual(
      normalizeVerifyResetInput({
        email: "student@example.com",
        code: "123456",
        newPassword: "newpassword1",
      }),
      { email: "student@example.com", code: "123456", newPassword: "newpassword1" },
    );
    assert.throws(
      () => normalizeVerifyResetInput({ email: "a@b.co", code: "12345", newPassword: "newpassword1" }),
      /6 digits/,
    );
    assert.throws(
      () => normalizeVerifyResetInput({ email: "a@b.co", code: "123456", newPassword: "short" }),
      /at least 8/,
    );
  });
});

describe("password length policy (Stream D, S-12)", () => {
  it("the cap is 128 characters", () => {
    assert.equal(MAX_PASSWORD_LENGTH, 128);
  });

  it("assertPasswordLength accepts 8..128 chars, rejects outside", () => {
    assertPasswordLength("12345678");
    assertPasswordLength("a".repeat(128));
    assert.throws(() => assertPasswordLength("short"), /at least 8/);
    assert.throws(() => assertPasswordLength("a".repeat(129)), /at most 128/);
  });

  it("registration rejects a password over 128 chars (and an over-long confirm)", () => {
    const form = validForm();
    form.set("password", "a".repeat(129));
    form.set("confirmPassword", "a".repeat(129));
    assert.throws(() => parseRegistrationFormData(form), /at most 128/);
    const longConfirm = validForm();
    longConfirm.set("confirmPassword", "a".repeat(129));
    assert.throws(() => parseRegistrationFormData(longConfirm), /at most 128/);
  });

  it("registration still accepts a 128-char password", () => {
    const form = validForm();
    form.set("password", "a".repeat(128));
    form.set("confirmPassword", "a".repeat(128));
    assert.equal(parseRegistrationFormData(form).fields.password.length, 128);
  });

  it("password reset rejects a new password over 128 chars", () => {
    assert.throws(
      () =>
        normalizeVerifyResetInput({
          email: "a@b.co",
          code: "123456",
          newPassword: "a".repeat(129),
        }),
      /at most 128/,
    );
    assert.deepEqual(
      normalizeVerifyResetInput({
        email: "a@b.co",
        code: "123456",
        newPassword: "a".repeat(128),
      }).newPassword.length,
      128,
    );
  });
});
