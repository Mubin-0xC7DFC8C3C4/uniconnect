import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  assertSafeTemplateData,
  backoffMinutes,
  buildDecisionEmailInput,
  claimDueEmails,
  enqueueOutboxEmail,
  markOutboxFailed,
  markOutboxSent,
  parseOutboxRow,
  renderOutboxEmail,
  requeueOutboxEmail,
  resolvePublicBaseUrl,
  type OutboxDb,
  type OutboxRow,
} from "./email-outbox.server.ts";

function recordingDb(
  claimRows: Record<string, unknown>[] = [],
): { db: OutboxDb; queries: { text: string; params: unknown[] }[] } {
  const queries: { text: string; params: unknown[] }[] = [];
  const db: OutboxDb = {
    query: async (text, params = []) => {
      queries.push({ text, params });
      if (text.includes("for update skip locked")) return claimRows;
      if (text.includes("returning id")) return [{ id: "outbox-1" }];
      return [];
    },
  };
  return { db, queries };
}

function outboxRow(overrides: Partial<OutboxRow> = {}): OutboxRow {
  return {
    id: "outbox-1",
    recipient: "student@example.com",
    // Only the REJECTION email goes through the outbox now (2026-11-29
    // redesign): the approval email is sent directly (it is a plain
    // approval email — no token, no code — and must never be persisted
    // in the outbox).
    subject: "Your UniConnect account application update",
    purpose: "rejection",
    template: "rejection",
    templateData: { name: "Ayesha Rahman", reason: "ID photo is unreadable.", verificationRequestId: "req-1" },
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
    ...overrides,
  };
}

describe("enqueueOutboxEmail", () => {
  it("inserts the row and returns its id", async () => {
    const { db, queries } = recordingDb();
    const result = await enqueueOutboxEmail(db, {
      recipient: "student@example.com",
      subject: "Your UniConnect registration decision",
      purpose: "rejection",
      templateData: { name: "Ayesha Rahman", reason: "ID photo is unreadable." },
      verificationRequestId: "req-1",
    });
    assert.equal(result.id, "outbox-1");
    assert.equal(queries.length, 1);
    assert.match(queries[0].text, /insert into email_outbox/);
    assert.equal(queries[0].params[0], "student@example.com");
    assert.equal(queries[0].params[2], "rejection");
    const data = JSON.parse(String(queries[0].params[4])) as Record<string, unknown>;
    assert.equal(data.name, "Ayesha Rahman");
  });

  it("rejects a bad recipient, an empty subject, and an unknown purpose", async () => {
    const { db } = recordingDb();
    await assert.rejects(
      () => enqueueOutboxEmail(db, { recipient: "not-an-email", subject: "x", purpose: "rejection" }),
      /email address/,
    );
    await assert.rejects(
      () => enqueueOutboxEmail(db, { recipient: "a@b.co", subject: "  ", purpose: "rejection" }),
      /subject is required/,
    );
    await assert.rejects(
      () =>
        enqueueOutboxEmail(db, {
          recipient: "a@b.co",
          subject: "x",
          purpose: "carrier_pigeon" as never,
        }),
      /Invalid outbox purpose/,
    );
  });
});

describe("assertSafeTemplateData (never persist secrets)", () => {
  it("rejects OTP / code / token / password keys", () => {
    for (const key of ["otp", "otpCode", "code", "resetToken", "password", "secret"]) {
      assert.throws(
        () => assertSafeTemplateData({ [key]: "123456" }),
        /must never hold secrets/,
      );
    }
  });

  it("accepts the decision-email keys (name, reason, request id)", () => {
    assertSafeTemplateData({
      name: "Ayesha Rahman",
      reason: "ID is unreadable.",
      verificationRequestId: "req-1",
    });
  });
});

describe("buildDecisionEmailInput", () => {
  // Only the rejection input is built for the outbox now (2026-11-29
  // redesign): the approval email is sent directly, never enqueued.
  it("builds the rejection input carrying the admin reason", () => {
    const input = buildDecisionEmailInput({
      verificationRequestId: "req-1",
      name: null,
      decision: "REJECTED",
      reason: "The name on the card does not match.",
    });
    assert.equal(input.purpose, "rejection");
    assert.equal(input.subject, "Your UniConnect account application update");
    assert.equal(input.templateData.reason, "The name on the card does not match.");
  });
});

