import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { LOG_ONLY_MESSAGE_ID, sendDueEmails } from "./email-worker.server.ts";
import type { OutboxDb } from "./email-outbox.server.ts";
import { EmailRateLimitedError, type EmailAdapter } from "./email.server.ts";

/** In-memory outbox: the fake `query` implements the claim/settle SQL. */
function memoryDb(initial: {
  id: string;
  recipient: string;
  subject: string;
  purpose: string;
  template: string;
  templateData: Record<string, unknown>;
  attempts?: number;
  maxAttempts?: number;
  nextRetryAt?: string | null;
}[]): { db: OutboxDb; rows: Map<string, Record<string, unknown>> } {
  const rows = new Map<string, Record<string, unknown>>(
    initial.map((r) => [
      r.id,
      {
        id: r.id,
        recipient: r.recipient,
        subject: r.subject,
        purpose: r.purpose,
        template: r.template,
        template_data: r.templateData,
        status: "queued",
        attempts: r.attempts ?? 0,
        max_attempts: r.maxAttempts ?? 5,
        next_retry_at: r.nextRetryAt ?? null,
        provider_message_id: null,
        last_error: null,
        verification_request_id: "req-1",
        created_at: new Date().toISOString(),
        updated_at: null,
        sent_at: null,
      },
    ]),
  );
  const db: OutboxDb = {
    query: async (text, params = []) => {
      if (text.includes("stale-sending reaper")) {
        // Reaper: no row is 'sending' in these tests, so nothing is stale.
        return [];
      }
      if (text.includes("for update skip locked")) {
        // Claim: due queued rows, oldest first, move to sending, bump attempts.
        const limit = Number(params[0] ?? 10);
        const due = [...rows.values()]
          .filter((r) => r.status === "queued")
          .slice(0, limit);
        for (const row of due) {
          row.status = "sending";
          row.attempts = Number(row.attempts) + 1;
        }
        return due.map((r) => ({ ...r }));
      }
      if (text.includes("set status = 'sent'")) {
        const row = rows.get(String(params[0]));
        assert.ok(row, "sent row must exist");
        // Models the `and status = 'sending'` settle guard.
        assert.equal(row.status, "sending", "only a sending row may be settled");
        row.status = "sent";
        row.provider_message_id = params[1];
        row.sent_at = new Date().toISOString();
        return [];
      }
      if (text.includes("set status = 'queued'")) {
        // Retry with backoff.
        const row = rows.get(String(params[0]));
        assert.ok(row, "retried row must exist");
        assert.equal(row.status, "sending", "only a sending row may be settled");
        row.status = "queued";
        row.last_error = params[1];
        return [];
      }
      if (text.includes("set status = 'failed'")) {
        const row = rows.get(String(params[0]));
        assert.ok(row, "failed row must exist");
        assert.equal(row.status, "sending", "only a sending row may be settled");
        row.status = "failed";
        row.last_error = params[1];
        return [];
      }
      throw new Error(`unexpected query in fake db: ${text.slice(0, 80)}`);
    },
  };
  return { db, rows };
}

function approvalRow(id: string): Parameters<typeof memoryDb>[0][number] {
  return {
    id,
    recipient: "student@example.com",
    subject: "Your UniConnect registration was approved",
    purpose: "approval",
    template: "approval",
    templateData: { name: "Ayesha Rahman", reason: "", verificationRequestId: "req-1" },
  };
}

const BASE_URL = "https://uniconnect.example.com";

