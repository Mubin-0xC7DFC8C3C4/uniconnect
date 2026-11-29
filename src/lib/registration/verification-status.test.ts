import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  generateStatusToken,
  getVerificationStatusByToken,
  hashStatusToken,
  isStatusTokenLive,
  issueVerificationStatusToken,
  VerificationStatusNotFoundError,
  type DbPort,
} from "./verification-status.server.ts";

function liveTokenRow(overrides: Record<string, unknown> = {}) {
  return {
    token_hash: "hash-req-a",
    verification_request_id: "req-a",
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    consumed_at: null,
    ...overrides,
  };
}

function statusRow(status = "pending_review", studentStatus = "pending_review") {
  return {
    status,
    student_status: studentStatus,
    decision_reason: null,
    submitted_at: new Date("2026-11-27T10:00:00.000Z").toISOString(),
    decided_at: null,
  };
}

describe("status tokens (pure helpers)", () => {
  it("generates a 43-char base64url token; hashing is deterministic, plaintext never equals the hash", () => {
    const token = generateStatusToken();
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(hashStatusToken(token), hashStatusToken(token));
    assert.notEqual(hashStatusToken(token), token);
    assert.notEqual(generateStatusToken(), token);
  });

  it("isStatusTokenLive: live only when unconsumed and unexpired", () => {
    const row = liveTokenRow() as unknown as Parameters<typeof isStatusTokenLive>[0];
    assert.equal(isStatusTokenLive(row), true);
    assert.equal(
      isStatusTokenLive({ ...row, consumed_at: new Date().toISOString() } as never),
      false,
    );
    assert.equal(
      isStatusTokenLive({ ...row, expires_at: new Date(Date.now() - 1000).toISOString() } as never),
      false,
    );
  });
});