describe("renderOutboxEmail", () => {
  it("renders rejection in the exact owner-specified structure with the admin reason and no internal data", () => {
    const msg = renderOutboxEmail(
      outboxRow({
        templateData: { name: "Ayesha", reason: "ID photo is unreadable.", verificationRequestId: "req-1" },
      }),
      { baseUrl: "https://uniconnect.example.com" },
    );
    // Exact structure, verbatim: review sentence, "Reason: <reason>",
    // re-register / contact-admin sentence — no greeting, no link, no
    // sign-off.
    assert.equal(
      msg.text,
      "We reviewed your request for a student account on UniConnect, but we could not approve it due to the following reason:\n\n" +
        "Reason: ID photo is unreadable.\n\n" +
        "You are welcome to register again with updated information, or reach out to the administrator if you need any help.",
    );
    assert.equal(
      msg.html,
      "<p>We reviewed your request for a student account on UniConnect, but we could not approve it due to the following reason:</p>" +
        "<p>Reason: ID photo is unreadable.</p>" +
        "<p>You are welcome to register again with updated information, or reach out to the administrator if you need any help.</p>",
    );
    assert.doesNotMatch(msg.text, /confidence|ocr_json|auto_verified|internal/i);
  });

  it("renders rejection with NO re-registration link (owner structure is the whole body)", () => {
    const msg = renderOutboxEmail(
      outboxRow({
        templateData: { name: "Ayesha", reason: "ID photo is unreadable.", verificationRequestId: "req-1" },
      }),
      { baseUrl: "https://uniconnect.example.com" },
    );
    // Re-registration itself is unchanged (still works via
    // /register?reregister=1, OTP-first) — the email simply does not
    // link it, and carries no token.
    assert.doesNotMatch(msg.text, /reregister|register\?/i);
    assert.doesNotMatch(msg.text, /token=/i);
    assert.doesNotMatch(msg.html ?? "", /href=/i);
    assert.doesNotMatch(msg.text, /Hi,/);
    // The reason is still there — the link's absence does not remove it.
    assert.match(msg.text, /ID photo is unreadable\./);
  });

  it("refuses to render OTP-carrying templates", () => {
    assert.throws(
      () =>
        renderOutboxEmail(
          outboxRow({ purpose: "password_reset", template: "password_reset" }),
          { baseUrl: "https://uniconnect.example.com" },
        ),
      /must never be persisted/,
    );
  });
});

describe("resolvePublicBaseUrl", () => {
  it("prefers APP_BASE_URL, falls back to BETTER_AUTH_URL, strips trailing slashes", () => {
    assert.equal(
      resolvePublicBaseUrl({ APP_BASE_URL: "https://app.example.com/" }),
      "https://app.example.com",
    );
    assert.equal(
      resolvePublicBaseUrl({ BETTER_AUTH_URL: "https://auth.example.com" }),
      "https://auth.example.com",
    );
    assert.equal(resolvePublicBaseUrl({}), null);
  });
});

describe("backoffMinutes", () => {
  it("grows exponentially and caps at 120", () => {
    assert.deepEqual(
      [1, 2, 3, 4, 5, 6, 10].map((a) => backoffMinutes(a)),
      [5, 10, 20, 40, 80, 120, 120],
    );
  });
});

describe("claimDueEmails (single-statement SKIP LOCKED claim)", () => {
  it("claims with FOR UPDATE SKIP LOCKED and parses rows", async () => {
    const claimRows = [
      {
        id: "outbox-1",
        recipient: "student@example.com",
        subject: "s",
        purpose: "rejection",
        template: "rejection",
        template_data: { name: "Ayesha" },
        status: "sending",
        attempts: 1,
        max_attempts: 5,
        next_retry_at: null,
        provider_message_id: null,
        last_error: null,
        verification_request_id: "req-1",
        created_at: null,
        updated_at: null,
        sent_at: null,
      },
    ];
    const { db, queries } = recordingDb(claimRows);
    const rows = await claimDueEmails(db, { batchSize: 10 });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, "outbox-1");
    assert.equal(rows[0].status, "sending");
    assert.equal(rows[0].attempts, 1);
    assert.deepEqual(rows[0].templateData, { name: "Ayesha" });
    assert.match(queries[0].text, /for update skip locked/);
    assert.match(queries[0].text, /returning o\.\*/);
    assert.deepEqual(queries[0].params, [10]);
  });
});

