/**
 * Audit-label helper tests (Part 4, owner directive 2026-12-12 ~01:11 +06).
 *
 * The admin panel must never show a raw audit action code, a raw status
 * code, a raw policy key, or a raw upload status. These tests pin the
 * label mapping — known codes get their plain-language label, unknown
 * codes get a cleaned-up fallback, never the raw code.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  auditActionLabel,
  auditTargetLabel,
  policyLabel,
  statusLabel,
  uploadStatusLabel,
} from "./audit-labels.ts";

describe("audit labels (Part 4)", () => {
  it("maps known audit actions to plain language", () => {
    assert.equal(auditActionLabel("routine.published"), "Routine published");
    assert.equal(auditActionLabel("APPLICATION_APPROVED"), "Application approved");
    assert.equal(auditActionLabel("admin.totp_enrolled"), "Admin two-factor authentication set up");
    assert.equal(auditActionLabel("student.self_deletion.completed"), "Student deleted their own account");
    assert.equal(auditActionLabel("EVENT_NEWS_PUBLISHED"), "Event or notice published");
    assert.equal(auditActionLabel("ID_IMAGE_VIEWED"), "Student ID image viewed");
    assert.equal(auditActionLabel("notification.retried"), "Notification retried");
  });

  it("never returns a raw dotted or underscored code for an unknown action", () => {
    const label = auditActionLabel("some.future_action");
    assert.ok(!label.includes(".") && !label.includes("_"), label);
    assert.ok(label.length > 0);
  });

  it("maps target types and status codes to plain language", () => {
    assert.equal(auditTargetLabel("verification_request"), "Application");
    assert.equal(auditTargetLabel("events_news"), "Event or notice");
    assert.equal(auditTargetLabel(null), "—");
    assert.equal(statusLabel("pending_review"), "Pending review");
    assert.equal(statusLabel("APPROVED"), "Approved");
    assert.equal(statusLabel("SUSPENDED"), "Suspended");
    assert.equal(statusLabel("draft"), "Draft");
    assert.equal(statusLabel(null), "—");
  });

  it("maps policy keys and upload statuses to plain language", () => {
    assert.equal(policyLabel("grading_scale"), "Grading scale");
    assert.equal(policyLabel("pass_mark"), "Pass mark");
    assert.equal(policyLabel("retake_policy"), "Retake policy");
    assert.equal(uploadStatusLabel("extracted"), "Read");
    assert.equal(uploadStatusLabel("processing"), "Reading");
    assert.equal(uploadStatusLabel("failed"), "Failed");
    assert.equal(uploadStatusLabel("nonexistent_status"), "Nonexistent status");
  });
});