describe("issueVerificationStatusToken", () => {
  it("stores only the SHA-256 hash — the plaintext token never reaches the DB", async () => {
    const inserts: { text: string; params: unknown[] }[] = [];
    const run = async (fn: (db: DbPort) => Promise<void>) =>
      fn({
        query: async (text, params = []) => {
          inserts.push({ text, params });
          return [];
        },
      });
    const token = await issueVerificationStatusToken("req-a", { db: run });
    assert.match(token, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(inserts.length, 1);
    assert.match(inserts[0].text, /insert into verification_status_tokens/);
    assert.equal(inserts[0].params[0], hashStatusToken(token));
    assert.equal(inserts[0].params[1], "req-a");
    assert.ok(!inserts[0].params.some((p) => p === token));
  });
});

describe("getVerificationStatusByToken", () => {
  function fakeDb(opts: {
    tokenRow?: Record<string, unknown> | null;
    status?: string;
    studentStatus?: string;
  } = {}): { db: DbPort; queries: { text: string; params: unknown[] }[] } {
    const queries: { text: string; params: unknown[] }[] = [];
    const tokenRow =
      opts.tokenRow === undefined
        ? { ...liveTokenRow(), token_hash: hashStatusToken("test-token") }
        : opts.tokenRow;
    // Stateful consume, modelling Postgres exactly: the token row's
    // `consumed_at` starts as the fixture says, and the atomic
    // `UPDATE … WHERE consumed_at IS NULL RETURNING` flips it once —
    // the first UPDATE returns the row, every later one returns [].
    // A stateless fake (always []) would read as "lost the race" and
    // wrongly 404 every terminal read (SEC-30).
    let consumed =
      tokenRow !== null && tokenRow.consumed_at !== null && tokenRow.consumed_at !== undefined;
    const db: DbPort = {
      query: async (text, params = []) => {
        queries.push({ text, params });
        if (text.includes("from verification_status_tokens")) {
          // A real lookup is by hash: only return the row when the queried
          // hash matches it — otherwise the token is unknown (404).
          if (!tokenRow || params[0] !== tokenRow.token_hash) return [];
          return [
            {
              ...tokenRow,
              consumed_at: consumed ? new Date().toISOString() : tokenRow.consumed_at,
            },
          ];
        }
        if (text.includes("update verification_status_tokens")) {
          if (consumed) return [];
          consumed = true;
          return [{ token_hash: params[0] }];
        }
        if (text.includes("from verification_requests")) {
          return [statusRow(opts.status, opts.studentStatus)];
        }
        return [];
      },
    };
    return { db, queries };
  }

  it("unknown token hash -> 404 VERIFICATION_NOT_FOUND (no oracle)", async () => {
    const { db, queries } = fakeDb({ tokenRow: null });
    await assert.rejects(
      () => getVerificationStatusByToken("test-token", { db }),
      (err: unknown) => {
        assert.ok(err instanceof VerificationStatusNotFoundError);
        assert.equal((err as { status: number }).status, 404);
        assert.equal((err as { code: string }).code, "VERIFICATION_NOT_FOUND");
        return true;
      },
    );
    // Only the token lookup ran — no status read for an unknown token.
    assert.equal(queries.filter((q) => q.text.includes("from verification_requests")).length, 0);
  });

  it("expired or consumed token -> same 404", async () => {
    for (const tokenRow of [
      { ...liveTokenRow(), token_hash: hashStatusToken("test-token"), expires_at: new Date(Date.now() - 1000).toISOString() },
      { ...liveTokenRow(), token_hash: hashStatusToken("test-token"), consumed_at: new Date().toISOString() },
    ]) {
      const { db } = fakeDb({ tokenRow });
      await assert.rejects(() => getVerificationStatusByToken("test-token", { db }), /No verification request found/);
    }
  });

  it("wrong token for a live row -> 404 (hash lookup, not request-id lookup)", async () => {
    const { db } = fakeDb();
    await assert.rejects(
      () => getVerificationStatusByToken("some-other-token", { db }),
      (err: unknown) => {
        assert.equal((err as { code: string }).code, "VERIFICATION_NOT_FOUND");
        return true;
      },
    );
  });

  it("pending request -> status returned, token NOT consumed (polling keeps working)", async () => {
    const { db, queries } = fakeDb();
    const status = await getVerificationStatusByToken("test-token", { db });
    assert.equal(status.status, "pending_review");
    assert.equal(status.studentStatus, "pending_review");
    // The status read is scoped to the token's request id — never to a
    // caller-supplied application id.
    const statusQuery = queries.find((q) => q.text.includes("from verification_requests"));
    assert.equal(statusQuery?.params[0], "req-a");
    assert.equal(
      queries.filter((q) => q.text.includes("update verification_status_tokens")).length,
      0,
    );
  });

  it("terminal request -> status returned AND the token is consumed (one delivery)", async () => {
    const { db, queries } = fakeDb({ status: "approved", studentStatus: "active" });
    const status = await getVerificationStatusByToken("test-token", { db });
    assert.equal(status.status, "approved");
    assert.equal(status.studentStatus, "active");
    assert.equal(
      queries.filter((q) => q.text.includes("update verification_status_tokens")).length,
      1,
    );
  });

  it("SEC-30: sequential double-consume of a terminal token -> second read is 404 (already delivered)", async () => {
    const { db, queries } = fakeDb({ status: "approved", studentStatus: "active" });
    const first = await getVerificationStatusByToken("test-token", { db });
    assert.equal(first.status, "approved");
    await assert.rejects(
      () => getVerificationStatusByToken("test-token", { db }),
      (err: unknown) => {
        assert.ok(err instanceof VerificationStatusNotFoundError);
        assert.equal((err as { status: number }).status, 404);
        assert.equal((err as { code: string }).code, "VERIFICATION_NOT_FOUND");
        return true;
      },
    );
    // The second call 404s at the live check (consumed_at is set), so no
    // second consume UPDATE runs — exactly one UPDATE, one delivery.
    assert.equal(
      queries.filter((q) => q.text.includes("update verification_status_tokens")).length,
      1,
    );
    // And no second status read either: the token lookup alone refused it.
    assert.equal(
      queries.filter((q) => q.text.includes("from verification_requests")).length,
      1,
    );
  });

  it("SEC-30: two CONCURRENT terminal reads deliver exactly once — one status, one 404", async () => {
    const { db } = fakeDb({ status: "rejected", studentStatus: "rejected" });
    const outcomes = await Promise.allSettled([
      getVerificationStatusByToken("test-token", { db }),
      getVerificationStatusByToken("test-token", { db }),
    ]);
    const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
    const rejected = outcomes.filter((o) => o.status === "rejected");
    assert.equal(fulfilled.length, 1, "exactly one concurrent read is delivered");
    assert.equal(rejected.length, 1, "the loser gets a 404, not a second delivery");
    assert.equal(
      (fulfilled[0] as PromiseFulfilledResult<{ status: string }>).value.status,
      "rejected",
    );
    const loser = (rejected[0] as PromiseRejectedResult).reason as unknown;
    assert.ok(loser instanceof VerificationStatusNotFoundError);
    assert.equal((loser as { status: number }).status, 404);
    assert.equal((loser as { code: string }).code, "VERIFICATION_NOT_FOUND");
  });

  it("SEC-30: the consume UPDATE is atomic (single statement, consumed_at IS NULL guard, RETURNING)", async () => {
    const { db, queries } = fakeDb({ status: "approved", studentStatus: "active" });
    await getVerificationStatusByToken("test-token", { db });
    const consume = queries.find((q) =>
      q.text.includes("update verification_status_tokens"),
    );
    assert.ok(consume, "a consume UPDATE ran for the terminal read");
    assert.match(consume.text, /consumed_at is null/);
    assert.match(consume.text, /returning token_hash/);
    assert.deepEqual(consume.params, [hashStatusToken("test-token")]);
  });
});