describe("settle helpers", () => {
  it("markOutboxSent only runs on provider success (caller-owned)", async () => {
    const { db, queries } = recordingDb();
    await markOutboxSent(db, "outbox-1", "provider-msg-9");
    assert.match(queries[0].text, /status = 'sent'/);
    assert.deepEqual(queries[0].params, ["outbox-1", "provider-msg-9"]);
  });

  it("markOutboxFailed re-queues with backoff while attempts remain", async () => {
    const { db, queries } = recordingDb();
    await markOutboxFailed(db, outboxRow({ attempts: 1, maxAttempts: 5 }), "boom");
    assert.match(queries[0].text, /status = 'queued'/);
    assert.match(queries[0].text, /next_retry_at = now\(\)/);
    assert.match(queries[0].text, /' minutes'/);
    assert.equal(queries[0].params[2], "5"); // backoffMinutes(1)
  });

  it("markOutboxFailed with retryAfterSeconds re-queues in SECONDS (provider Retry-After beats backoff)", async () => {
    const { db, queries } = recordingDb();
    await markOutboxFailed(db, outboxRow({ attempts: 1, maxAttempts: 5 }), "Email provider rate-limited (HTTP 429); retry after 120s", {
      retryAfterSeconds: 120,
    });
    assert.match(queries[0].text, /status = 'queued'/);
    assert.match(queries[0].text, /next_retry_at = now\(\)/);
    assert.match(queries[0].text, /' seconds'/);
    assert.doesNotMatch(queries[0].text, /' minutes'/);
    assert.equal(queries[0].params[2], "120"); // Retry-After, not backoffMinutes(1) = 5
  });

  it("markOutboxFailed ignores retryAfterSeconds when the failure is terminal", async () => {
    const { db, queries } = recordingDb();
    await markOutboxFailed(db, outboxRow({ attempts: 5, maxAttempts: 5 }), "boom", {
      retryAfterSeconds: 120,
    });
    assert.match(queries[0].text, /status = 'failed'/);
    assert.doesNotMatch(queries[0].text, /next_retry_at/);
  });

  it("markOutboxFailed is terminal after max attempts", async () => {
    const { db, queries } = recordingDb();
    await markOutboxFailed(db, outboxRow({ attempts: 5, maxAttempts: 5 }), "boom");
    assert.match(queries[0].text, /status = 'failed'/);
    assert.doesNotMatch(queries[0].text, /next_retry_at/);
  });

  it("requeueOutboxEmail resets a failed row to queued", async () => {
    const { db, queries } = recordingDb();
    await requeueOutboxEmail(db, "outbox-1");
    assert.match(queries[0].text, /status = 'queued'/);
    assert.match(queries[0].text, /attempts = 0/);
    assert.match(queries[0].text, /status = 'failed'/);
  });
});

describe("parseOutboxRow", () => {
  it("parses jsonb template_data given as text or object", () => {
    const asText = parseOutboxRow({
      id: "x",
      recipient: "a@b.co",
      subject: "s",
      purpose: "rejection",
      template: "rejection",
      template_data: '{"name":"Ayesha"}',
      status: "queued",
      attempts: 0,
      max_attempts: 5,
    });
    assert.deepEqual(asText.templateData, { name: "Ayesha" });
    const asObject = parseOutboxRow({
      id: "x",
      recipient: "a@b.co",
      subject: "s",
      purpose: "rejection",
      template: "rejection",
      template_data: { name: "Ayesha" },
      status: "queued",
      attempts: 0,
      max_attempts: 5,
    });
    assert.deepEqual(asObject.templateData, { name: "Ayesha" });
  });
});
