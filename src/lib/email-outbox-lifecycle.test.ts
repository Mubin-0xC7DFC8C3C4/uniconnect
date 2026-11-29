import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  backoffMinutes,
  markOutboxFailed,
  markOutboxSent,
  requeueStaleSendingEmails,
  STALE_SENDING_AFTER_MINUTES,
  type OutboxDb,
} from "./email-outbox.server.ts";
import {
  drainOutboxInBackground,
  getRequestWaitUntil,
  sendDueEmails,
  type SendDueEmailsResult,
} from "./email-worker.server.ts";
import type { EmailAdapter } from "./email.server.ts";

type SeedRow = {
  id: string;
  status: "queued" | "sending" | "sent" | "failed";
  attempts?: number;
  maxAttempts?: number;
  /** ISO timestamp, or minutes-ago shorthand. */
  updatedAtMinutesAgo?: number;
};

/**
 * In-memory outbox that MODELS the SQL semantics the real statements
 * rely on: the claim and the reaper are atomic (filter + mutate with no
 * await in between, as one Postgres statement is), and the settle
 * updates only touch rows still in `sending` (the
 * `and status = 'sending'` guard). A fake that ignored either guard
 * could not prove the double-send tests below.
 */
function lifecycleDb(initial: SeedRow[]): {
  db: OutboxDb;
  rows: Map<string, Record<string, unknown>>;
  queries: { text: string; params: unknown[] }[];
} {
  const now = Date.now();
  const rows = new Map<string, Record<string, unknown>>(
    initial.map((r) => [
      r.id,
      {
        id: r.id,
        recipient: "student@example.com",
        subject: "Your UniConnect registration was approved",
        purpose: "approval",
        template: "approval",
        template_data: { name: "Ayesha Rahman", reason: "", verificationRequestId: "req-1" },
        status: r.status,
        attempts: r.attempts ?? 0,
        max_attempts: r.maxAttempts ?? 5,
        next_retry_at: new Date(now - 60_000).toISOString(),
        provider_message_id: null,
        last_error: null,
        verification_request_id: "req-1",
        created_at: new Date(now - 3_600_000).toISOString(),
        updated_at:
          r.updatedAtMinutesAgo === undefined
            ? new Date(now).toISOString()
            : new Date(now - r.updatedAtMinutesAgo * 60_000).toISOString(),
        sent_at: null,
      },
    ]),
  );
  const queries: { text: string; params: unknown[] }[] = [];
  const db: OutboxDb = {
    query: async (text, params = []) => {
      queries.push({ text, params });
      if (text.includes("stale-sending reaper")) {
        const ageMinutes = Number(params[0] ?? STALE_SENDING_AFTER_MINUTES);
        const limit = Number(params[1] ?? 10);
        const note = String(params[2] ?? "");
        const cutoff = now - ageMinutes * 60_000;
        const stale = [...rows.values()]
          .filter(
            (r) =>
              r.status === "sending" &&
              r.updated_at !== null &&
              new Date(String(r.updated_at)).getTime() < cutoff,
          )
          .sort((a, b) =>
            String(a.updated_at).localeCompare(String(b.updated_at)),
          )
          .slice(0, limit);
        for (const row of stale) {
          const attempts = Number(row.attempts) + 1;
          row.attempts = attempts;
          row.status = attempts >= Number(row.max_attempts) ? "failed" : "queued";
          if (row.status === "queued") {
            row.next_retry_at = new Date(
              now + backoffMinutes(attempts) * 60_000,
            ).toISOString();
          }
          row.last_error = note;
          row.updated_at = new Date(now).toISOString();
        }
        return stale.map((r) => ({ ...r }));
      }
      if (text.includes("for update skip locked")) {
        const limit = Number(params[0] ?? 10);
        // Models the real claim predicate: queued AND next_retry_at due.
        // A row the reaper just re-queued with backoff is NOT due yet.
        const due = [...rows.values()]
          .filter(
            (r) =>
              r.status === "queued" &&
              r.next_retry_at !== null &&
              new Date(String(r.next_retry_at)).getTime() <= now,
          )
          .slice(0, limit);
        for (const row of due) {
          row.status = "sending";
          row.attempts = Number(row.attempts) + 1;
        }
        return due.map((r) => ({ ...r }));
      }
      if (text.includes("set status = 'sent'")) {
        const row = rows.get(String(params[0]));
        if (row && row.status === "sending") {
          row.status = "sent";
          row.provider_message_id = params[1];
          row.sent_at = new Date().toISOString();
        }
        return [];
      }
      if (text.includes("set status = 'queued'")) {
        const row = rows.get(String(params[0]));
        if (row && row.status === "sending") {
          row.status = "queued";
          row.last_error = params[1];
        }
        return [];
      }
      if (text.includes("set status = 'failed'")) {
        const row = rows.get(String(params[0]));
        if (row && row.status === "sending") {
          row.status = "failed";
          row.last_error = params[1];
        }
        return [];
      }
      throw new Error(`unexpected query in fake db: ${text.slice(0, 80)}`);
    },
  };
  return { db, rows, queries };
}

