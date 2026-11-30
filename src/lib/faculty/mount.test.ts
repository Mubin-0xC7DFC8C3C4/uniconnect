/**
 * Faculty API mount route tests (Phase 2 Stage B).
 *
 * Proves the HOST layer of `src/routes/api/faculty/$.ts`
 * (`handleFacultyApiRequest`) with a stub mount — no database, no
 * session:
 * - same-origin and header-less requests are forwarded to the mount;
 * - a scripted cross-site / sibling request (foreign `Origin`, or
 *   `Sec-Fetch-Site: cross-site` / `same-site` on a non-navigation)
 *   gets 403 BEFORE the mount sees it;
 * - a top-level GET navigation is still allowed (how a user opens a
 *   link / the OAuth callback arrives).
 *
 * The mount glue itself (`createFacultyMount`: prefix stripping, JSON
 * body parsing, invalid-JSON 400) is proven in
 * `src/lib/faculty/faculty.test.ts` ("faculty API mount (route glue)")
 * against the real adapters.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { handleFacultyApiRequest } from "../../routes/api/faculty/$.ts";
import type { FacultyMount } from "./mount.server.ts";

const APP_ORIGIN = "https://app.e2e-test.example";

function stubMount(calls: { url: string; method: string }[]): FacultyMount {
  return {
    googleConfigured: false,
    async handle(request: Request): Promise<Response> {
      calls.push({ url: request.url, method: request.method });
      return Response.json({ ok: true }, { status: 200 });
    },
  };
}

function req(
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Request {
  return new Request(`${APP_ORIGIN}${path}`, {
    method: init.method ?? "GET",
    headers: init.headers,
    body: init.body,
  });
}

describe("handleFacultyApiRequest (host same-site check)", () => {
  it("forwards same-origin and header-less requests to the mount", async () => {
    const calls: { url: string; method: string }[] = [];
    const mount = stubMount(calls);
    const sameOrigin = await handleFacultyApiRequest(
      req("/api/faculty/faculty/me", {
        method: "POST",
        headers: { origin: APP_ORIGIN, "content-type": "application/json" },
        body: "{}",
      }),
      mount,
    );
    assert.equal(sameOrigin.status, 200);
    const headerLess = await handleFacultyApiRequest(req("/api/faculty/faculty/me"), mount);
    assert.equal(headerLess.status, 200);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], { url: `${APP_ORIGIN}/api/faculty/faculty/me`, method: "POST" });
  });

  it("rejects a POST with a foreign Origin before the mount sees it", async () => {
    const calls: { url: string; method: string }[] = [];
    const res = await handleFacultyApiRequest(
      req("/api/faculty/faculty/register", {
        method: "POST",
        headers: { origin: "https://evil.example", "content-type": "application/json" },
        body: "{}",
      }),
      stubMount(calls),
    );
    assert.equal(res.status, 403);
    assert.equal(calls.length, 0);
    assert.match(await res.text(), /Cross-site request blocked/);
  });

  it("rejects scripted cross-site and same-site (sibling) GETs", async () => {
    const calls: { url: string; method: string }[] = [];
    for (const site of ["cross-site", "same-site"]) {
      const res = await handleFacultyApiRequest(
        req("/api/faculty/faculty/dashboard", {
          headers: { "sec-fetch-site": site, "sec-fetch-mode": "cors" },
        }),
        stubMount(calls),
      );
      assert.equal(res.status, 403, site);
    }
    assert.equal(calls.length, 0);
  });

  it("allows a top-level GET navigation even when cross-site", async () => {
    const calls: { url: string; method: string }[] = [];
    const res = await handleFacultyApiRequest(
      req("/api/faculty/faculty/me", {
        headers: {
          "sec-fetch-site": "cross-site",
          "sec-fetch-mode": "navigate",
          "sec-fetch-dest": "document",
        },
      }),
      stubMount(calls),
    );
    assert.equal(res.status, 200);
    assert.equal(calls.length, 1);
  });

  it("rejects a request whose Referer names a foreign origin (defence in depth)", async () => {
    const calls: { url: string; method: string }[] = [];
    const res = await handleFacultyApiRequest(
      req("/api/faculty/faculty/me", {
        method: "POST",
        headers: {
          origin: APP_ORIGIN,
          referer: "https://evil.example/page",
          "content-type": "application/json",
        },
        body: "{}",
      }),
      stubMount(calls),
    );
    assert.equal(res.status, 403);
    assert.equal(calls.length, 0);
  });
});
