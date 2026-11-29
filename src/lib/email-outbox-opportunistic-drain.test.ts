import { beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  __resetOpportunisticDrainForTests,
  maybeDrainOutboxOpportunistically,
  OPPORTUNISTIC_DRAIN_MIN_INTERVAL_MS,
  type SendDueEmailsResult,
} from "./email-worker.server.ts";

const here = dirname(fileURLToPath(import.meta.url));
const healthSource = readFileSync(
  join(here, "..", "routes", "api", "health.ts"),
  "utf8",
);

function emptyResult(): SendDueEmailsResult {
  return {
    reapedStale: 0,
    claimed: 0,
    sent: 0,
    failed: 0,
    logOnlyNotDelivered: 0,
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * G9 — opportunistic outbox drain trigger.
 *
 * The trigger itself is fully behavioural-tested here (throttle,
 * non-blocking start, failure safety, waitUntil passthrough). The
 * health-route wiring is pinned by source: the route file cannot be
 * invoked in node --test without a live DB (its GET handler calls
 * `handleHealthRequest()` with no injected deps), and the row-level
 * double-send protection the drain relies on is already covered by
 * `src/lib/email-outbox-lifecycle.test.ts` (two concurrent drains send
 * each row exactly once).
 */
describe("maybeDrainOutboxOpportunistically", () => {
  beforeEach(() => {
    __resetOpportunisticDrainForTests();
  });

  it("first call starts a drain and returns true", () => {
    let started = 0;
    const ok = maybeDrainOutboxOpportunistically({
      nowMs: 1_000_000,
      drain: async () => {
        started += 1;
        return emptyResult();
      },
    });
    assert.equal(ok, true);
    assert.equal(started, 1);
  });

  it("does not drain on every call: second call inside the interval is throttled", () => {
    let started = 0;
    const drain = async () => {
      started += 1;
      return emptyResult();
    };
    assert.equal(
      maybeDrainOutboxOpportunistically({ nowMs: 1_000_000, drain }),
      true,
    );
    assert.equal(
      maybeDrainOutboxOpportunistically({ nowMs: 1_000_000 + 60_000, drain }),
      false,
      "one minute later is still inside the 5-minute window",
    );
    assert.equal(
      maybeDrainOutboxOpportunistically({ nowMs: 1_000_000 + 299_000, drain }),
      false,
    );
    assert.equal(started, 1, "throttled calls must not start another drain");
  });

  it("drains again once the interval has passed", () => {
    let started = 0;
    const drain = async () => {
      started += 1;
      return emptyResult();
    };
    assert.equal(
      maybeDrainOutboxOpportunistically({ nowMs: 1_000_000, drain }),
      true,
    );
    assert.equal(
      maybeDrainOutboxOpportunistically({
        nowMs: 1_000_000 + OPPORTUNISTIC_DRAIN_MIN_INTERVAL_MS,
        drain,
      }),
      true,
    );
    assert.equal(started, 2);
  });

  it("the default minimum interval is 5 minutes", () => {
    assert.equal(OPPORTUNISTIC_DRAIN_MIN_INTERVAL_MS, 5 * 60 * 1000);
  });

  it("does not delay the triggering request: returns before the drain settles", async () => {
    const gate = deferred<SendDueEmailsResult>();
    let settled = false;
    const started = maybeDrainOutboxOpportunistically({
      nowMs: 1_000_000,
      drain: () =>
        gate.promise.then((result) => {
          settled = true;
          return result;
        }),
    });
    assert.equal(started, true);
    assert.equal(settled, false, "the drain must still be running");
    gate.resolve({ ...emptyResult(), sent: 1 });
    await gate.promise;
    assert.equal(settled, true, "the drain completes in the background");
  });

  it("a failing drain does not throw and does not surface a rejection", async () => {
    const gate = deferred<SendDueEmailsResult>();
    const ok = maybeDrainOutboxOpportunistically({
      nowMs: 1_000_000,
      drain: () => gate.promise,
    });
    assert.equal(ok, true);
    gate.reject(new Error("database down (synthetic)"));
    // drainOutboxInBackground never rejects; awaiting a tick proves no
    // unhandled rejection escapes (one would fail the test process).
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(ok, true);
  });

  it("a synchronously-throwing drain does not throw", () => {
    assert.doesNotThrow(() =>
      maybeDrainOutboxOpportunistically({
        nowMs: 1_000_000,
        drain: () => {
          throw new Error("sync throw (synthetic)");
        },
      }),
    );
  });

  it("passes waitUntil through so the runtime keeps the drain alive", async () => {
    const gate = deferred<SendDueEmailsResult>();
    const held: unknown[] = [];
    const waitUntil = (p: Promise<unknown>) => {
      held.push(p);
    };
    assert.equal(
      maybeDrainOutboxOpportunistically({
        nowMs: 1_000_000,
        waitUntil,
        drain: () => gate.promise,
      }),
      true,
    );
    assert.equal(held.length, 1, "the drain must be attached to waitUntil");
    assert.ok(held[0] instanceof Promise);
    gate.resolve(emptyResult());
    assert.deepEqual(await held[0], emptyResult());
  });

  it("without waitUntil the drain still starts (plain fire-and-forget)", () => {
    let started = 0;
    assert.equal(
      maybeDrainOutboxOpportunistically({
        nowMs: 1_000_000,
        drain: async () => {
          started += 1;
          return emptyResult();
        },
      }),
      true,
    );
    assert.equal(started, 1);
  });

  it("a backwards clock jump does not stall drains", () => {
    let started = 0;
    const drain = async () => {
      started += 1;
      return emptyResult();
    };
    assert.equal(
      maybeDrainOutboxOpportunistically({ nowMs: 2_000_000, drain }),
      true,
    );
    assert.equal(
      maybeDrainOutboxOpportunistically({ nowMs: 1_000_000, drain }),
      true,
      "an earlier timestamp than the last attempt must not be throttled",
    );
    assert.equal(started, 2);
  });

  it("a custom minIntervalMs is honoured", () => {
    let started = 0;
    const drain = async () => {
      started += 1;
      return emptyResult();
    };
    assert.equal(
      maybeDrainOutboxOpportunistically({
        nowMs: 1_000_000,
        minIntervalMs: 60_000,
        drain,
      }),
      true,
    );
    assert.equal(
      maybeDrainOutboxOpportunistically({
        nowMs: 1_000_000 + 30_000,
        minIntervalMs: 60_000,
        drain,
      }),
      false,
    );
    assert.equal(
      maybeDrainOutboxOpportunistically({
        nowMs: 1_000_000 + 60_000,
        minIntervalMs: 60_000,
        drain,
      }),
      true,
    );
    assert.equal(started, 2);
  });
});

describe("G9 health-route wiring (src/routes/api/health.ts)", () => {
  it("GET /api/health fires the opportunistic drain without awaiting it", () => {
    const getAt = healthSource.indexOf("GET: async");
    assert.ok(getAt >= 0, "GET handler missing");
    const handler = healthSource.slice(getAt, getAt + 3000);
    assert.match(
      handler,
      /void triggerOpportunisticOutboxDrain\(request\);/,
      "the drain trigger must be fire-and-forget (void, never awaited)",
    );
    const triggerAt = handler.indexOf("triggerOpportunisticOutboxDrain");
    const returnAt = handler.indexOf("return Response.json");
    assert.ok(returnAt > triggerAt, "the report is still returned");
    assert.match(
      healthSource,
      /maybeDrainOutboxOpportunistically\(\{\s*waitUntil: getRequestWaitUntil\(request\),?\s*\}\)/,
      "the trigger must pass the request's waitUntil through",
    );
    assert.match(
      healthSource,
      /health\] opportunistic outbox drain trigger failed/,
      "a trigger failure must be logged, never break the health response",
    );
  });
});