const BASE_URL = "https://uniconnect.example.com";
const okAdapter: EmailAdapter = {
  send: async () => ({ messageId: "provider-msg-1" }),
};

describe("requeueStaleSendingEmails (stale-sending reaper)", () => {
  it("re-queues a row stuck in sending beyond 30 min, with attempt + backoff", async () => {
    const { db, rows } = lifecycleDb([
      { id: "stale-1", status: "sending", attempts: 1, updatedAtMinutesAgo: 31 },
    ]);
    const reaped = await requeueStaleSendingEmails(db);
    assert.equal(reaped.length, 1);
    assert.equal(reaped[0].id, "stale-1");
    const row = rows.get("stale-1");
    assert.equal(row?.status, "queued");
    assert.equal(row?.attempts, 2);
    assert.match(String(row?.last_error), /stale sending/);
    // Backoff for attempt 2 is 10 minutes: not due immediately.
    assert.ok(new Date(String(row?.next_retry_at)).getTime() > Date.now() + 9 * 60_000);
  });

  it("leaves a fresh sending row alone (5 min old)", async () => {
    const { db, rows } = lifecycleDb([
      { id: "fresh-1", status: "sending", attempts: 1, updatedAtMinutesAgo: 5 },
    ]);
    assert.deepEqual(await requeueStaleSendingEmails(db), []);
    assert.equal(rows.get("fresh-1")?.status, "sending");
    assert.equal(rows.get("fresh-1")?.attempts, 1);
  });

  it("terminally fails a stale row that has exhausted its attempts", async () => {
    const { db, rows } = lifecycleDb([
      { id: "stale-1", status: "sending", attempts: 4, maxAttempts: 5, updatedAtMinutesAgo: 60 },
    ]);
    const reaped = await requeueStaleSendingEmails(db);
    assert.equal(reaped.length, 1);
    assert.equal(rows.get("stale-1")?.status, "failed");
    assert.equal(rows.get("stale-1")?.attempts, 5);
  });

  it("claims with FOR UPDATE SKIP LOCKED and only touches old sending rows", async () => {
    const { db, queries } = lifecycleDb([
      { id: "stale-1", status: "sending", attempts: 1, updatedAtMinutesAgo: 31 },
    ]);
    await requeueStaleSendingEmails(db, { ageMinutes: 30 });
    assert.equal(queries.length, 1);
    assert.match(queries[0].text, /for update skip locked/);
    assert.match(queries[0].text, /status = 'sending'/);
    assert.match(queries[0].text, /updated_at </);
    assert.equal(queries[0].params[0], "30");
  });
});

describe("sendDueEmails runs the reaper first", () => {
  it("reaps a stale row and sends the queued row in the same pass", async () => {
    const { db, rows } = lifecycleDb([
      { id: "stale-1", status: "sending", attempts: 1, updatedAtMinutesAgo: 45 },
      { id: "queued-1", status: "queued" },
    ]);
    const result = await sendDueEmails(db, { adapter: okAdapter, baseUrl: BASE_URL });
    assert.equal(result.reapedStale, 1);
    assert.equal(result.claimed, 1);
    assert.equal(result.sent, 1);
    // The reaped row was re-queued with backoff, not sent.
    assert.equal(rows.get("stale-1")?.status, "queued");
    assert.equal(rows.get("queued-1")?.status, "sent");
    assert.equal(rows.get("queued-1")?.provider_message_id, "provider-msg-1");
  });
});

