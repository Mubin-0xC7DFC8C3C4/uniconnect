/**
 * Workers-compat helpers — unit tests (Stream B).
 *
 * Pure helpers only: no network, no database, no real files. The fetch
 * timeout test stubs `globalThis.fetch` with a promise that only settles
 * when its signal aborts.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  EMAIL_FETCH_TIMEOUT_MS,
  STORAGE_FETCH_TIMEOUT_MS,
  WORKER_FREE_CPU_BUDGET_MS,
  WORKER_FREE_SUBREQUEST_LIMIT,
  WORKER_MEMORY_LIMIT_BYTES,
  assertIdImageFileSize,
  fetchWithTimeout,
} from "./workers-compat.ts";

describe("workers-compat budgets", () => {
  it("free-tier budget constants match the Cloudflare limits page (checked 2026-11-28)", () => {
    assert.equal(WORKER_FREE_CPU_BUDGET_MS, 10);
    assert.equal(WORKER_MEMORY_LIMIT_BYTES, 128 * 1024 * 1024);
    assert.equal(WORKER_FREE_SUBREQUEST_LIMIT, 50);
    assert.equal(EMAIL_FETCH_TIMEOUT_MS, 30_000);
    assert.equal(STORAGE_FETCH_TIMEOUT_MS, 30_000);
  });
});

describe("assertIdImageFileSize", () => {
  it("accepts files at and below the 5 MiB cap", () => {
    assert.doesNotThrow(() => assertIdImageFileSize({ size: 0 }));
    assert.doesNotThrow(() =>
      assertIdImageFileSize({ size: 5 * 1024 * 1024 }),
    );
  });

  it("rejects files over the 5 MiB cap before any bytes are read", () => {
    assert.throws(
      () => assertIdImageFileSize({ size: 5 * 1024 * 1024 + 1 }),
      /INVALID_INPUT: each ID card image must be 5 MB or smaller/,
    );
  });
});

describe("fetchWithTimeout", () => {
  it("returns the response when fetch settles before the timeout", async () => {
    const originalFetch = globalThis.fetch;
    const expected = new Response("ok", { status: 200 });
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async () =>
      expected) as typeof fetch;
    try {
      const res = await fetchWithTimeout("https://example.test/ping", {}, 1000);
      assert.equal(res, expected);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("aborts a hung fetch after the timeout", async () => {
    const originalFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: typeof fetch }).fetch = (async (
      _url: string,
      init?: RequestInit,
    ) => {
      await new Promise<void>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason ?? new Error("aborted"));
        });
      });
      throw new Error("unreachable");
    }) as typeof fetch;
    try {
      await assert.rejects(
        fetchWithTimeout("https://example.test/hang", {}, 50),
        (err: unknown) =>
          err instanceof Error && err.name === "TimeoutError",
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