describe("sendDueEmails", () => {
  it("marks sent only on provider success, with the provider message id", async () => {
    const { db, rows } = memoryDb([approvalRow("outbox-1")]);
    const adapter: EmailAdapter = {
      send: async () => ({ messageId: "provider-msg-1" }),
    };
    const result = await sendDueEmails(db, { adapter, baseUrl: BASE_URL });
    assert.deepEqual(result, { reapedStale: 0, claimed: 1, sent: 1, failed: 0, logOnlyNotDelivered: 0 });
    assert.equal(rows.get("outbox-1")?.status, "sent");
    assert.equal(rows.get("outbox-1")?.provider_message_id, "provider-msg-1");
    assert.ok(rows.get("outbox-1")?.sent_at);
  });

  it("marks failed with backoff on provider failure and retries until max attempts", async () => {
    const { db, rows } = memoryDb([approvalRow("outbox-1")]);
    const adapter: EmailAdapter = {
      send: async () => {
        throw new Error("Resend email send failed (HTTP 500)");
      },
    };
    const result = await sendDueEmails(db, { adapter, baseUrl: BASE_URL });
    assert.equal(result.claimed, 1);
    assert.equal(result.sent, 0);
    assert.equal(result.failed, 1);
    // attempts=1 < maxAttempts=5 -> re-queued, not terminal.
    assert.equal(rows.get("outbox-1")?.status, "queued");
    assert.match(String(rows.get("outbox-1")?.last_error), /HTTP 500/);
  });

  it("re-queues (not terminal) when the provider rate-limits (429 with Retry-After)", async () => {
    const { db, rows } = memoryDb([approvalRow("outbox-1")]);
    const adapter: EmailAdapter = {
      send: async () => {
        throw new EmailRateLimitedError(120);
      },
    };
    const result = await sendDueEmails(db, { adapter, baseUrl: BASE_URL });
    assert.equal(result.claimed, 1);
    assert.equal(result.sent, 0);
    assert.equal(result.failed, 1);
    // Rate limit is retryable: attempts=1 < maxAttempts=5 -> re-queued.
    // The 120 s Retry-After reaches markOutboxFailed (SQL-level
    // seconds-interval assertion lives in email-outbox.server.test.ts).
    assert.equal(rows.get("outbox-1")?.status, "queued");
    assert.match(String(rows.get("outbox-1")?.last_error), /retry after 120s/);
  });

  it("marks terminally failed after max attempts", async () => {
    const { db, rows } = memoryDb([
      { ...approvalRow("outbox-1"), attempts: 4, maxAttempts: 5 },
    ]);
    const adapter: EmailAdapter = {
      send: async () => {
        throw new Error("Brevo email send failed (HTTP 401)");
      },
    };
    const result = await sendDueEmails(db, { adapter, baseUrl: BASE_URL });
    assert.equal(result.failed, 1);
    // Claim bumped attempts 4 -> 5, which is maxAttempts -> terminal.
    assert.equal(rows.get("outbox-1")?.status, "failed");
  });

  it("never marks delivered when only recorded (log-only dev adapter)", async () => {
    const { db, rows } = memoryDb([approvalRow("outbox-1")]);
    const adapter: EmailAdapter = {
      send: async () => ({ messageId: LOG_ONLY_MESSAGE_ID }),
    };
    const result = await sendDueEmails(db, { adapter, baseUrl: BASE_URL });
    assert.deepEqual(result, { reapedStale: 0, claimed: 1, sent: 0, failed: 1, logOnlyNotDelivered: 1 });
    assert.equal(rows.get("outbox-1")?.status, "failed");
    assert.match(String(rows.get("outbox-1")?.last_error), /only logged, never delivered/);
  });

  it("fails the row (with backoff) when no public base URL is configured", async () => {
    const { db, rows } = memoryDb([approvalRow("outbox-1")]);
    const adapter: EmailAdapter = {
      send: async () => ({ messageId: "provider-msg-1" }),
    };
    const result = await sendDueEmails(db, {
      adapter,
      baseUrl: null,
      env: {},
    });
    assert.equal(result.failed, 1);
    assert.equal(result.sent, 0);
    assert.equal(rows.get("outbox-1")?.status, "queued");
    assert.match(String(rows.get("outbox-1")?.last_error), /APP_BASE_URL/);
  });

  it("returns zeros when nothing is due and one bad row does not block the rest", async () => {
    const { db } = memoryDb([]);
    const adapter: EmailAdapter = {
      send: async () => ({ messageId: "provider-msg-1" }),
    };
    assert.deepEqual(await sendDueEmails(db, { adapter, baseUrl: BASE_URL }), {
      reapedStale: 0,
      claimed: 0,
      sent: 0,
      failed: 0,
      logOnlyNotDelivered: 0,
    });

    const mixed = memoryDb([
      {
        ...approvalRow("outbox-bad"),
        template: "password_reset",
        purpose: "password_reset",
      },
      approvalRow("outbox-good"),
    ]);
    const result = await sendDueEmails(mixed.db, { adapter, baseUrl: BASE_URL });
    assert.equal(result.claimed, 2);
    assert.equal(result.sent, 1);
    assert.equal(result.failed, 1);
    assert.equal(mixed.rows.get("outbox-good")?.status, "sent");
    assert.equal(mixed.rows.get("outbox-bad")?.status, "queued");
  });
});