describe("no double-send", () => {
  it("two concurrent drains send each row exactly once", async () => {
    const { db, rows } = lifecycleDb([{ id: "queued-1", status: "queued" }]);
    let sendCalls = 0;
    const adapter: EmailAdapter = {
      send: async () => {
        sendCalls += 1;
        return { messageId: "provider-msg-1" };
      },
    };
    const [a, b] = await Promise.all([
      sendDueEmails(db, { adapter, baseUrl: BASE_URL }),
      sendDueEmails(db, { adapter, baseUrl: BASE_URL }),
    ]);
    assert.equal(sendCalls, 1);
    assert.equal(a.claimed + b.claimed, 1);
    assert.equal(a.sent + b.sent, 1);
    assert.equal(rows.get("queued-1")?.status, "sent");
  });

  it("a late settle is a no-op once the reaper handed the row to another drain", async () => {
    const { db, rows, queries } = lifecycleDb([
      { id: "row-1", status: "queued" },
    ]);
    // Simulate: drain 1 claimed the row, the reaper re-queued it, drain 2
    // claimed + sent it. Drain 1's late settle must not touch it.
    const row = rows.get("row-1");
    assert.ok(row);
    row.status = "sent";
    row.provider_message_id = "provider-msg-2";
    await markOutboxSent(db, "row-1", "provider-msg-1");
    assert.equal(rows.get("row-1")?.status, "sent");
    assert.equal(rows.get("row-1")?.provider_message_id, "provider-msg-2");
    assert.match(
      queries.find((q) => q.text.includes("set status = 'sent'"))?.text ?? "",
      /and status = 'sending'/,
    );
  });

  it("markOutboxFailed also only settles rows still in sending", async () => {
    const { db, queries } = lifecycleDb([{ id: "row-1", status: "queued" }]);
    await markOutboxFailed(
      db,
      {
        id: "row-1",
        attempts: 1,
        maxAttempts: 5,
      },
      "boom",
    );
    assert.match(
      queries.find((q) => q.text.includes("set status = 'queued'"))?.text ?? "",
      /and status = 'sending'/,
    );
  });
});

describe("sent only on provider success", () => {
  it("a provider failure never marks sent", async () => {
    const { db, rows } = lifecycleDb([{ id: "queued-1", status: "queued" }]);
    const adapter: EmailAdapter = {
      send: async () => {
        throw new Error("provider down");
      },
    };
    const result = await sendDueEmails(db, { adapter, baseUrl: BASE_URL });
    assert.equal(result.sent, 0);
    assert.equal(result.failed, 1);
    assert.equal(rows.get("queued-1")?.status, "queued");
    assert.equal(rows.get("queued-1")?.provider_message_id, null);
  });
});

describe("drainOutboxInBackground + getRequestWaitUntil", () => {
  it("attaches the drain to waitUntil when one is supplied", async () => {
    const seen: Promise<unknown>[] = [];
    const result: SendDueEmailsResult = {
      reapedStale: 0,
      claimed: 1,
      sent: 1,
      failed: 0,
      logOnlyNotDelivered: 0,
    };
    const returned = await drainOutboxInBackground(
      { drain: async () => result },
      { waitUntil: (p) => void seen.push(p) },
    );
    assert.deepEqual(returned, result);
    assert.equal(seen.length, 1);
    assert.deepEqual(await seen[0], result);
  });

  it("still drains without waitUntil, and a failed drain resolves null without rejecting", async () => {
    const errors: unknown[] = [];
    const returned = await drainOutboxInBackground(
      {
        drain: async () => {
          throw new Error("DB down");
        },
      },
      { onError: (err) => void errors.push(err) },
    );
    assert.equal(returned, null);
    assert.equal(errors.length, 1);
    assert.match((errors[0] as Error).message, /DB down/);
  });

  it("getRequestWaitUntil reads the Nitro-attached waitUntil and nothing else", () => {
    const waitUntil = () => undefined;
    assert.equal(getRequestWaitUntil({ waitUntil }), waitUntil);
    assert.equal(getRequestWaitUntil({}), null);
    assert.equal(getRequestWaitUntil({ waitUntil: "not-a-function" }), null);
    assert.equal(getRequestWaitUntil(null), null);
    assert.equal(getRequestWaitUntil(undefined), null);
  });
});
