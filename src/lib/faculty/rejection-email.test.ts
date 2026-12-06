/**
 * Dynamic rejection emails for BOTH roles (owner brief 2026-12-06).
 *
 * - STUDENT: the outbox rejection template is the exact owner-specified
 *   structure — subject "Your UniConnect account application update",
 *   review sentence + "Reason: <admin's exact reason>" + re-register /
 *   contact-admin sentence, no greeting, no link, no sign-off. The
 *   reason is HTML-escaped in the HTML body and verbatim in the text
 *   body; a missing reason fails `validateDecision` (REASON_REQUIRED)
 *   before anything is enqueued.
 * - FACULTY: `decideFaculty` REJECTED now sends the same structure
 *   ("faculty account") directly after the rejection commits, via
 *   `sendFacultyRejectionEmail`, and reports `emailSent`. A missing
 *   reason fails validation before the decision; a second decision
 *   attempt fails (REJECTED is terminal) and sends nothing.
 *
 * Runs against the host PGLite DB with the REAL UniConnect adapters
 * (PgDb, Identity, Audit) — only Email is a test double. All data is
 * synthetic (*.e2e-test.example). No production data, no push, no
 * deploy.
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createTestPglite } from "../test-pglite.ts";
import type { PGlite } from "@electric-sql/pglite";
import type { EmailAdapter, Principal } from "./adapters/interfaces.ts";
import { AesGcmTokenCipher, InMemoryRateLimiter, systemClock } from "./adapters/defaults.ts";
import {
  DisabledGoogleOAuthClient,
  UniConnectAuditSink,
  UniConnectDirectoryAdapter,
  UniConnectIdentityAdapter,
  createTestPgDb,
} from "./adapters.ts";
import type { Deps, ModuleConfig } from "./services/context.ts";
import type { ClassroomClient } from "./google/classroomClient.ts";
import { decideFaculty, registerFaculty } from "./services/faculty.ts";
import { buildDecisionEmailInput, renderOutboxEmail, type OutboxRow } from "../email-outbox.server.ts";
import { validateDecision } from "../admin/review-decisions.ts";

const REASON_WITH_HTML =
  `ID photo <blurred> & "unreadable" — 'retake' needed`;

interface SentEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
}

class TestEmail implements EmailAdapter {
  sent: SentEmail[] = [];
  failNext = false;
  async send(msg: SentEmail): Promise<void> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("SMTP down (test double)");
    }
    this.sent.push(msg);
  }
}

const TEST_KEY = randomBytes(32).toString("base64");
const ADMIN: Principal = { userId: "admin-1", role: "ADMIN", email: "admin@e2e-test.example" };

interface Harness {
  pg: PGlite;
  deps: Deps;
  email: TestEmail;
  makePendingFaculty: (name: string) => Promise<{ profileId: string; userId: string }>;
}

async function makeHarness(): Promise<Harness> {
  const { pg, sql } = await createTestPglite();
  const sqlProvider = () => Promise.resolve(sql);
  await pg.exec(
    `insert into "user"(id,name,email,"emailVerified") values('admin-1','Test Admin','admin@e2e-test.example',true)`,
  );
  const email = new TestEmail();
  const config: ModuleConfig = {
    allowedEmailDomains: [],
    adminRoles: ["ADMIN"],
    reopenRoles: ["FACULTY", "ADMIN"],
    categoryRules: { projectKeywords: ["project"], othersKeywords: ["quiz"] },
    appBaseUrl: "https://uniconnect.tahmidanwarmubin.workers.dev",
    demoMode: false,
    driveVerify: false,
  };
  // Classroom is never touched by register/decide — a stub satisfies the
  // Deps shape.
  const classroomStub = { source: "DEMO" } as unknown as ClassroomClient;
  const deps: Deps = {
    db: createTestPgDb(pg),
    identity: new UniConnectIdentityAdapter(sqlProvider),
    directory: new UniConnectDirectoryAdapter(sqlProvider),
    email,
    cipher: new AesGcmTokenCipher(TEST_KEY),
    rateLimiter: new InMemoryRateLimiter(),
    clock: systemClock,
    audit: new UniConnectAuditSink(sqlProvider),
    google: new DisabledGoogleOAuthClient(),
    classroom: classroomStub,
    config,
    activationSecret: "faculty-activation-test-secret-do-not-use",
  };

  const makePendingFaculty = async (name: string) => {
    const emailAddr = `${name.toLowerCase().replace(/\W+/g, ".")}@e2e-test.example`;
    const reg = await registerFaculty(deps, {
      fullName: name,
      email: emailAddr,
      password: "CorrectHorse9!",
      designation: "Lecturer",
      department: "CSE",
    });
    const row = await pg.query<{ id: string }>(`select id from "user" where email = $1`, [emailAddr]);
    return { profileId: reg.profileId, userId: row.rows[0].id as string };
  };

  return { pg, deps, email, makePendingFaculty };
}

function studentRejectionRow(reason: string): OutboxRow {
  return {
    id: "outbox-1",
    recipient: "student@e2e-test.example",
    subject: "Your UniConnect account application update",
    purpose: "rejection",
    template: "rejection",
    templateData: { name: "Ayesha Rahman", reason, verificationRequestId: "req-1" },
    status: "queued",
    attempts: 1,
    maxAttempts: 5,
    nextRetryAt: null,
    providerMessageId: null,
    lastError: null,
    verificationRequestId: "req-1",
    createdAt: null,
    updatedAt: null,
    sentAt: null,
  };
}

describe("faculty rejection email (decideFaculty, host PGLite, real adapters)", () => {
  let h: Harness;
  beforeEach(async () => {
    h = await makeHarness();
  });

  it("sends the exact admin-entered reason, escaped in HTML and verbatim in text", async () => {
    const f = await h.makePendingFaculty("Rejected Faculty");
    const result = await decideFaculty(h.deps, ADMIN, f.profileId, "REJECTED", REASON_WITH_HTML);
    assert.equal(result.emailSent, true);
    assert.equal(h.email.sent.length, 1);
    const msg = h.email.sent[0];
    assert.equal(msg.to, "rejected.faculty@e2e-test.example");
    assert.equal(msg.subject, "Your UniConnect account application update");
    assert.equal(
      msg.text,
      "We reviewed your request for a faculty account on UniConnect, but we could not approve it due to the following reason:\n\n" +
        `Reason: ${REASON_WITH_HTML}\n\n` +
        "You are welcome to register again with updated information, or reach out to the administrator if you need any help.",
    );
    // HTML body: the same structure, reason escaped (faculty escaper
    // also escapes ' as &#39;).
    assert.equal(
      msg.html,
      "<p>We reviewed your request for a faculty account on UniConnect, but we could not approve it due to the following reason:</p>" +
        "<p>Reason: ID photo &lt;blurred&gt; &amp; &quot;unreadable&quot; — &#39;retake&#39; needed</p>" +
        "<p>You are welcome to register again with updated information, or reach out to the administrator if you need any help.</p>",
    );
    assert.doesNotMatch(msg.html, /<blurred>/);
    assert.doesNotMatch(msg.text, /reregister|register\?/i);
  });

  it("a missing or empty reason fails validation and sends no email (rejection does not happen)", async () => {
    const f = await h.makePendingFaculty("No Reason Faculty");
    for (const bad of [undefined, null, "", "   "]) {
      await assert.rejects(
        () => decideFaculty(h.deps, ADMIN, f.profileId, "REJECTED", bad),
        /Reason is required/,
      );
    }
    assert.equal(h.email.sent.length, 0);
    const row = await h.pg.query<{ approval_status: string }>(
      `select approval_status from fac_faculty_profiles where id = $1`,
      [f.profileId],
    );
    assert.equal(row.rows[0].approval_status, "PENDING");
  });

  it("is sent exactly once per rejection action — a second decision attempt fails and sends nothing", async () => {
    const f = await h.makePendingFaculty("Twice Faculty");
    const result = await decideFaculty(h.deps, ADMIN, f.profileId, "REJECTED", "Could not verify employment");
    assert.equal(result.emailSent, true);
    assert.equal(h.email.sent.length, 1);
    // REJECTED is terminal: no outgoing transitions.
    await assert.rejects(
      () => decideFaculty(h.deps, ADMIN, f.profileId, "REJECTED", "Second reason"),
      /Cannot change status from REJECTED to REJECTED/,
    );
    await assert.rejects(
      () => decideFaculty(h.deps, ADMIN, f.profileId, "APPROVED", undefined),
      /Cannot change status from REJECTED to APPROVED/,
    );
    assert.equal(h.email.sent.length, 1);
    const history = await h.pg.query<{ to_status: string }>(
      `select to_status from fac_approval_history where faculty_profile_id = $1 order by created_at`,
      [f.profileId],
    );
    assert.deepEqual(
      history.rows.map((r) => r.to_status),
      ["PENDING", "REJECTED"],
    );
  });

  it("an email outage does not undo the rejection and is audited", async () => {
    const f = await h.makePendingFaculty("Email Fail Faculty");
    h.email.failNext = true;
    const result = await decideFaculty(h.deps, ADMIN, f.profileId, "REJECTED", "Could not verify employment");
    assert.equal(result.emailSent, false);
    const row = await h.pg.query<{ approval_status: string }>(
      `select approval_status from fac_faculty_profiles where id = $1`,
      [f.profileId],
    );
    assert.equal(row.rows[0].approval_status, "REJECTED");
    const audit = await h.pg.query(
      `select * from audit_logs where action = 'FACULTY_REJECTION_EMAIL_FAILED'`,
    );
    assert.equal(audit.rows.length, 1);
  });

  it("approval email is unchanged (activation link, no rejection copy)", async () => {
    const f = await h.makePendingFaculty("Approved Faculty");
    const result = await decideFaculty(h.deps, ADMIN, f.profileId, "APPROVED", undefined);
    assert.equal(result.emailSent, true);
    assert.equal(h.email.sent.length, 1);
    assert.equal(h.email.sent[0].subject, "Your UniConnect faculty account has been approved");
    assert.match(h.email.sent[0].html, /\/activate\?token=v1\./);
    assert.doesNotMatch(h.email.sent[0].text, /could not approve it/);
  });
});

describe("student rejection email (outbox template, pure render)", () => {
  it("buildDecisionEmailInput uses the exact new subject and keeps the dynamic reason", () => {
    const input = buildDecisionEmailInput({
      verificationRequestId: "req-1",
      name: "Ayesha Rahman",
      decision: "REJECTED",
      reason: "ID photo is unreadable.",
    });
    assert.equal(input.subject, "Your UniConnect account application update");
    assert.equal(input.purpose, "rejection");
    assert.equal(input.template, "rejection");
    assert.equal(input.templateData.reason, "ID photo is unreadable.");
  });

  it("renders the exact admin-entered reason, escaped in HTML and verbatim in text", () => {
    const msg = renderOutboxEmail(studentRejectionRow(REASON_WITH_HTML), {
      baseUrl: "https://uniconnect.example.com",
    });
    assert.equal(msg.subject, "Your UniConnect account application update");
    assert.equal(
      msg.text,
      "We reviewed your request for a student account on UniConnect, but we could not approve it due to the following reason:\n\n" +
        `Reason: ${REASON_WITH_HTML}\n\n` +
        "You are welcome to register again with updated information, or reach out to the administrator if you need any help.",
    );
    // HTML body: the same structure, reason escaped with the outbox
    // escaper (& < > " — a single quote stays literal there).
    assert.equal(
      msg.html,
      "<p>We reviewed your request for a student account on UniConnect, but we could not approve it due to the following reason:</p>" +
        "<p>Reason: ID photo &lt;blurred&gt; &amp; &quot;unreadable&quot; — 'retake' needed</p>" +
        "<p>You are welcome to register again with updated information, or reach out to the administrator if you need any help.</p>",
    );
    assert.doesNotMatch(msg.html ?? "", /<blurred>/);
    assert.doesNotMatch(msg.text, /reregister|register\?/i);
    assert.doesNotMatch(msg.text, /Hi,/);
    assert.doesNotMatch(msg.html ?? "", /href=/i);
  });

  it("a missing or empty reason fails validation (REASON_REQUIRED) — nothing is enqueued", () => {
    for (const bad of [undefined, null, "", "   "]) {
      const v = validateDecision("pending_review", "REJECTED", bad);
      assert.equal(v.ok, false);
      if (!v.ok) assert.equal(v.code, "REASON_REQUIRED");
    }
    // The decide path only enqueues after validateDecision returns ok,
    // so a REASON_REQUIRED failure can never produce an outbox row.
    assert.deepEqual(validateDecision("pending_review", "REJECTED", "ID photo is unreadable."), { ok: true });
  });

  it("a second decision on a terminal application is refused (ALREADY_DECIDED) — exactly once per decision", () => {
    for (const terminal of ["rejected", "approved"]) {
      const v = validateDecision(terminal, "REJECTED", "Some reason");
      assert.equal(v.ok, false);
      if (!v.ok) assert.equal(v.code, "ALREADY_DECIDED");
    }
  });

  it("approval email is unchanged", () => {
    const input = buildDecisionEmailInput({
      verificationRequestId: "req-1",
      name: "Ayesha Rahman",
      decision: "APPROVED",
      reason: "",
    });
    assert.equal(input.subject, "Your UniConnect registration was approved");
    assert.equal(input.purpose, "approval");
    const msg = renderOutboxEmail(
      {
        ...studentRejectionRow(""),
        subject: "Your UniConnect registration was approved",
        template: "approval",
        purpose: "approval",
      },
      { baseUrl: "https://uniconnect.example.com" },
    );
    assert.match(msg.text, /has been approved/);
    assert.match(msg.text, /\/login/);
    assert.doesNotMatch(msg.text, /could not approve it/);
  });
});
