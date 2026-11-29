/**
 * Tests for `parseResubmitFormData` (coordinator integration fix).
 *
 * The resubmit page previously posted to a non-existent REST endpoint,
 * so the parser — the client/server boundary for the new server-function
 * wiring — is tested directly. Synthetic data only; no network, no DB.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { parseResubmitFormData } from "./registration-inputs.ts";

function jpegFile(name: string, size = 1024): File {
  return new File([new Uint8Array(size)], name, { type: "image/jpeg" });
}

function validForm(): FormData {
  const form = new FormData();
  form.append("previousRequestId", "11111111-2222-3333-4444-555555555555");
  form.append("fullName", "Test Student");
  form.append("studentId", "232-115-310");
  form.append("idFront", jpegFile("front.jpg"));
  form.append("idBack", jpegFile("back.jpg"));
  return form;
}

test("parseResubmitFormData: accepts a valid resubmission form", () => {
  const parsed = parseResubmitFormData(validForm());
  assert.equal(parsed.previousRequestId, "11111111-2222-3333-4444-555555555555");
  assert.equal(parsed.fullName, "Test Student");
  assert.equal(parsed.studentId, "232-115-310");
  assert.equal(parsed.front.name, "front.jpg");
  assert.equal(parsed.back.name, "back.jpg");
  assert.equal(parsed.department, undefined);
});

test("parseResubmitFormData: passes through optional department/batch", () => {
  const form = validForm();
  form.append("department", "CSE");
  form.append("batch", "59th");
  const parsed = parseResubmitFormData(form);
  assert.equal(parsed.department, "CSE");
  assert.equal(parsed.batch, "59th");
});

test("parseResubmitFormData: geminiConsent is true only when ticked, false by default", () => {
  const ticked = validForm();
  ticked.append("geminiConsent", "true");
  assert.equal(parseResubmitFormData(ticked).geminiConsent, true);
  // Absent (checkbox unchecked) means false — the resubmission still
  // proceeds; verification is then manual.
  assert.equal(parseResubmitFormData(validForm()).geminiConsent, false);
});

test("parseResubmitFormData: rejects a non-FormData input", () => {
  assert.throws(() => parseResubmitFormData({}), /INVALID_INPUT/);
});

test("parseResubmitFormData: rejects a missing previousRequestId", () => {
  const form = validForm();
  form.delete("previousRequestId");
  assert.throws(() => parseResubmitFormData(form), /previousRequestId/);
});

test("parseResubmitFormData: rejects a missing front image", () => {
  const form = validForm();
  form.delete("idFront");
  assert.throws(() => parseResubmitFormData(form), /idFront/);
});

test("parseResubmitFormData: rejects an oversized image before buffering", () => {
  const form = validForm();
  form.set("idFront", jpegFile("front.jpg", 5 * 1024 * 1024 + 1));
  assert.throws(() => parseResubmitFormData(form), /5 MB|too large|exceed/i);
});
